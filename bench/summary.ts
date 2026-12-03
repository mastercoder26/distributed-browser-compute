/** Reduce raw engine reports to compact, JSON-friendly run summaries for metrics.json. */
import type { RunJobResult } from '../src/browser/coordinator.js';
import { mean, median, sig } from '../src/core/util/stats.js';

export interface Breakdown {
  /** Mean kernel time per accepted unit (ms). */
  readonly computeMs: number;
  /** Mean encode+decode time per accepted unit, coordinator + peer (ms). */
  readonly serializationMs: number;
  /** Mean transit time per accepted unit: round trip minus peer residence (ms). */
  readonly networkMs: number;
  /** Mean wait for a free worker on the peer (ms). */
  readonly peerQueueMs: number;
  /** Worker-slot idle time per task: (makespan * workers - sum compute) / tasks (ms). */
  readonly idlePerTaskMs: number;
  /** Fraction of worker-slot time spent in kernels. */
  readonly utilization: number;
}

export interface RunSummary {
  readonly makespanMs: number;
  readonly complete: boolean;
  readonly timedOut: boolean;
  readonly tasks: number;
  readonly tasksDone: number;
  readonly unitsDispatched: number;
  readonly duplicates: number;
  readonly reexecutions: number;
  readonly leaseExpiries: number;
  readonly peersLost: number;
  readonly verifiedTasks: number;
  readonly mismatches: number;
  readonly reopenedTasks: number;
  readonly quarantinedResults: number;
  readonly faultyPeers: readonly string[];
  readonly outputDigest: string;
  readonly totalWorkers: number;
  readonly breakdown: Breakdown;
  readonly perPeer: readonly { peerId: string; units: number; computeMs: number; ratePerMs: number | null; rttMs: number; alive: boolean }[];
  readonly events: readonly { t: number; kind: string; peerId?: string }[];
}

/** Compact summary of one job run. */
export function summarize(r: RunJobResult): RunSummary {
  const accepted = r.records.filter((x) => x.accepted);
  const totalCompute = r.records.reduce((a, x) => a + x.peer.computeMs, 0);
  const slotMs = r.makespanMs * r.totalWorkers;
  return {
    makespanMs: sig(r.makespanMs, 6),
    complete: r.complete,
    timedOut: r.timedOut,
    tasks: r.tasks,
    tasksDone: r.tasksDone,
    unitsDispatched: r.unitsDispatched,
    duplicates: r.duplicates,
    reexecutions: r.reexecutions,
    leaseExpiries: r.leaseExpiries,
    peersLost: r.peersLost,
    verifiedTasks: r.verifiedTasks,
    mismatches: r.mismatches,
    reopenedTasks: r.reopenedTasks,
    quarantinedResults: r.quarantinedResults,
    faultyPeers: r.faultyPeers,
    outputDigest: r.outputDigest,
    totalWorkers: r.totalWorkers,
    breakdown: {
      computeMs: sig(mean(accepted.map((x) => x.peer.computeMs))),
      serializationMs: sig(mean(accepted.map((x) => x.coordEncodeMs + x.coordDecodeMs + x.peer.decodeMs + x.peer.encodeMs))),
      networkMs: sig(mean(accepted.map((x) => Math.max(0, x.recvAt - x.sentAt - x.peer.residenceMs)))),
      peerQueueMs: sig(mean(accepted.map((x) => x.peer.queueMs))),
      idlePerTaskMs: sig(Math.max(0, slotMs - totalCompute) / Math.max(1, r.tasks)),
      utilization: sig(slotMs > 0 ? totalCompute / slotMs : 0),
    },
    perPeer: r.peers.map((p) => ({
      peerId: p.peerId, units: p.unitsCompleted, computeMs: sig(p.computeMs),
      ratePerMs: p.finalRate === undefined ? null : sig(p.finalRate), rttMs: sig(p.finalRttMs), alive: p.alive,
    })),
    events: r.events.filter((e) => e.kind !== 'duplicate' && e.kind !== 'requeued').map((e) => ({ t: sig(e.t), kind: e.kind, ...(e.peerId ? { peerId: e.peerId } : {}) })),
  };
}

/** Median makespan of completed runs (NaN if none completed). */
export const medianMakespan = (runs: readonly RunSummary[]): number =>
  median(runs.filter((r) => r.complete).map((r) => r.makespanMs));
