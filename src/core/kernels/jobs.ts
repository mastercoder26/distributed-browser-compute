/** Job descriptions (JSON-serialisable) and their decomposition into independent tasks. */
import { randomF32 } from '../util/prng.js';
import type { KernelParams } from './types.js';

/** Standard Mandelbrot viewport used by every experiment. */
export const MANDELBROT_VIEW = { x0: -2.2, y0: -1.2, x1: 1.0, y1: 1.2 } as const;

export type JobConfig =
  | { readonly kernel: 'mandelbrot'; readonly width: number; readonly height: number; readonly rowsPerTask: number; readonly maxIter: number }
  | { readonly kernel: 'matmul'; readonly n: number; readonly k: number; readonly bs: number; readonly seed: number }
  | { readonly kernel: 'montecarlo'; readonly tasks: number; readonly samplesPerTask: number; readonly seed: number };

/** One independent unit of work. `makeInput` lazily materialises the payload (counted as serialisation). */
export interface TaskSpec {
  readonly id: string;
  readonly params: KernelParams;
  readonly makeInput: () => Uint8Array;
}

const EMPTY = new Uint8Array(0);

function mandelbrotTasks(c: Extract<JobConfig, { kernel: 'mandelbrot' }>): TaskSpec[] {
  const count = Math.ceil(c.height / c.rowsPerTask);
  return Array.from({ length: count }, (_, i) => {
    const rowStart = i * c.rowsPerTask;
    const rows = Math.min(c.rowsPerTask, c.height - rowStart);
    return {
      id: `t${i}`,
      params: { kernel: 'mandelbrot', width: c.width, height: c.height, rowStart, rows, ...MANDELBROT_VIEW, maxIter: c.maxIter },
      makeInput: () => EMPTY,
    } satisfies TaskSpec;
  });
}

function matmulTasks(c: Extract<JobConfig, { kernel: 'matmul' }>): TaskSpec[] {
  if (c.n % c.bs !== 0) throw new RangeError(`matmul n (${c.n}) must be divisible by bs (${c.bs})`);
  const a = randomF32(c.n * c.k, c.seed);
  const b = randomF32(c.k * c.n, c.seed + 1);
  const blocks = c.n / c.bs;
  return Array.from({ length: blocks * blocks }, (_, idx) => {
    const row0 = Math.floor(idx / blocks) * c.bs;
    const col0 = (idx % blocks) * c.bs;
    const makeInput = (): Uint8Array => {
      const buf = new Float32Array(2 * c.bs * c.k);
      buf.set(a.subarray(row0 * c.k, (row0 + c.bs) * c.k), 0);
      const off = c.bs * c.k;
      for (let q = 0; q < c.k; q++) {
        buf.set(b.subarray(q * c.n + col0, q * c.n + col0 + c.bs), off + q * c.bs);
      }
      return new Uint8Array(buf.buffer);
    };
    return { id: `t${idx}`, params: { kernel: 'matmul', bs: c.bs, k: c.k, row0, col0 }, makeInput } satisfies TaskSpec;
  });
}

function montecarloTasks(c: Extract<JobConfig, { kernel: 'montecarlo' }>): TaskSpec[] {
  return Array.from({ length: c.tasks }, (_, i) => ({
    id: `t${i}`,
    params: { kernel: 'montecarlo', seed: (c.seed + i * 0x9e3779b1) >>> 0, samples: c.samplesPerTask },
    makeInput: () => EMPTY,
  }) satisfies TaskSpec);
}

/** Decompose a job into tasks; ids are stable (`t<index>`) so results can be deduplicated. */
export function buildTasks(job: JobConfig): readonly TaskSpec[] {
  switch (job.kernel) {
    case 'mandelbrot':
      return mandelbrotTasks(job);
    case 'matmul':
      return matmulTasks(job);
    case 'montecarlo':
      return montecarloTasks(job);
  }
}
