/** Single-browser worker-pool scaling micro-benchmark (no network involved). */
import type { JobConfig } from '../core/kernels/jobs.js';
import { buildTasks } from '../core/kernels/jobs.js';
import type { Impl } from '../core/kernels/types.js';
import { workUnits } from '../core/kernels/types.js';
import { WebWorkerPool } from './worker-pool.js';

export interface PoolBenchRequest {
  readonly job: JobConfig;
  readonly impl: Impl;
  readonly workers: number;
  readonly repeats: number;
}

export interface PoolBenchResult {
  readonly workers: number;
  readonly impl: Impl;
  readonly kernel: string;
  readonly tasks: number;
  /** Wall time per repeat (ms). */
  readonly wallMs: readonly number[];
  /** Work units per second per repeat. */
  readonly unitsPerSec: readonly number[];
  readonly meanComputeMs: number;
}

/**
 * Spawn a fresh pool of `workers` Web Workers, warm every worker up with one task (JIT/tier-up),
 * then time `repeats` full passes over the job's tasks.
 */
export async function runPoolBench(req: PoolBenchRequest, workerUrl: string, module: WebAssembly.Module): Promise<PoolBenchResult> {
  const pool = await WebWorkerPool.create(req.workers, workerUrl, module);
  try {
    const tasks = buildTasks(req.job);
    const inputs = tasks.map((t) => t.makeInput());
    const totalUnits = tasks.reduce((a, t) => a + workUnits(t.params), 0);
    await Promise.all(Array.from({ length: req.workers }, (_, i) => {
      const t = tasks[i % tasks.length]!;
      return pool.submit({ unitId: `warm${i}`, impl: req.impl, params: t.params, input: inputs[i % tasks.length]! });
    }));
    const wallMs: number[] = [];
    const computeMs: number[] = [];
    for (let r = 0; r < req.repeats; r++) {
      const t0 = performance.now();
      const results = await Promise.all(tasks.map((t, i) => pool.submit({ unitId: `${t.id}-${r}`, impl: req.impl, params: t.params, input: inputs[i]! })));
      wallMs.push(performance.now() - t0);
      computeMs.push(...results.map((x) => x.computeMs));
    }
    return {
      workers: req.workers, impl: req.impl, kernel: req.job.kernel, tasks: tasks.length, wallMs,
      unitsPerSec: wallMs.map((w) => (totalUnits / w) * 1000),
      meanComputeMs: computeMs.reduce((a, b) => a + b, 0) / computeMs.length,
    };
  } finally {
    pool.terminate();
  }
}
