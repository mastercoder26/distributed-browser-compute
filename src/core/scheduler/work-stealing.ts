/**
 * Work stealing over per-peer queues: units start round-robin owned (like static), but a peer
 * with free slots and an empty own queue steals from the tail of the longest other queue.
 */
import { dispatchOwned, ensureOwners, freeSlots } from './owned-queues.js';
import type { Assignment, PendingUnit, SchedulerInput, SchedulerOutput } from './types.js';

function ownedCounts(pending: readonly PendingUnit[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const u of pending) if (u.owner !== undefined) counts.set(u.owner, (counts.get(u.owner) ?? 0) + 1);
  return counts;
}

/** Index of the last unit owned by `victim` that `thief` may run, or -1. */
function stealIndex(pending: readonly PendingUnit[], victim: string, thief: string): number {
  for (let i = pending.length - 1; i >= 0; i--) {
    const u = pending[i]!;
    if (u.owner === victim && !u.exclude.includes(thief)) return i;
  }
  return -1;
}

export function workStealing(input: SchedulerInput): SchedulerOutput {
  const first = dispatchOwned(ensureOwners(input.pending, input.peers), freeSlots(input.peers));
  let pending = first.pending;
  const slots = new Map(first.slots);
  const assignments: Assignment[] = [...first.assignments];

  for (const thief of input.peers) {
    while ((slots.get(thief.id) ?? 0) > 0) {
      const counts = ownedCounts(pending);
      if ((counts.get(thief.id) ?? 0) > 0) break;
      const victims = [...counts.entries()].filter(([id]) => id !== thief.id).sort((a, b) => b[1] - a[1]);
      const victim = victims.find(([id]) => stealIndex(pending, id, thief.id) >= 0);
      if (victim === undefined) break;
      const idx = stealIndex(pending, victim[0], thief.id);
      const unit = pending[idx]!;
      pending = [...pending.slice(0, idx), ...pending.slice(idx + 1)];
      assignments.push({ unitId: unit.unitId, peerId: thief.id });
      slots.set(thief.id, (slots.get(thief.id) ?? 0) - 1);
    }
  }
  return { assignments, pending };
}
