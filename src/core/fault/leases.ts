/**
 * Immutable task-lease table. A lease records which peer is executing a unit and until when;
 * expired or revoked leases are handed back to the engine for re-execution.
 */

export interface Lease {
  readonly unitId: string;
  readonly peerId: string;
  readonly attempt: number;
  readonly grantedAt: number;
  readonly expiresAt: number;
}

export type LeaseTable = ReadonlyMap<string, Lease>;

export const emptyLeases = (): LeaseTable => new Map();

/** Grant (or replace) the lease for a unit. `leaseMs = Infinity` disables expiry. */
export function grantLease(
  table: LeaseTable,
  grant: { readonly unitId: string; readonly peerId: string; readonly attempt: number },
  now: number,
  leaseMs: number,
): LeaseTable {
  const next = new Map(table);
  next.set(grant.unitId, { ...grant, grantedAt: now, expiresAt: now + leaseMs });
  return next;
}

/** Extend the leases a peer reports as still in progress (heartbeat renewal). */
export function renewLeases(table: LeaseTable, peerId: string, unitIds: readonly string[], now: number, leaseMs: number): LeaseTable {
  const ids = new Set(unitIds);
  let changed = false;
  const next = new Map(table);
  for (const [unitId, lease] of table) {
    if (lease.peerId === peerId && ids.has(unitId)) {
      next.set(unitId, { ...lease, expiresAt: Math.max(lease.expiresAt, now + leaseMs) });
      changed = true;
    }
  }
  return changed ? next : table;
}

/** Remove a unit's lease (completed or cancelled). */
export function releaseLease(table: LeaseTable, unitId: string): LeaseTable {
  if (!table.has(unitId)) return table;
  const next = new Map(table);
  next.delete(unitId);
  return next;
}

/** Split off every lease whose deadline has passed. */
export function expireLeases(table: LeaseTable, now: number): { readonly table: LeaseTable; readonly expired: readonly Lease[] } {
  const expired = [...table.values()].filter((l) => l.expiresAt <= now);
  if (expired.length === 0) return { table, expired };
  const next = new Map(table);
  for (const l of expired) next.delete(l.unitId);
  return { table: next, expired };
}

/** Split off every lease held by a peer that has been declared dead. */
export function revokePeer(table: LeaseTable, peerId: string): { readonly table: LeaseTable; readonly revoked: readonly Lease[] } {
  const revoked = [...table.values()].filter((l) => l.peerId === peerId);
  if (revoked.length === 0) return { table, revoked };
  const next = new Map(table);
  for (const l of revoked) next.delete(l.unitId);
  return { table: next, revoked };
}

/** Units currently leased to a peer. */
export function leasesOf(table: LeaseTable, peerId: string): readonly Lease[] {
  return [...table.values()].filter((l) => l.peerId === peerId);
}
