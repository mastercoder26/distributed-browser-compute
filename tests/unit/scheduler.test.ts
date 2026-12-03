import { describe, expect, it } from 'vitest';
import { adaptiveWindow, ewmaWeighted } from '../../src/core/scheduler/ewma-weighted.js';
import { staticRoundRobin } from '../../src/core/scheduler/static-rr.js';
import type { PeerView, PendingUnit, SchedulingPolicy } from '../../src/core/scheduler/types.js';
import { workStealing } from '../../src/core/scheduler/work-stealing.js';

const units = (n: number, cost = 100): PendingUnit[] =>
  Array.from({ length: n }, (_, i) => ({ unitId: `t${i}#0`, taskId: `t${i}`, cost, exclude: [] }));

const peer = (id: string, over: Partial<PeerView> = {}): PeerView => ({
  id, workers: 1, inflight: 0, inflightCost: 0, window: 2, rate: undefined, rttMs: 0, ...over,
});

/**
 * Discrete-event simulation of a job on peers with fixed service rates (units/ms) and one
 * worker each. Returns the makespan. Used to compare policies on heterogeneous peers.
 */
function simulate(policy: SchedulingPolicy, rates: readonly number[], nUnits: number, cost = 100, rttMs = 0): number {
  let pending: readonly PendingUnit[] = units(nUnits, cost);
  const ids = rates.map((_, i) => `p${i}`);
  const queues = new Map<string, { unitId: string; cost: number }[]>(ids.map((id) => [id, []]));
  const busyUntil = new Map(ids.map((id) => [id, 0]));
  const observed = new Map<string, number | undefined>(ids.map((id) => [id, undefined]));
  const finishes: { t: number; peer: string; unitId: string }[] = [];
  let now = 0;
  let done = 0;
  const step = (): void => {
    const peers = ids.map((id) => {
      const q = queues.get(id)!;
      return peer(id, { inflight: q.length, inflightCost: q.reduce((a, u) => a + u.cost, 0), rate: observed.get(id), rttMs, workers: 1 });
    });
    const out = policy({ pending, peers });
    pending = out.pending;
    for (const a of out.assignments) {
      const idx = ids.indexOf(a.peerId);
      const q = queues.get(a.peerId)!;
      q.push({ unitId: a.unitId, cost });
      const start = Math.max(now + rttMs / 2, busyUntil.get(a.peerId)!);
      const end = start + cost / rates[idx]!;
      busyUntil.set(a.peerId, end);
      finishes.push({ t: end + rttMs / 2, peer: a.peerId, unitId: a.unitId });
    }
  };
  step();
  while (done < nUnits) {
    finishes.sort((a, b) => a.t - b.t);
    const f = finishes.shift();
    if (f === undefined) throw new Error('simulation stalled');
    now = f.t;
    const q = queues.get(f.peer)!;
    queues.set(f.peer, q.filter((u) => u.unitId !== f.unitId));
    observed.set(f.peer, rates[ids.indexOf(f.peer)]);
    done++;
    step();
  }
  return now;
}

describe('static round-robin', () => {
  it('assigns unit i to peer i mod N and respects windows', () => {
    const out = staticRoundRobin({ pending: units(10), peers: [peer('a'), peer('b'), peer('c')] });
    expect(out.assignments).toEqual([
      { unitId: 't0#0', peerId: 'a' }, { unitId: 't1#0', peerId: 'b' }, { unitId: 't2#0', peerId: 'c' },
      { unitId: 't3#0', peerId: 'a' }, { unitId: 't4#0', peerId: 'b' }, { unitId: 't5#0', peerId: 'c' },
    ]);
    expect(out.pending.map((u) => u.owner)).toEqual(['a', 'b', 'c', 'a']);
  });

  it('never gives a peer another peer\'s units even when idle', () => {
    const first = staticRoundRobin({ pending: units(4), peers: [peer('a'), peer('b')] });
    const pending = first.pending.filter((u) => u.owner === 'a');
    const out = staticRoundRobin({ pending, peers: [peer('a', { inflight: 2 }), peer('b')] });
    expect(out.assignments).toEqual([]);
  });

  it('re-homes units owned by a dead peer', () => {
    const pending = units(2).map((u) => ({ ...u, owner: 'dead' }));
    const out = staticRoundRobin({ pending, peers: [peer('a'), peer('b')] });
    expect(out.assignments.map((a) => a.peerId).sort()).toEqual(['a', 'b']);
  });

  it('does not mutate its input', () => {
    const pending = Object.freeze(units(3).map((u) => Object.freeze(u)));
    const peers = Object.freeze([Object.freeze(peer('a'))]);
    expect(() => staticRoundRobin({ pending, peers })).not.toThrow();
  });
});

