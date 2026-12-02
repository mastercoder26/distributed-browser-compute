// WebAssembly compute kernels (AssemblyScript source, compiled by `npm run build:wasm`).
//
// Memory model: the host (src/core/kernels/wasm-kernels.ts) owns the linear memory
// region that starts at `scratchBase()`. It writes inputs there, calls a kernel with
// raw byte offsets and reads outputs back. The `stub` runtime never allocates, so
// nothing else touches that region. Every kernel mirrors the arithmetic order of the
// JS reference kernels in src/core/kernels/js-kernels.ts bit-for-bit.

/** First byte offset that the host may use as scratch space. */
export function scratchBase(): usize {
  return (__heap_base + 15) & ~(<usize>15);
}

/** Grow linear memory so that at least `bytes` bytes are addressable. Returns false on failure. */
export function ensureMemory(bytes: usize): bool {
  const needPages = <i32>((bytes + 0xffff) >>> 16);
  const havePages = memory.size();
  if (needPages <= havePages) return true;
  return memory.grow(needPages - havePages) >= 0;
}

/**
 * Mandelbrot escape-time tile. Writes `rows * width` u16 iteration counts to `outPtr`
 * for image rows [rowStart, rowStart + rows) of a width x height image spanning
 * [x0, x1] x [y0, y1].
 */
export function mandelbrot(
  outPtr: usize, width: i32, height: i32, rowStart: i32, rows: i32,
  x0: f64, y0: f64, x1: f64, y1: f64, maxIter: i32,
): void {
  const dx = (x1 - x0) / <f64>width;
  const dy = (y1 - y0) / <f64>height;
  for (let r = 0; r < rows; r++) {
    const ci = y0 + <f64>(rowStart + r) * dy;
    const rowPtr = outPtr + (<usize>(r * width) << 1);
    for (let c = 0; c < width; c++) {
      const cr = x0 + <f64>c * dx;
      let zr = 0.0;
      let zi = 0.0;
      let zr2 = 0.0;
      let zi2 = 0.0;
      let it = 0;
      while (it < maxIter && zr2 + zi2 <= 4.0) {
        zi = 2.0 * zr * zi + ci;
        zr = zr2 - zi2 + cr;
        zr2 = zr * zr;
        zi2 = zi * zi;
        it++;
      }
      store<u16>(rowPtr + (<usize>c << 1), <u16>it);
    }
  }
}

/**
 * Scalar blocked matmul: C[bs x bs] = A[bs x k] * B[k x bs] (row-major f32), i-k-j order.
 */
export function matmul(aPtr: usize, bPtr: usize, cPtr: usize, bs: i32, k: i32): void {
  memory.fill(cPtr, 0, <usize>(bs * bs) << 2);
  for (let i = 0; i < bs; i++) {
    const cRow = cPtr + (<usize>(i * bs) << 2);
    const aRow = aPtr + (<usize>(i * k) << 2);
    for (let p = 0; p < k; p++) {
      const a = load<f32>(aRow + (<usize>p << 2));
      const bRow = bPtr + (<usize>(p * bs) << 2);
      for (let j = 0; j < bs; j++) {
        const off = <usize>j << 2;
        store<f32>(cRow + off, load<f32>(cRow + off) + a * load<f32>(bRow + off));
      }
    }
  }
}

/**
 * 128-bit SIMD blocked matmul with identical rounding to `matmul` (separate mul and add,
 * no fused multiply-add). Requires bs % 4 == 0.
 */
export function matmulSimd(aPtr: usize, bPtr: usize, cPtr: usize, bs: i32, k: i32): void {
  memory.fill(cPtr, 0, <usize>(bs * bs) << 2);
  for (let i = 0; i < bs; i++) {
    const cRow = cPtr + (<usize>(i * bs) << 2);
    const aRow = aPtr + (<usize>(i * k) << 2);
    for (let p = 0; p < k; p++) {
      const a = f32x4.splat(load<f32>(aRow + (<usize>p << 2)));
      const bRow = bPtr + (<usize>(p * bs) << 2);
      for (let j = 0; j < bs; j += 4) {
        const off = <usize>j << 2;
        const prod = f32x4.mul(a, v128.load(bRow + off));
        v128.store(cRow + off, f32x4.add(v128.load(cRow + off), prod));
      }
    }
  }
}

/**
 * Monte Carlo pi estimator: counts xorshift32 samples (x, y) in [0, 65535]^2 that fall
 * strictly inside the quarter circle of radius 65536.
 */
export function montecarlo(seed: u32, samples: u32): u32 {
  let s = seed == 0 ? <u32>0x9e3779b9 : seed;
  let inside: u32 = 0;
  const r2: u64 = <u64>1 << 32;
  for (let n: u32 = 0; n < samples; n++) {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    const x = <u64>(s & 0xffff);
    const y = <u64>(s >>> 16);
    if (x * x + y * y < r2) inside++;
  }
  return inside;
}
