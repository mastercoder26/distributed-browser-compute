/** Page entry for a worker peer: `peer.html?room=..&id=..&workers=..&executor=pool|inline&corrupt=0|1`. */
import type { ExecutorKind } from '../core/protocol/messages.js';
import { PeerNode } from './peer-node.js';
import type { PoolBenchRequest, PoolBenchResult } from './pool-bench.js';
import { runPoolBench } from './pool-bench.js';
import type { TaskExecutorPool } from './worker-pool.js';
import { InlineExecutor, WebWorkerPool } from './worker-pool.js';

export interface PeerPageApi {
  readonly ready: Promise<void>;
  status(): ReturnType<PeerNode['status']> | undefined;
  poolBench(req: PoolBenchRequest): Promise<PoolBenchResult>;
}

declare global {
  interface Window {
    dbcPeer?: PeerPageApi;
  }
}

const WORKER_URL = new URL('./compute-worker.js', import.meta.url).href;
const params = new URLSearchParams(location.search);
const executor: ExecutorKind = params.get('executor') === 'inline' ? 'inline' : 'pool';
const workers = Math.max(1, Math.min(16, Number(params.get('workers') ?? '1') || 1));
const modulePromise = WebAssembly.compileStreaming(fetch(new URL('./kernels.wasm', import.meta.url)));
let node: PeerNode | undefined;

async function boot(): Promise<void> {
  const module = await modulePromise;
  const room = params.get('room');
  const id = params.get('id');
  if (room === null || id === null) return; // bench-only page (pool scaling)
  const pool: TaskExecutorPool = executor === 'inline' ? await InlineExecutor.create(module) : await WebWorkerPool.create(workers, WORKER_URL, module);
  const signalingUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signal`;
  node = new PeerNode({ signalingUrl, room, peerId: id, executor, pool, corrupt: params.get('corrupt') === '1' });
  await node.start();
}

window.dbcPeer = {
  ready: boot(),
  status: () => node?.status(),
  poolBench: async (req) => runPoolBench(req, WORKER_URL, await modulePromise),
};
