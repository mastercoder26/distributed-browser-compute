/**
 * Integration: real headless Chromium pages, real WebRTC DataChannels, real Web Workers and
 * WASM. Three worker peers complete a job; then a peer is killed mid-run and its tasks are
 * re-executed elsewhere with an identical final output digest.
 * Requires `npm run build` (done automatically by `npm test`).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Cluster, launchBrowser } from '../../bench/cluster.js';
import type { RunJobRequest } from '../../src/browser/coordinator.js';
import type { RunningServer } from '../../src/server/http-server.js';
import { startServer } from '../../src/server/http-server.js';

const dist = join(import.meta.dirname, '..', '..', 'dist');
let server: RunningServer;
let browser: Browser;

const job: RunJobRequest['job'] = { kernel: 'mandelbrot', width: 1024, height: 768, rowsPerTask: 4, maxIter: 2000 };
const netem = { oneWayMs: 0, bandwidthBps: 0 };

beforeAll(async () => {
  if (!existsSync(join(dist, 'peer.js')) || !existsSync(join(dist, 'kernels.wasm'))) {
    throw new Error('dist/ is missing: run `npm run build` first');
  }
  server = await startServer(dist);
  browser = await launchBrowser();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

describe('3 browser peers over WebRTC', () => {
  it('complete a job, and a killed peer\'s tasks are re-executed', async () => {
    const healthy = await Cluster.launch(browser, server.url, { peers: 3, workersPerPeer: 1, executor: 'pool' });
    let reference: string;
    try {
      const rooms = server.signaling.rooms();
      expect([...rooms.values()].some((members) => members.length === 4)).toBe(true);
      const ok = await healthy.runJob({ job, engine: { policy: 'work-stealing', impl: 'wasm' }, netem });
      expect(ok.complete).toBe(true);
      expect(ok.tasksDone).toBe(192);
      expect(ok.peers.every((p) => p.unitsCompleted > 0)).toBe(true);
      const js = await healthy.runJob({ job, engine: { policy: 'ewma', impl: 'js' }, netem });
      expect(js.outputDigest).toBe(ok.outputDigest);
      reference = ok.outputDigest;
    } finally {
      await healthy.close();
    }

    const cluster = await Cluster.launch(browser, server.url, { peers: 3, workersPerPeer: 1, executor: 'pool' });
    try {
      const r = await cluster.runJobWithFailures(
        { job, engine: { policy: 'work-stealing', impl: 'wasm', peerTimeoutMs: 800, leaseMs: 1500 }, netem, timeoutMs: 30_000 },
        [2], 'close', 0.25,
      );
      expect(r.killedAtMs).toBeDefined();
      expect(r.complete).toBe(true);
      expect(r.timedOut).toBe(false);
      expect(r.peersLost).toBe(1);
      expect(r.reexecutions).toBeGreaterThanOrEqual(1);
      const requeued = r.events.filter((e) => e.kind === 'requeued').map((e) => e.unitId!);
      const rerunBySurvivor = r.records.filter((x) => requeued.includes(x.unitId) && x.peerId !== 'peer-2' && x.attempt >= 1 && x.accepted);
      expect(rerunBySurvivor.length).toBe(requeued.length);
      expect(r.outputDigest).toBe(reference);
    } finally {
      await cluster.close();
    }
  }, 90_000);
});
