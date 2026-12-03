/** Scheduler data model. Policies are pure functions over immutable snapshots. */

export const POLICY_NAMES = ['static', 'work-stealing', 'ewma'] as const;
export type PolicyName = (typeof POLICY_NAMES)[number];

/** A schedulable execution unit (one replica of one task). */
export interface PendingUnit {
  readonly unitId: string;
  readonly taskId: string;
  /** Work units (pixels, MACs, samples) used for throughput accounting. */
  readonly cost: number;
  /** Owning peer for queue-per-peer policies (static, work-stealing). */
  readonly owner?: string;
  /** Peers that must not run this unit (e.g. the peer holding the other replica). */
  readonly exclude: readonly string[];
}

/** Scheduler's view of a live peer. */
export interface PeerView {
  readonly id: string;
  readonly workers: number;
  /** Units currently leased to this peer. */
  readonly inflight: number;
  /** Sum of `cost` over in-flight units. */
  readonly inflightCost: number;
  /** Base in-flight window (max units outstanding) shared by all policies. */
  readonly window: number;
  /** EWMA throughput in work units per ms, undefined until the first result. */
  readonly rate: number | undefined;
  /** EWMA round-trip time in ms. */
  readonly rttMs: number;
}

export interface Assignment {
  readonly unitId: string;
  readonly peerId: string;
}

export interface SchedulerInput {
  readonly pending: readonly PendingUnit[];
  /** Alive peers only. */
  readonly peers: readonly PeerView[];
}

export interface SchedulerOutput {
  readonly assignments: readonly Assignment[];
  /** Units still waiting (owners may have changed). */
  readonly pending: readonly PendingUnit[];
}

export type SchedulingPolicy = (input: SchedulerInput) => SchedulerOutput;
