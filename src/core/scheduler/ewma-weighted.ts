/**
 * Latency- and throughput-aware weighted dispatch from a shared queue.
 *
 *  - Window: each peer may hold `max(1, round(window * rate / maxRate)) + ceil(rtt * rate / meanCost)`
 *    units: the base window scaled by relative throughput (slow peers hold fewer units, so they
 *    cannot hoard work at the end) plus the units it can finish during one round trip
 *    (bandwidth-delay product), so fast or distant peers get deeper pipelines.
 *  - Placement: each unit goes to the peer with the earliest estimated finish time
 *    (in-flight cost + unit cost) / rate + rtt among peers with a free slot.
 *  - Tail guard: once the queue no longer fills every window (pending <= sum of windows),
 *    the earliest-finish peer is chosen among *all* peers; if it is full the unit waits for it
 *    instead of being handed to a slower peer (prevents slow-peer stragglers at the end).
 * Rates are EWMAs of observed throughput; unknown rates default to the mean known rate.
 */
import type { Assignment, PeerView, PendingUnit, SchedulerInput, SchedulerOutput } from './types.js';

export const MAX_WINDOW = 32;

interface Working {
  readonly peer: PeerView;
  readonly rate: number;
  readonly cap: number;
  inflight: number;
  inflightCost: number;
}

function fallbackRate(peers: readonly PeerView[]): number {
  const known = peers.map((p) => p.rate).filter((r): r is number => r !== undefined && r > 0);
  return known.length === 0 ? 1 : known.reduce((a, b) => a + b, 0) / known.length;
}

/** Throughput- and latency-aware window for a peer given mean unit cost and the fastest peer's rate. */
export function adaptiveWindow(peer: PeerView, rate: number, meanCost: number, maxRate: number): number {
  const weighted = Math.max(1, Math.round((peer.window * rate) / Math.max(rate, maxRate)));
  const inFlightDuringRtt = meanCost > 0 ? Math.ceil((peer.rttMs * rate) / meanCost) : 0;
  return Math.min(MAX_WINDOW, weighted + inFlightDuringRtt);
}

/** Estimated absolute finish time (ms from now) of a unit of `cost` placed on `w`. */
const eta = (w: Working, cost: number): number => (w.inflightCost + cost) / w.rate + w.peer.rttMs;

export function ewmaWeighted(input: SchedulerInput): SchedulerOutput {
  if (input.peers.length === 0 || input.pending.length === 0) return { assignments: [], pending: input.pending };
  const defaultRate = fallbackRate(input.peers);
  const meanCost = input.pending.reduce((a, u) => a + u.cost, 0) / input.pending.length;
  // Local scratch copies; the input snapshot is never mutated.
  const rateOf = (peer: PeerView): number => (peer.rate !== undefined && peer.rate > 0 ? peer.rate : defaultRate);
  const maxRate = Math.max(...input.peers.map(rateOf));
  const working: Working[] = input.peers.map((peer) => {
    const rate = rateOf(peer);
    return { peer, rate, cap: adaptiveWindow(peer, rate, meanCost, maxRate), inflight: peer.inflight, inflightCost: peer.inflightCost };
  });

  const totalCap = working.reduce((a, w) => a + w.cap, 0);
  const tail = input.pending.length <= totalCap;
  const assignments: Assignment[] = [];
  const left: PendingUnit[] = [];
  for (const unit of input.pending) {
    const candidates = working.filter(
      (w) => !unit.exclude.includes(w.peer.id) && (tail || w.inflight < w.cap),
    );
    const best = candidates.reduce<Working | undefined>(
      (acc, w) => (acc === undefined || eta(w, unit.cost) < eta(acc, unit.cost) ? w : acc),
      undefined,
    );
    if (best === undefined || best.inflight >= best.cap) {
      left.push(unit);
      continue;
    }
    best.inflight += 1;
    best.inflightCost += unit.cost;
    assignments.push({ unitId: unit.unitId, peerId: best.peer.id });
  }
  return { assignments, pending: left };
}
