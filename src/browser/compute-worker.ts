/** Web Worker entry: instantiates the WASM kernels once, then executes tasks on request. */
import { createJsExecutor } from '../core/kernels/js-kernels.js';
import type { Impl, KernelExecutor } from '../core/kernels/types.js';
import { createWasmExecutor } from '../core/kernels/wasm-kernels.js';
import type { FromWorker, ToWorker } from './worker-messages.js';

interface WorkerScope {
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  postMessage(msg: FromWorker, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
let executors: Readonly<Record<Impl, KernelExecutor>> | undefined;

scope.onmessage = (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  if (msg.type === 'init') {
    createWasmExecutor(msg.module).then(
      (wasm) => {
        executors = { wasm, js: createJsExecutor() };
        scope.postMessage({ type: 'ready' });
      },
      (error: unknown) => scope.postMessage({ type: 'init-error', message: String(error) }),
    );
    return;
  }
  if (executors === undefined) {
    scope.postMessage({ type: 'error', id: msg.id, message: 'worker not initialised' });
    return;
  }
  try {
    const t0 = performance.now();
    const out = executors[msg.impl].run(msg.params, new Uint8Array(msg.input));
    const computeMs = performance.now() - t0;
    const output = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength ? out.buffer : out.slice().buffer;
    scope.postMessage({ type: 'done', id: msg.id, output: output as ArrayBuffer, computeMs }, [output as ArrayBuffer]);
  } catch (error) {
    scope.postMessage({ type: 'error', id: msg.id, message: (error as Error).message });
  }
};
