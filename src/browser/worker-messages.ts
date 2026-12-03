/** Messages between a peer's main thread and its compute Web Workers. */
import type { Impl, KernelParams } from '../core/kernels/types.js';

export type ToWorker =
  | { readonly type: 'init'; readonly module: WebAssembly.Module }
  | { readonly type: 'run'; readonly id: number; readonly impl: Impl; readonly params: KernelParams; readonly input: ArrayBuffer };

export type FromWorker =
  | { readonly type: 'ready' }
  | { readonly type: 'init-error'; readonly message: string }
  | { readonly type: 'done'; readonly id: number; readonly output: ArrayBuffer; readonly computeMs: number }
  | { readonly type: 'error'; readonly id: number; readonly message: string };