describe('work stealing', () => {
  it('an idle peer steals from the tail of the longest queue', () => {
    const pending = units(6).map((u, i) => ({ ...u, owner: i < 5 ? 'a' : 'b' }));
    const out = workStealing({ pending, peers: [peer('a', { inflight: 2 }), peer('b', { window: 3 })] });
    expect(out.assignments).toEqual([
      { unitId: 't5#0', peerId: 'b' }, { unitId: 't4#0', peerId: 'b' }, { unitId: 't3#0', peerId: 'b' },
    ]);
    expect(out.pending.map((u) => u.unitId)).toEqual(['t0#0', 't1#0', 't2#0']);
  });

  it('respects exclusions when stealing (verification replicas)', () => {
    const pending: PendingUnit[] = [{ unitId: 't0#1', taskId: 't0', cost: 1, owner: 'a', exclude: ['b'] }];
    const out = workStealing({ pending, peers: [peer('a', { inflight: 2 }), peer('b')] });
    expect(out.assignments).toEqual([]);
  });
});

describe('EWMA-weighted', () => {
  it('without rate information behaves like pull scheduling', () => {
    const out = ewmaWeighted({ pending: units(3), peers: [peer('a'), peer('b')] });
    const counts = out.assignments.reduce<Record<string, number>>((acc, a) => ({ ...acc, [a.peerId]: (acc[a.peerId] ?? 0) + 1 }), {});
    expect(out.assignments).toHaveLength(3);
    expect(Math.max(...Object.values(counts))).toBe(2);
    expect(Object.keys(counts).sort()).toEqual(['a', 'b']);
  });

  it('window grows with RTT x throughput (bandwidth-delay product)', () => {
    expect(adaptiveWindow(peer('a', { rttMs: 0 }), 1, 100, 1)).toBe(2);
    expect(adaptiveWindow(peer('a', { rttMs: 250 }), 1, 100, 1)).toBe(5);
  });

  it('window shrinks for peers much slower than the fastest one', () => {
    expect(adaptiveWindow(peer('slow', { window: 2 }), 0.25, 100, 1)).toBe(1);
    expect(adaptiveWindow(peer('fast', { window: 4 }), 1, 100, 1)).toBe(4);
  });

  it('in the tail, waits for a fast peer instead of using a much slower idle one', () => {
    const fast = peer('fast', { inflight: 2, inflightCost: 200, rate: 1 });
    const slow = peer('slow', { rate: 0.1 });
    const out = ewmaWeighted({ pending: units(1), peers: [fast, slow] });
    expect(out.assignments).toEqual([]);
    expect(out.pending).toHaveLength(1);
  });

  it('in the bulk phase, keeps slow peers busy', () => {
    const fast = peer('fast', { inflight: 2, inflightCost: 200, rate: 1 });
    const slow = peer('slow', { rate: 0.1 });
    const out = ewmaWeighted({ pending: units(20), peers: [fast, slow] });
    expect(out.assignments.every((a) => a.peerId === 'slow')).toBe(true);
    expect(out.assignments.length).toBeGreaterThan(0);
  });
});

describe('policies on simulated heterogeneous peers', () => {
  const rates = [1, 1, 1, 0.5, 1 / 3, 0.25];
  const makespans = {
    static: simulate(staticRoundRobin, rates, 120),
    stealing: simulate(workStealing, rates, 120),
    ewma: simulate(ewmaWeighted, rates, 120),
  };
  const lowerBound = (120 * 100) / rates.reduce((a, b) => a + b, 0);

  it('static is bound by the slowest peer', () => {
    expect(makespans.static).toBeCloseTo((120 / 6) * 100 * 4, 0);
  });

  it('dynamic policies beat static and stay within 25% of the fluid lower bound', () => {
    expect(makespans.stealing).toBeLessThan(makespans.static * 0.6);
    expect(makespans.ewma).toBeLessThan(makespans.static * 0.6);
    expect(makespans.ewma).toBeLessThan(lowerBound * 1.25);
  });

  it('EWMA tail guard is no worse than work stealing', () => {
    expect(makespans.ewma).toBeLessThanOrEqual(makespans.stealing + 1e-9);
  });

  it('every policy completes every unit with RTT', () => {
    for (const p of [staticRoundRobin, workStealing, ewmaWeighted]) {
      expect(Number.isFinite(simulate(p, rates, 50, 100, 40))).toBe(true);
    }
  });
});
