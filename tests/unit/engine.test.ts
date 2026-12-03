/**
 * Drives the coordinator JobEngine with simulated in-process peers and a manual clock to test
 * lease expiry, re-execution, dedupe and k=2 verification end to end (no browser).
 */
import { describe, expect, it } from 'vitest';
import { JobEngine } from '../../src/core/engine/job-engine.js';
import type { EngineConfig, EngineTransport, OutboundAssignment } from '../../src/core/engine/types.js';
import { DEFAULT_ENGINE_CONFIG } from '../../src/core/engine/types.js';
import { createJsExecutor } from '../../src/core/kernels/js-kernels.js';
import { buildTasks } from '../../src/core/kernels/jobs.js';
import { fnv1a } from '../../src/core/util/hash.js';

interface Sent { readonly peerId: string; readonly unit: OutboundAssignment }

function harness(config: Partial<EngineConfig>, nTasks = 12) {
  let now = 0;
  const sent: Sent[] = [];
  const cancels: { peerId: string; unitId: string }[] = [];
  const transport: EngineTransport = {
    sendAssign: (peerId, unit) => {
      sent.push({ peerId, unit });
      return { encodeMs: 0, sentAt: now };
    },
    sendCancel: (peerId, unitId) => {
      cancels.push({ peerId, unitId });
    },
  };
  const tasks = buildTasks({ kernel: 'montecarlo', tasks: nTasks, samplesPerTask: 1000, seed: 5 });
  const engine = new JobEngine({ ...DEFAULT_ENGINE_CONFIG, ...config }, tasks, transport, () => now);
  const js = createJsExecutor();
  const complete = (s: Sent, corrupt = false): void => {
    const out = js.run(s.unit.params, s.unit.makeInput());
    if (corrupt) out[0] = out[0]! ^ 0xff;
    engine.onResult(
      { type: 'result', unitId: s.unit.unitId, taskId: s.unit.taskId, attempt: s.unit.attempt, peerId: s.peerId, hash: fnv1a(out), work: 1000, timing: { decodeMs: 0, queueMs: 0, computeMs: 5, encodeMs: 0, residenceMs: 5 } },
      { recvAt: now, decodeMs: 0 },
    );
  };
  return { engine, sent, cancels, complete, advance: (ms: number) => { now += ms; } };
}

/** Repeatedly complete everything outstanding for the given peers until nothing changes. */
function drain(h: ReturnType<typeof harness>, peers: readonly string[], corrupt: ReadonlySet<string> = new Set()): void {
  let cursor = 0;
  while (cursor < h.sent.length) {
    const s = h.sent[cursor++]!;
    if (!peers.includes(s.peerId)) continue;
    h.advance(1);
    h.complete(s, corrupt.has(s.peerId));
  }
}

