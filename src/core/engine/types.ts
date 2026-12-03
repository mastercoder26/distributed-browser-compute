/** Configuration, transport contract and report shapes for the coordinator job engine. */
import type { Impl, KernelParams } from '../kernels/types.js';
import type { PeerTiming } from '../protocol/messages.js';
import type { PolicyName } from '../scheduler/types.js';

export interface EngineConfig {
  readonly policy: PolicyName;
  readonly impl: Impl;
  /** In-flight units allowed per worker thread on a peer (base window = workers * this). */
  readonly windowPerWorker: number;
  /** Declare a peer dead after this long without any message (Infinity disables). */
  readonly peerTimeoutMs: number;
  /** Lease duration per assignment (Infinity disables lease expiry). */
  readonly leaseMs: number;
  /** Whether heartbeats extend the leases of the units they list. */
  readonly renewOnHeartbeat: boolean;
  /** Fraction of tasks executed redundantly on two distinct peers (k = 2). */
  readonly verifyFraction: number;
  readonly seed: number;
  /** EWMA smoothing factor for throughput and RTT estimates. */
  readonly ewmaAlpha: number;
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  policy: 'work-stealing',
  impl: 'wasm',
  windowPerWorker: 2,
  peerTimeoutMs: 1000,
  leaseMs: 2000,
  renewOnHeartbeat: true,
  verifyFraction: 0,
  seed: 1,
  ewmaAlpha: 0.3,
};

/** What the engine asks the transport to send. */
export interface OutboundAssignment {
  readonly unitId: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly impl: Impl;
  readonly params: KernelParams;
  readonly makeInput: () => Uint8Array;
}

export interface SendStats {
  /** Time spent materialising and encoding the frame. */
  readonly encodeMs: number;
  /** Clock value right after the frame was handed to the link. */
  readonly sentAt: number;
}

export interface EngineTransport {
  sendAssign(peerId: string, unit: OutboundAssignment): SendStats;
  sendCancel(peerId: string, unitId: string): void;
}

/** Coordinator-side receive info attached to each result. */
export interface ReceiveStats {
  readonly recvAt: number;
  readonly decodeMs: number;
}

export interface UnitRecord {
  readonly unitId: string;
  readonly taskId: string;
  readonly peerId: string;
  readonly attempt: number;
  readonly cost: number;
  readonly sentAt: number;
  readonly recvAt: number;
  readonly coordEncodeMs: number;
  readonly coordDecodeMs: number;
  readonly peer: PeerTiming;
  readonly accepted: boolean;
}

export type EngineEventKind = 'peer-lost' | 'lease-expired' | 'requeued' | 'duplicate' | 'mismatch' | 'task-error' | 'quarantined';

export interface EngineEvent {
  readonly t: number;
  readonly kind: EngineEventKind;
  readonly peerId?: string;
  readonly unitId?: string;
  readonly detail?: string;
}

export interface PeerSummary {
  readonly peerId: string;
  readonly workers: number;
  readonly unitsCompleted: number;
  readonly computeMs: number;
  readonly finalRate: number | undefined;
  readonly finalRttMs: number;
  readonly alive: boolean;
}

export interface JobReport {
  readonly complete: boolean;
  readonly makespanMs: number;
  readonly tasks: number;
  readonly tasksDone: number;
  readonly unitsDispatched: number;
  readonly duplicates: number;
  readonly reexecutions: number;
  readonly leaseExpiries: number;
  readonly peersLost: number;
  readonly verifiedTasks: number;
  readonly mismatches: number;
  /** Tasks re-opened because their only result came from a quarantined peer. */
  readonly reopenedTasks: number;
  /** Results ignored because the sender was quarantined. */
  readonly quarantinedResults: number;
  readonly faultyPeers: readonly string[];
  readonly totalWorkers: number;
  readonly outputDigest: string;
  readonly peers: readonly PeerSummary[];
  readonly records: readonly UnitRecord[];
  readonly events: readonly EngineEvent[];
  /** Task completion times relative to job start (ms), in completion order. */
  readonly completions: readonly number[];
}
