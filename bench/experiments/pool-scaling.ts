/** (f) Worker-pool scaling inside one browser page: 1..8 Web Workers, WASM vs JS per kernel. */
import type { PoolBenchResult } from '../../src/browser/pool-bench.js';
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import { IMPLS } from '../../src/core/kernels/types.js';
import { median } from '../../src/core/util/stats.js';
import { runPoolBenches } from '../cluster.js';
import type { ExperimentContext } from './context.js';

export interface PoolScalingResult {
  readonly workers: readonly number[];
  readonly repeats: number;
  readonly jobs: Readonly<Record<string, JobConfig>>;
  /** Median work units/s per (kernel, impl, workers). */
  readonly medianUnitsPerSec: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;
  readonly raw: readonly PoolBenchResult[];
}

export async function runPoolScaling(ctx: ExperimentContext): Promise<PoolScalingResult> {
  const workers = ctx.quick ? [1, 2, 4] : [1, 2, 3, 4, 5, 6, 7, 8];
  const repeats = ctx.quick ? 1 : 5;
  const jobs: Record<string, JobConfig> = {
    mandelbrot: { kernel: 'mandelbrot', width: 1024, height: ctx.quick ? 256 : 512, rowsPerTask: 8, maxIter: 1000 },
    matmul: { kernel: 'matmul', n: ctx.quick ? 512 : 1024, k: 512, bs: 64, seed: 3 },
    montecarlo: { kernel: 'montecarlo', tasks: 64, samplesPerTask: ctx.quick ? 500_000 : 2_000_000, seed: 9 },
  };
  const raw: PoolBenchResult[] = [];
  const medianUnitsPerSec: Record<string, Record<string, number[]>> = {};
  for (const [name, job] of Object.entries(jobs)) {
    medianUnitsPerSec[name] = {};
    for (const impl of IMPLS) {
      const results = await runPoolBenches(ctx.browser, ctx.baseUrl, workers.map((w) => ({ job, impl, workers: w, repeats })));
      raw.push(...results);
      medianUnitsPerSec[name]![impl] = results.map((r) => median(r.unitsPerSec));
      ctx.log(`(f) ${name} ${impl} units/s: ${medianUnitsPerSec[name]![impl]!.map((x) => x.toExponential(2)).join(' ')}`);
    }
  }
  return { workers, repeats, jobs, medianUnitsPerSec, raw };
}
