/** (a) Speedup vs number of peers for WASM vs JS kernels (1 Web Worker per peer, no emulated latency). */
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import type { Impl } from '../../src/core/kernels/types.js';
import { Cluster } from '../cluster.js';
import type { RunSummary } from '../summary.js';
import { medianMakespan, summarize } from '../summary.js';
import type { ExperimentContext } from './context.js';

export interface ScalingSeries {
  readonly label: string;
  readonly kernel: string;
  readonly impl: Impl;
  readonly job: JobConfig;
  readonly peers: readonly number[];
  readonly medianMakespanMs: readonly number[];
  readonly speedup: readonly number[];
  readonly runs: readonly (readonly RunSummary[])[];
}

export interface ScalingResult {
  readonly maxPeers: number;
  readonly repeats: number;
  readonly policy: string;
  readonly series: readonly ScalingSeries[];
}

export async function runScaling(ctx: ExperimentContext): Promise<ScalingResult> {
  const maxPeers = ctx.quick ? 4 : 8;
  const repeats = ctx.quick ? 1 : 3;
  const configs: readonly { label: string; impl: Impl; job: JobConfig }[] = [
    { label: 'Mandelbrot WASM', impl: 'wasm', job: { kernel: 'mandelbrot', width: 2048, height: ctx.quick ? 512 : 1536, rowsPerTask: 8, maxIter: 1000 } },
    { label: 'Mandelbrot JS', impl: 'js', job: { kernel: 'mandelbrot', width: 2048, height: ctx.quick ? 512 : 1536, rowsPerTask: 8, maxIter: 1000 } },
    { label: 'Matmul WASM-SIMD', impl: 'wasm', job: { kernel: 'matmul', n: ctx.quick ? 512 : 1024, k: 512, bs: 128, seed: 11 } },
    { label: 'Matmul JS', impl: 'js', job: { kernel: 'matmul', n: ctx.quick ? 512 : 1024, k: 512, bs: 128, seed: 11 } },
  ];
  const cluster = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers: maxPeers, workersPerPeer: 1, executor: 'pool' });
  try {
    const ids = cluster.peers.map((p) => p.id);
    const peerCounts = Array.from({ length: maxPeers }, (_, i) => i + 1);
    const series: ScalingSeries[] = [];
    for (const cfg of configs) {
      // Warm-up run so JIT tier-up and WASM compilation are not charged to the first point.
      await cluster.runJob({ job: cfg.job, engine: { policy: 'work-stealing', impl: cfg.impl }, netem: { oneWayMs: 0, bandwidthBps: 0 }, peers: ids });
      const runs: RunSummary[][] = [];
      for (const n of peerCounts) {
        const reps: RunSummary[] = [];
        for (let r = 0; r < repeats; r++) {
          reps.push(summarize(await cluster.runJob({
            job: cfg.job, engine: { policy: 'work-stealing', impl: cfg.impl, seed: r + 1 },
            netem: { oneWayMs: 0, bandwidthBps: 0 }, peers: ids.slice(0, n),
          })));
        }
        runs.push(reps);
        ctx.log(`(a) ${cfg.label} peers=${n} makespan=${medianMakespan(reps).toFixed(0)} ms`);
      }
      const med = runs.map(medianMakespan);
      series.push({
        label: cfg.label, kernel: cfg.job.kernel, impl: cfg.impl, job: cfg.job, peers: peerCounts,
        medianMakespanMs: med, speedup: med.map((m) => med[0]! / m), runs,
      });
    }
    return { maxPeers, repeats, policy: 'work-stealing', series };
  } finally {
    await cluster.close();
  }
}
