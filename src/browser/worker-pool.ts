/**
 * Task executors for a browser peer:
 *  - WebWorkerPool: N dedicated Web Workers, each with its own WASM instance (default).
 *  - InlineExecutor: runs kernels on the page's main thread. Needed for CPU-heterogeneity
 *    experiments because Chrome's CDP `Emulation.setCPUThrottlingRate` throttles only the
 *    page main thread, not workers.
 */
import { createJsExecutor } from '../core/kernels/js-kernels.js';
import type { Impl, KernelExecutor, KernelParams } from '../core/kernels/types.js';
import { createWasmExecutor } from '../core/kernels/wasm-kernels.js';
import type { FromWorker, ToWorker } from './worker-messages.js';

export interface PoolTask {
  readonly unitId: string;
  readonly impl: Impl;
  readonly params: KernelParams;
  readonly input: Uint8Array;
}

export interface PoolResult {
  readonly output: Uint8Array;
  readonly computeMs: number;
  /** Time spent waiting for a free worker. */
  readonly queueMs: number;
}

export interface TaskExecutorPool {
  readonly size: number;
  submit(task: PoolTask): Promise<PoolResult>;
  /** Drop a queued (not yet running) task; returns true if it was dropped. */
  cancel(unitId: string): boolean;
  /** Unit ids queued or running. */
  inflight(): readonly string[];
  terminate(): void;
}

interface Queued {
  readonly task: PoolTask;
  readonly enqueuedAt: number;
  readonly resolve: (r: PoolResult) => void;
  readonly reject: (e: Error) => void;
}

interface Slot {
  readonly worker: Worker;
  running: { readonly id: number; readonly q: Queued; readonly startedAt: number } | undefined;
}

export class CancelledError extends Error {
  constructor(unitId: string) {
    super(`task ${unitId} cancelled`);
    this.name = 'CancelledError';
  }
}

function initWorker(url: string, module: WebAssembly.Module): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(url, { type: 'module' });
    worker.onerror = (e) => reject(new Error(`worker failed to start: ${e.message}`));
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      if (e.data.type === 'ready') resolve(worker);
      else if (e.data.type === 'init-error') reject(new Error(e.data.message));
    };
    worker.postMessage({ type: 'init', module } satisfies ToWorker);
  });
}

export class WebWorkerPool implements TaskExecutorPool {
  readonly #slots: Slot[];
  #queue: readonly Queued[] = [];
  #nextId = 1;

  private constructor(workers: readonly Worker[]) {
    this.#slots = workers.map((worker) => ({ worker, running: undefined }));
    for (const slot of this.#slots) slot.worker.onmessage = (e: MessageEvent<FromWorker>) => this.#onMessage(slot, e.data);
  }

  /** Spawn `n` workers from `workerUrl` and initialise each with the compiled module. */
  static async create(n: number, workerUrl: string, module: WebAssembly.Module): Promise<WebWorkerPool> {
    const workers = await Promise.all(Array.from({ length: n }, () => initWorker(workerUrl, module)));
    return new WebWorkerPool(workers);
  }

  get size(): number {
    return this.#slots.length;
  }

  submit(task: PoolTask): Promise<PoolResult> {
    return new Promise((resolve, reject) => {
      this.#queue = [...this.#queue, { task, enqueuedAt: performance.now(), resolve, reject }];
      this.#pump();
    });
  }

  cancel(unitId: string): boolean {
    const hit = this.#queue.find((q) => q.task.unitId === unitId);
    if (hit === undefined) return false;
    this.#queue = this.#queue.filter((q) => q !== hit);
    hit.reject(new CancelledError(unitId));
    return true;
  }

  inflight(): readonly string[] {
    return [...this.#slots.flatMap((s) => (s.running ? [s.running.q.task.unitId] : [])), ...this.#queue.map((q) => q.task.unitId)];
  }

  terminate(): void {
    for (const s of this.#slots) s.worker.terminate();
    for (const q of this.#queue) q.reject(new Error('pool terminated'));
    this.#queue = [];
  }

  #pump(): void {
    for (const slot of this.#slots) {
      if (slot.running !== undefined || this.#queue.length === 0) continue;
      const [q, ...rest] = this.#queue;
      this.#queue = rest;
      const id = this.#nextId++;
      slot.running = { id, q: q!, startedAt: performance.now() };
      const input = q!.task.input.slice().buffer;
      slot.worker.postMessage({ type: 'run', id, impl: q!.task.impl, params: q!.task.params, input } satisfies ToWorker, [input]);
    }
  }

  #onMessage(slot: Slot, msg: FromWorker): void {
    const running = slot.running;
    if (running === undefined || (msg.type !== 'done' && msg.type !== 'error') || msg.id !== running.id) return;
    slot.running = undefined;
    if (msg.type === 'done') {
      running.q.resolve({ output: new Uint8Array(msg.output), computeMs: msg.computeMs, queueMs: running.startedAt - running.q.enqueuedAt });
    } else {
      running.q.reject(new Error(msg.message));
    }
    this.#pump();
  }
}

/** Yield to the event loop without the 4 ms nested-setTimeout clamp. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => resolve();
    ch.port2.postMessage(null);
  });
}

export class InlineExecutor implements TaskExecutorPool {
  readonly size = 1;
  readonly #executors: Readonly<Record<Impl, KernelExecutor>>;
  #queue: readonly Queued[] = [];
  #running: string | undefined;
  #looping = false;

  private constructor(executors: Readonly<Record<Impl, KernelExecutor>>) {
    this.#executors = executors;
  }

  static async create(module: WebAssembly.Module): Promise<InlineExecutor> {
    return new InlineExecutor({ wasm: await createWasmExecutor(module), js: createJsExecutor() });
  }

  submit(task: PoolTask): Promise<PoolResult> {
    return new Promise((resolve, reject) => {
      this.#queue = [...this.#queue, { task, enqueuedAt: performance.now(), resolve, reject }];
      if (!this.#looping) void this.#loop();
    });
  }

  cancel(unitId: string): boolean {
    const hit = this.#queue.find((q) => q.task.unitId === unitId);
    if (hit === undefined) return false;
    this.#queue = this.#queue.filter((q) => q !== hit);
    hit.reject(new CancelledError(unitId));
    return true;
  }

  inflight(): readonly string[] {
    return [...(this.#running ? [this.#running] : []), ...this.#queue.map((q) => q.task.unitId)];
  }

  terminate(): void {
    for (const q of this.#queue) q.reject(new Error('executor terminated'));
    this.#queue = [];
  }

  async #loop(): Promise<void> {
    this.#looping = true;
    while (this.#queue.length > 0) {
      const [q, ...rest] = this.#queue;
      this.#queue = rest;
      this.#running = q!.task.unitId;
      const startedAt = performance.now();
      try {
        const output = this.#executors[q!.task.impl].run(q!.task.params, q!.task.input);
        q!.resolve({ output, computeMs: performance.now() - startedAt, queueMs: startedAt - q!.enqueuedAt });
      } catch (error) {
        q!.reject(error as Error);
      }
      this.#running = undefined;
      // Let network events (heartbeats, new frames) run between tasks.
      await yieldToEventLoop();
    }
    this.#looping = false;
  }
}
