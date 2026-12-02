/** Kernel identifiers, parameter shapes and the executor contract shared by JS and WASM. */

export const KERNEL_NAMES = ['mandelbrot', 'matmul', 'montecarlo'] as const;
export type KernelName = (typeof KERNEL_NAMES)[number];

export const IMPLS = ['wasm', 'js'] as const;
export type Impl = (typeof IMPLS)[number];

/** Rows [rowStart, rowStart+rows) of a width x height escape-time image. Output: u16 per pixel. */
export interface MandelbrotParams {
  readonly kernel: 'mandelbrot';
  readonly width: number;
  readonly height: number;
  readonly rowStart: number;
  readonly rows: number;
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly maxIter: number;
}

/** One C block (bs x bs) of C = A * B. Input payload: A block (bs x k) then B block (k x bs), f32. */
export interface MatmulParams {
  readonly kernel: 'matmul';
  readonly bs: number;
  readonly k: number;
  readonly row0: number;
  readonly col0: number;
}

/** Monte Carlo pi chunk. Output: [inside u32, samples u32]. */
export interface MonteCarloParams {
  readonly kernel: 'montecarlo';
  readonly seed: number;
  readonly samples: number;
}

export type KernelParams = MandelbrotParams | MatmulParams | MonteCarloParams;

/** A synchronous kernel executor; input/output are raw little-endian byte buffers. */
export interface KernelExecutor {
  readonly impl: Impl;
  run(params: KernelParams, input: Uint8Array): Uint8Array;
}

/** Byte length of the input payload a kernel expects. */
export function expectedInputBytes(p: KernelParams): number {
  return p.kernel === 'matmul' ? 2 * p.bs * p.k * 4 : 0;
}

/** Byte length of the output a kernel produces. */
export function outputBytes(p: KernelParams): number {
  switch (p.kernel) {
    case 'mandelbrot':
      return p.rows * p.width * 2;
    case 'matmul':
      return p.bs * p.bs * 4;
    case 'montecarlo':
      return 8;
  }
}

/**
 * Work actually performed, measured from the output: Mandelbrot = total escape iterations
 * (cost varies ~100x between rows, so pixels are a poor proxy), matmul = MACs,
 * Monte Carlo = samples. Used for per-peer speed estimates.
 */
export function measuredWork(p: KernelParams, output: Uint8Array): number {
  if (p.kernel !== 'mandelbrot') return workUnits(p);
  const iters = new Uint16Array(output.buffer, output.byteOffset, Math.floor(output.byteLength / 2));
  let total = 0;
  for (let i = 0; i < iters.length; i++) total += iters[i]!;
  return total;
}

/** Static work estimate known before execution (pixels, MACs, samples). */
export function workUnits(p: KernelParams): number {
  switch (p.kernel) {
    case 'mandelbrot':
      return p.rows * p.width;
    case 'matmul':
      return p.bs * p.bs * p.k;
    case 'montecarlo':
      return p.samples;
  }
}
