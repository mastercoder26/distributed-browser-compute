/**
 * Host-side wrapper around build/kernels.wasm. Works in Node (tests), on a browser main
 * thread (inline executor) and inside Web Workers.
 */
import type { KernelExecutor, KernelParams } from './types.js';
import { expectedInputBytes, outputBytes } from './types.js';

interface KernelExports {
  readonly memory: WebAssembly.Memory;
  scratchBase(): number;
  ensureMemory(bytes: number): number;
  mandelbrot(
    outPtr: number, width: number, height: number, rowStart: number, rows: number,
    x0: number, y0: number, x1: number, y1: number, maxIter: number,
  ): void;
  matmul(aPtr: number, bPtr: number, cPtr: number, bs: number, k: number): void;
  matmulSimd(aPtr: number, bPtr: number, cPtr: number, bs: number, k: number): void;
  montecarlo(seed: number, samples: number): number;
}

const REQUIRED_EXPORTS = ['memory', 'scratchBase', 'ensureMemory', 'mandelbrot', 'matmul', 'matmulSimd', 'montecarlo'];

function asKernelExports(exports: WebAssembly.Exports): KernelExports {
  const missing = REQUIRED_EXPORTS.filter((name) => !(name in exports));
  if (missing.length > 0) throw new Error(`kernels.wasm is missing exports: ${missing.join(', ')}`);
  return exports as unknown as KernelExports;
}

const align16 = (n: number): number => (n + 15) & ~15;

/** Options for the WASM executor. */
export interface WasmExecutorOptions {
  /** Use the SIMD matmul (default true). The scalar variant exists for comparison. */
  readonly simd?: boolean;
}

/** Instantiate a compiled kernels module and wrap it as a KernelExecutor. */
export async function createWasmExecutor(
  module: WebAssembly.Module,
  options: WasmExecutorOptions = {},
): Promise<KernelExecutor> {
  const instance = await WebAssembly.instantiate(module, {
    env: {
      abort: (_msg: number, _file: number, line: number, col: number) => {
        throw new Error(`wasm abort at ${line}:${col}`);
      },
    },
  });
  const ex = asKernelExports(instance.exports);
  const base = ex.scratchBase();
  const useSimd = options.simd ?? true;

  const reserve = (bytes: number): void => {
    if (!ex.ensureMemory(base + bytes)) throw new RangeError(`cannot grow wasm memory to ${base + bytes} bytes`);
  };

  return {
    impl: 'wasm',
    run(params: KernelParams, input: Uint8Array): Uint8Array {
      const inBytes = expectedInputBytes(params);
      if (input.byteLength !== inBytes) {
        throw new RangeError(`${params.kernel} input must be ${inBytes} bytes, got ${input.byteLength}`);
      }
      const outLen = outputBytes(params);
      switch (params.kernel) {
        case 'mandelbrot': {
          reserve(outLen);
          ex.mandelbrot(base, params.width, params.height, params.rowStart, params.rows,
            params.x0, params.y0, params.x1, params.y1, params.maxIter);
          return new Uint8Array(ex.memory.buffer, base, outLen).slice();
        }
        case 'matmul': {
          if (useSimd && params.bs % 4 !== 0) throw new RangeError('SIMD matmul requires bs % 4 == 0');
          const outPtr = base + align16(inBytes);
          reserve(align16(inBytes) + outLen);
          new Uint8Array(ex.memory.buffer, base, inBytes).set(input);
          const aPtr = base;
          const bPtr = base + inBytes / 2;
          (useSimd ? ex.matmulSimd : ex.matmul)(aPtr, bPtr, outPtr, params.bs, params.k);
          return new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
        }
        case 'montecarlo': {
          const inside = ex.montecarlo(params.seed >>> 0, params.samples >>> 0) >>> 0;
          return new Uint8Array(new Uint32Array([inside, params.samples]).buffer);
        }
      }
    },
  };
}