describe('JobEngine', () => {
  it('completes a job across peers with no duplicates when nothing fails', () => {
    const h = harness({ policy: 'work-stealing' });
    ['a', 'b', 'c'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    drain(h, ['a', 'b', 'c']);
    const r = h.engine.report();
    expect(r.complete).toBe(true);
    expect(r.tasksDone).toBe(12);
    expect(r.duplicates).toBe(0);
    expect(r.reexecutions).toBe(0);
  });

  it('re-executes the units of a silently hung peer after its lease expires (no heartbeats)', () => {
    const h = harness({ policy: 'static', leaseMs: 500, peerTimeoutMs: Infinity, renewOnHeartbeat: false });
    ['a', 'b', 'c'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    const hungUnits = h.sent.filter((s) => s.peerId === 'c').map((s) => s.unit.unitId);
    expect(hungUnits.length).toBe(2);
    drain(h, ['a', 'b']);
    expect(h.engine.done).toBe(false);
    h.advance(600);
    h.engine.tick();
    drain(h, ['a', 'b']);
    const r = h.engine.report();
    expect(r.complete).toBe(true);
    expect(r.leaseExpiries).toBeGreaterThanOrEqual(2);
    const reran = h.sent.filter((s) => hungUnits.includes(s.unit.unitId) && s.peerId !== 'c');
    expect(reran.every((s) => s.unit.attempt >= 1)).toBe(true);
    expect(r.events.some((e) => e.kind === 'lease-expired' && e.peerId === 'c')).toBe(true);
  });

  it('declares a peer dead on heartbeat timeout and re-queues its leases immediately', () => {
    const h = harness({ policy: 'ewma', leaseMs: Infinity, peerTimeoutMs: 300 });
    ['a', 'b'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    h.advance(200);
    h.engine.onHeartbeat('a', []);
    h.advance(200);
    h.engine.tick();
    expect(h.engine.report().peersLost).toBe(1);
    drain(h, ['a']);
    expect(h.engine.report()).toMatchObject({ complete: true, peersLost: 1 });
  });

  it('dedupes a late result from the original peer after re-execution', () => {
    const h = harness({ policy: 'static', leaseMs: 100, peerTimeoutMs: Infinity, renewOnHeartbeat: false }, 2);
    ['a', 'b'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    const slow = h.sent.find((s) => s.peerId === 'b')!;
    h.complete(h.sent.find((s) => s.peerId === 'a')!);
    h.advance(150);
    h.engine.tick();
    const retry = h.sent.find((s) => s.unit.unitId === slow.unit.unitId && s.peerId === 'a')!;
    expect(retry.unit.attempt).toBe(1);
    h.complete(retry);
    expect(h.engine.done).toBe(true);
    h.complete(slow);
    expect(h.engine.report().duplicates).toBe(1);
    expect(h.engine.report().tasksDone).toBe(2);
  });

  it('heartbeats renew leases so long tasks on live peers are not re-executed', () => {
    const h = harness({ policy: 'static', leaseMs: 100, peerTimeoutMs: 1000, renewOnHeartbeat: true }, 1);
    h.engine.addPeer('a', 1);
    h.engine.start();
    for (let i = 0; i < 10; i++) {
      h.advance(50);
      h.engine.onHeartbeat('a', [h.sent[0]!.unit.unitId]);
      h.engine.tick();
    }
    expect(h.engine.report().leaseExpiries).toBe(0);
  });

  it('k=2 verification catches a corrupting peer via a tie-break replica', () => {
    const h = harness({ policy: 'work-stealing', verifyFraction: 1, seed: 3 }, 6);
    ['a', 'b', 'evil'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    drain(h, ['a', 'b', 'evil'], new Set(['evil']));
    const r = h.engine.report();
    expect(r.complete).toBe(true);
    expect(r.verifiedTasks).toBe(6);
    expect(r.mismatches).toBeGreaterThan(0);
    expect(r.faultyPeers).toEqual(['evil']);
    const honest = harness({ policy: 'work-stealing' }, 6);
    ['a', 'b'].forEach((p) => honest.engine.addPeer(p, 1));
    honest.engine.start();
    drain(honest, ['a', 'b']);
    expect(r.outputDigest).toBe(honest.engine.report().outputDigest);
  });

  it('sampled verification quarantines the faulty peer and re-runs its unverified results', () => {
    const h = harness({ policy: 'work-stealing', verifyFraction: 0.3, seed: 2 }, 30);
    ['a', 'b', 'evil'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    drain(h, ['a', 'b', 'evil'], new Set(['evil']));
    const r = h.engine.report();
    const honest = harness({ policy: 'work-stealing' }, 30);
    ['a', 'b'].forEach((p) => honest.engine.addPeer(p, 1));
    honest.engine.start();
    drain(honest, ['a', 'b']);
    expect(r.complete).toBe(true);
    expect(r.faultyPeers).toEqual(['evil']);
    expect(r.reopenedTasks).toBeGreaterThan(0);
    expect(r.outputDigest).toBe(honest.engine.report().outputDigest);
    expect(r.events.some((e) => e.kind === 'quarantined' && e.peerId === 'evil')).toBe(true);
  });

  it('replicas of one task never run on the same peer', () => {
    const h = harness({ policy: 'ewma', verifyFraction: 1 }, 8);
    ['a', 'b'].forEach((p) => h.engine.addPeer(p, 1));
    h.engine.start();
    drain(h, ['a', 'b']);
    const byTask = new Map<string, Set<string>>();
    for (const s of h.sent) byTask.set(s.unit.taskId, (byTask.get(s.unit.taskId) ?? new Set()).add(s.peerId));
    expect([...byTask.values()].every((peers) => peers.size === 2)).toBe(true);
  });
});
