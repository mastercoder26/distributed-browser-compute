/** Helpers for policies that keep a logical queue per peer (static round-robin, work stealing). */
import type { Assignment, PeerView, PendingUnit } from './types.js';

/** Mutable-free bookkeeping of how many more units each peer may receive in this round. */
export type FreeSlots = ReadonlyMap<string, number>;

export function freeSlots(peers: readonly PeerView[]): FreeSlots {
  return new Map(peers.map((p) => [p.id, Math.max(0, p.window - p.inflight)]));
}

/**
 * Give every unit a live, non-excluded owner. Units whose owner is missing or dead are
 * re-homed round-robin over live peers (stable in pending order).
 */
export function ensureOwners(pending: readonly PendingUnit[], peers: readonly PeerView[]): readonly PendingUnit[] {
  if (peers.length === 0) return pending;
  const live = new Set(peers.map((p) => p.id));
  let cursor = 0;
  return pending.map((u) => {
    if (u.owner !== undefined && live.has(u.owner) && !u.exclude.includes(u.owner)) return u;
    for (let tries = 0; tries < peers.length; tries++) {
      const candidate = peers[cursor % peers.length]!.id;
      cursor++;
      if (!u.exclude.includes(candidate)) return { ...u, owner: candidate };
    }
    return { ...u, owner: undefined };
  });
}

/** Dispatch each peer's own units up to its free slots, preserving queue order. */
export function dispatchOwned(
  pending: readonly PendingUnit[],
  slots: FreeSlots,
): { assignments: readonly Assignment[]; pending: readonly PendingUnit[]; slots: FreeSlots } {
  const remaining = new Map(slots);
  const assignments: Assignment[] = [];
  const left = pending.filter((u) => {
    const free = u.owner === undefined ? 0 : (remaining.get(u.owner) ?? 0);
    if (free <= 0 || u.owner === undefined) return true;
    remaining.set(u.owner, free - 1);
    assignments.push({ unitId: u.unitId, peerId: u.owner });
    return false;
  });
  return { assignments, pending: left, slots: remaining };
}
