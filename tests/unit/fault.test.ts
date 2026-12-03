import { describe, expect, it } from 'vitest';
import { createLedger, doneCount, recordResult, reopenTasksOf } from '../../src/core/fault/ledger.js';
import { emptyLeases, expireLeases, grantLease, leasesOf, releaseLease, renewLeases, revokePeer } from '../../src/core/fault/leases.js';

describe('lease table', () => {
  const base = grantLease(grantLease(emptyLeases(), { unitId: 'u1', peerId: 'a', attempt: 0 }, 0, 1000), { unitId: 'u2', peerId: 'b', attempt: 0 }, 100, 1000);

  it('expires exactly the leases past their deadline', () => {
    expect(expireLeases(base, 999).expired).toEqual([]);
    const { table, expired } = expireLeases(base, 1000);
    expect(expired.map((l) => l.unitId)).toEqual(['u1']);
    expect([...table.keys()]).toEqual(['u2']);
  });

  it('heartbeat renewal only extends leases held by the reporting peer', () => {
    const renewed = renewLeases(base, 'a', ['u1', 'u2'], 900, 1000);
    expect(renewed.get('u1')!.expiresAt).toBe(1900);
    expect(renewed.get('u2')!.expiresAt).toBe(1100);
  });

  it('revoking a dead peer returns its leases for re-execution', () => {
    const { table, revoked } = revokePeer(base, 'b');
    expect(revoked.map((l) => l.unitId)).toEqual(['u2']);
    expect(leasesOf(table, 'b')).toEqual([]);
  });

  it('Infinity lease never expires', () => {
    const t = grantLease(emptyLeases(), { unitId: 'u', peerId: 'a', attempt: 0 }, 0, Infinity);
    expect(expireLeases(t, 1e12).expired).toEqual([]);
  });

  it('operations are non-mutating', () => {
    const before = [...base.entries()];
    releaseLease(base, 'u1');
    expireLeases(base, 5000);
    revokePeer(base, 'a');
    expect([...base.entries()]).toEqual(before);
  });
});

describe('result ledger', () => {
  const ledger = createLedger(['t0', 't1'], (id) => (id === 't1' ? 2 : 1));

  it('accepts the first result and dedupes later copies of the same task', () => {
    const first = recordResult(ledger, 't0', { unitId: 't0#0', peerId: 'a', hash: 'aaaaaaaa' });
    expect(first.outcome.kind).toBe('done');
    const dup = recordResult(first.ledger, 't0', { unitId: 't0#0', peerId: 'b', hash: 'aaaaaaaa' });
    expect(dup.outcome.kind).toBe('duplicate');
    expect(dup.ledger).toBe(first.ledger);
    expect(doneCount(dup.ledger)).toBe(1);
  });

  it('verified task needs two matching replicas', () => {
    const r1 = recordResult(ledger, 't1', { unitId: 't1#0', peerId: 'a', hash: 'aaaaaaaa' });
    expect(r1.outcome.kind).toBe('partial');
    const r2 = recordResult(r1.ledger, 't1', { unitId: 't1#1', peerId: 'b', hash: 'aaaaaaaa' });
    expect(r2.outcome).toEqual({ kind: 'done', hash: 'aaaaaaaa', unitId: 't1#0', faultyPeers: [] });
  });

  it('mismatch triggers a tie-break replica and the majority identifies the faulty peer', () => {
    const r1 = recordResult(ledger, 't1', { unitId: 't1#0', peerId: 'a', hash: 'aaaaaaaa' });
    const r2 = recordResult(r1.ledger, 't1', { unitId: 't1#1', peerId: 'evil', hash: 'bbbbbbbb' });
    expect(r2.outcome).toEqual({ kind: 'tiebreak', unitId: 't1#2', exclude: ['a', 'evil'] });
    const r3 = recordResult(r2.ledger, 't1', { unitId: 't1#2', peerId: 'c', hash: 'aaaaaaaa' });
    expect(r3.outcome).toMatchObject({ kind: 'done', hash: 'aaaaaaaa', faultyPeers: ['evil'] });
  });

  it('reopens only tasks whose sole accepted evidence came from the faulty peer', () => {
    let l = createLedger(['t0', 't1', 't2'], (id) => (id === 't2' ? 2 : 1));
    l = recordResult(l, 't0', { unitId: 't0#0', peerId: 'evil', hash: 'bbbbbbbb' }).ledger;
    l = recordResult(l, 't1', { unitId: 't1#0', peerId: 'a', hash: 'aaaaaaaa' }).ledger;
    l = recordResult(l, 't2', { unitId: 't2#0', peerId: 'evil', hash: 'cccccccc' }).ledger;
    l = recordResult(l, 't2', { unitId: 't2#1', peerId: 'a', hash: 'cccccccc' }).ledger;
    const { ledger, reopened } = reopenTasksOf(l, 'evil');
    expect(reopened).toEqual([{ taskId: 't0', unitId: 't0#0' }]);
    expect(doneCount(ledger)).toBe(2);
    expect(recordResult(ledger, 't0', { unitId: 't0#0', peerId: 'a', hash: 'aaaaaaaa' }).outcome.kind).toBe('done');
  });

  it('unknown task ids are rejected', () => {
    expect(recordResult(ledger, 'nope', { unitId: 'nope#0', peerId: 'a', hash: 'aaaaaaaa' }).outcome.kind).toBe('unknown-task');
  });
});
