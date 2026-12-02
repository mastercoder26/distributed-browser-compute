/**
 * Pure-JavaScript reference kernels. Arithmetic order matches assembly/kernels.ts exactly so
 * WASM and JS outputs are bit-identical (verified in tests/unit/kernels.test.ts).
 */
import type { KernelExecutor, KernelParams, MandelbrotParams, MatmulParams, MonteCarloParams } from './types.js';
import { expectedInputBytes } from './types.js';

/** Mandelbrot tile -> u16 iteration counts. */
export function mandelbrotJs(p: MandelbrotParams): Uint16Array {
  const out = new Uint16Array(p.rows * p.width);
  const dx = (p.x1 - p.x0) / p.width;
  const dy = (p.y1 - p.y0) / p.height;
  for (let r = 0; r < p.rows; r++) {
    const ci = p.y0 + (p.rowStart + r) * dy;
    const base = r * p.width;
    for (let c = 0; c < p.width; c++) {
      const cr = p.x0 + c * dx;
      let zr = 0;
      let zi = 0;
      let zr2 = 0;
      let zi2 = 0;
      let it = 0;
      while (it < p.maxIter && zr2 + zi2 <= 4) {
        zi = 2 * zr * zi + ci;
        zr = zr2 - zi2 + cr;
        zr2 = zr * zr;
        zi2 = zi * zi;
        it++;
      }
      out[base + c] = it;
    }
  }
  return out;
}

/** Blocked f32 matmul, i-k-j order, f32 rounding after every mul and add. */
export function matmulJs(p: MatmulParams, a: Float32Array, b: Float32Array): Float32Array {
  const { bs, k } = p;
  const c = new Float32Array(bs * bs);
  for (let i = 0; i < bs; i++) {
    const cRow = i * bs;
    const aRow = i * k;
    for (let q = 0; q < k; q++) {
      const av = a[aRow + q]!;
      const bRow = q * bs;
      for (let j = 0; j < bs; j++) {
        c[cRow + j] = c[cRow + j]! + Math.fround(av * b[bRow + j]!);
      }
    }
  }
  return c;
}

/** Monte Carlo pi chunk with the same xorshift32 stream as the WASM kernel. */
export function montecarloJs(p: MonteCarloParams): number {
  let s = p.seed >>> 0 === 0 ? 0x9e3779b9 : p.seed >>> 0;
  let inside = 0;
  const r2 = 4294967296;
  for (let n = 0; n < p.samples; n++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    const x = s & 0xffff;
    const y = s >>> 16;
    if (x * x + y * y < r2) inside++;
  }
  return inside;
}

/** Split a matmul payload into its A and B views (copies to guarantee alignment). */
export function splitMatmulInput(p: MatmulParams, input: Uint8Array): { a: Float32Array; b: Float32Array } {
  const need = expectedInputBytes(p);
  if (input.byteLength !== need) {
    throw new RangeError(`matmul input must be ${need} bytes, got ${input.byteLength}`);
  }
  const half = need / 2;
  const a = new Float32Array(input.slice(0, half).buffer);
  const b = new Float32Array(input.slice(half).buffer);
  return { a, b };
}

/** Executor that runs the JS reference kernels. */
export function createJsExecutor(): KernelExecutor {
  return {
    impl: 'js',
    run(params: KernelParams, input: Uint8Array): Uint8Array {
      switch (params.kernel) {
        case 'mandelbrot':
          return new Uint8Array(mandelbrotJs(params).buffer);
        case 'matmul': {
          const { a, b } = splitMatmulInput(params, input);
          return new Uint8Array(matmulJs(params, a, b).buffer);
        }
        case 'montecarlo':
          return new Uint8Array(new Uint32Array([montecarloJs(params), params.samples]).buffer);
      }
    },
  };
}
