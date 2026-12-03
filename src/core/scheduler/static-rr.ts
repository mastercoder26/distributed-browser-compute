/**
 * Static round-robin: unit i is owned by peer (i mod N) for the whole job; a peer only ever
 * runs its own units. Ownership changes only when the owner dies (fault tolerance).
 */
import { dispatchOwned, ensureOwners, freeSlots } from './owned-queues.js';
import type { SchedulerInput, SchedulerOutput } from './types.js';

export function staticRoundRobin(input: SchedulerInput): SchedulerOutput {
  const owned = ensureOwners(input.pending, input.peers);
  const { assignments, pending } = dispatchOwned(owned, freeSlots(input.peers));
  return { assignments, pending };
}
