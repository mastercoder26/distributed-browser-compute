import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { createJsExecutor, mandelbrotJs, montecarloJs } from '../../src/core/kernels/js-kernels.js';
import { buildTasks } from '../../src/core/kernels/jobs.js';
import type { KernelExecutor, MandelbrotParams, MatmulParams } from '../../src/core/kernels/types.js';
import { createWasmExecutor } from '../../src/core/kernels/wasm-kernels.js';
import { fnv1a } from '../../src/core/util/hash.js';

const wasmPath = fileURLToPath(new URL('../../build/kernels.wasm', import.meta.url));
let wasmSimd: KernelExecutor;
let wasmScalar: KernelExecutor;
const js = createJsExecutor();

beforeAll(async () => {
  const module = await WebAssembly.compile(readFileSync(wasmPath));
  wasmSimd = await createWasmExecutor(module, { simd: true });
  wasmScalar = await createWasmExecutor(module, { simd: false });
});

describe('mandelbrot kernel', () => {
  const params: MandelbrotParams = { kernel: 'mandelbrot', width: 96, height: 64, rowStart: 16, rows: 24, x0: -2.2, y0: -1.2, x1: 1, y1: 1.2, maxIter: 300 };

  it('WASM output is bit-identical to the JS reference', () => {
    const a = wasmSimd.run(params, new Uint8Array(0));
    const b = js.run(params, new Uint8Array(0));
    expect(a.byteLength).toBe(96 * 24 * 2);
    expect(fnv1a(a)).toBe(fnv1a(b));
  });

  it('points inside the main cardioid reach maxIter and far points escape immediately', () => {
    const inside = mandelbrotJs({ ...params, width: 1, height: 1, rowStart: 0, rows: 1, x0: -0.25, x1: -0.2, y0: 0, y1: 0.01 });
    const outside = mandelbrotJs({ ...params, width: 1, height: 1, rowStart: 0, rows: 1, x0: 1.9, x1: 2, y0: 1.9, y1: 2 });
    expect(inside[0]).toBe(300);
    expect(outside[0]).toBe(1);
  });
});

describe('matmul kernel', () => {
  const tasks = buildTasks({ kernel: 'matmul', n: 32, k: 48, bs: 16, seed: 7 });

  it('SIMD and scalar WASM match the JS reference exactly for every block', () => {
    for (const t of tasks) {
      const input = t.makeInput();
      const ref = fnv1a(js.run(t.params, input));
      expect(fnv1a(wasmSimd.run(t.params, input))).toBe(ref);
      expect(fnv1a(wasmScalar.run(t.params, input))).toBe(ref);
    }
  });

  it('computes A*B against a naive float64 product within f32 tolerance', () => {
    const t = tasks[3]!;
    const p = t.params as MatmulParams;
    const input = t.makeInput();
    const f = new Float32Array(input.buffer.slice(0));
    const a = f.subarray(0, p.bs * p.k);
    const b = f.subarray(p.bs * p.k);
    const c = new Float32Array(wasmSimd.run(p, input).buffer);
    for (let i = 0; i < p.bs; i += 5) {
      for (let j = 0; j < p.bs; j += 3) {
        let ref = 0;
        for (let q = 0; q < p.k; q++) ref += a[i * p.k + q]! * b[q * p.bs + j]!;
        expect(c[i * p.bs + j]).toBeCloseTo(ref, 4);
      }
    }
  });

  it('rejects a payload of the wrong size', () => {
    expect(() => wasmSimd.run(tasks[0]!.params, new Uint8Array(12))).toThrow(RangeError);
  });
});

describe('montecarlo kernel', () => {
  it('WASM and JS count the same samples and estimate pi', () => {
    const p = { kernel: 'montecarlo' as const, seed: 12345, samples: 400_000 };
    const w = new Uint32Array(wasmSimd.run(p, new Uint8Array(0)).buffer.slice(0));
    expect(w[0]).toBe(montecarloJs(p));
    expect(w[1]).toBe(400_000);
    expect((4 * w[0]!) / w[1]!).toBeCloseTo(Math.PI, 2);
  });

  it('handles seed 0 identically in both implementations', () => {
    const p = { kernel: 'montecarlo' as const, seed: 0, samples: 1000 };
    const w = new Uint32Array(wasmSimd.run(p, new Uint8Array(0)).buffer.slice(0));
    expect(w[0]).toBe(montecarloJs(p));
  });
});
