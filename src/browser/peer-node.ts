/**
 * Worker-peer runtime: accepts a WebRTC connection from the coordinator, executes assigned
 * units in its executor pool, returns results, and emits heartbeats listing in-flight units.
 */
import { decodeFrame, encodeFrame } from '../core/protocol/codec.js';
import type { CoordinatorMessage, ExecutorKind, PeerMessage } from '../core/protocol/messages.js';
import { PROTOCOL_VERSION, isCoordinatorMessage } from '../core/protocol/messages.js';
import { measuredWork } from '../core/kernels/types.js';
import { fnv1a } from '../core/util/hash.js';
import { PeerLink } from './peer-link.js';
import type { SignalingClient } from './signaling-client.js';
import { connectSignaling } from './signaling-client.js';
import type { TaskExecutorPool } from './worker-pool.js';
import { CancelledError } from './worker-pool.js';

export interface PeerNodeOptions {
  readonly signalingUrl: string;
  readonly room: string;
  readonly peerId: string;
  readonly executor: ExecutorKind;
  readonly pool: TaskExecutorPool;
  /** Fault injection: flip a byte in every output (Byzantine peer for verification tests). */
  readonly corrupt: boolean;
}

export interface PeerNodeStatus {
  readonly connected: boolean;
  readonly unitsCompleted: number;
  readonly errors: readonly string[];
}

const DEFAULT_HEARTBEAT_MS = 200;

export class PeerNode {
  readonly #opts: PeerNodeOptions;
  #signaling: SignalingClient | undefined;
  #link: PeerLink | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #hbSeq = 0;
  #unitsCompleted = 0;
  #errors: readonly string[] = [];

  constructor(opts: PeerNodeOptions) {
    this.#opts = opts;
  }

  status(): PeerNodeStatus {
    return { connected: this.#link?.open ?? false, unitsCompleted: this.#unitsCompleted, errors: this.#errors };
  }

  async start(): Promise<void> {
    const { client } = await connectSignaling(this.#opts.signalingUrl, this.#opts.room, { peerId: this.#opts.peerId, role: 'worker' }, {
      onPeerJoined: () => undefined,
      onPeerLeft: () => undefined,
      onSignal: (from, data) => {
        if (this.#link === undefined || this.#link.remoteId !== from) {
          this.#link?.close();
          this.#link = PeerLink.accept(from, (d) => this.#signaling?.send(from, d), {
            onOpen: () => this.#onOpen(),
            onFrame: (f, at) => this.#onFrame(f, at),
            onClose: () => this.#stopHeartbeat(),
            onError: (m) => this.#error(m),
          });
        }
        this.#link.handleSignal(data).catch((e: unknown) => this.#error(`signal handling: ${String(e)}`));
      },
      onError: (m) => this.#error(m),
    });
    this.#signaling = client;
  }

  #send(msg: PeerMessage, payload?: Uint8Array): void {
    this.#link?.send(encodeFrame(msg, payload));
  }

  #onOpen(): void {
    this.#send({ type: 'hello', version: PROTOCOL_VERSION, peerId: this.#opts.peerId, workers: this.#opts.pool.size, executor: this.#opts.executor });
    this.#startHeartbeat(DEFAULT_HEARTBEAT_MS);
  }

  #startHeartbeat(ms: number): void {
    this.#stopHeartbeat();
    this.#heartbeat = setInterval(() => {
      this.#send({ type: 'heartbeat', peerId: this.#opts.peerId, seq: this.#hbSeq++, inflight: this.#opts.pool.inflight() });
    }, ms);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
  }

  #onFrame(frame: Uint8Array, receivedAt: number): void {
    const decoded = decodeFrame(frame);
    if (!decoded.ok) {
      this.#error(decoded.error);
      return;
    }
    const { message, payload } = decoded.value;
    if (!isCoordinatorMessage(message)) {
      this.#error(`unexpected message ${message.type}`);
      return;
    }
    this.#handle(message, payload, receivedAt, performance.now() - receivedAt);
  }

  #handle(msg: CoordinatorMessage, payload: Uint8Array, receivedAt: number, decodeMs: number): void {
    switch (msg.type) {
      case 'configure':
        this.#link?.setNetem(msg.netem);
        this.#startHeartbeat(msg.heartbeatMs);
        this.#send({ type: 'configured' });
        break;
      case 'ping':
        this.#send({ type: 'pong', seq: msg.seq, t: msg.t });
        break;
      case 'cancel':
        this.#opts.pool.cancel(msg.unitId);
        break;
      case 'assign':
        this.#opts.pool.submit({ unitId: msg.unitId, impl: msg.impl, params: msg.params, input: payload.slice() }).then(
          (r) => {
            const t0 = performance.now();
            const output = this.#opts.corrupt ? Uint8Array.from(r.output, (b, i) => (i === 0 ? b ^ 0xff : b)) : r.output;
            const base = { type: 'result', unitId: msg.unitId, taskId: msg.taskId, attempt: msg.attempt, peerId: this.#opts.peerId, hash: fnv1a(output), work: measuredWork(msg.params, r.output) } as const;
            const timing = { decodeMs, queueMs: r.queueMs, computeMs: r.computeMs, encodeMs: 0, residenceMs: 0 };
            // Time one full encode (hash + frame build); the frame actually sent carries that value.
            encodeFrame({ ...base, timing }, output);
            const encodeMs = performance.now() - t0;
            const frame = encodeFrame({ ...base, timing: { ...timing, encodeMs, residenceMs: performance.now() - receivedAt } }, output);
            this.#unitsCompleted++;
            this.#link?.send(frame);
          },
          (e: unknown) => {
            if (e instanceof CancelledError) return;
            this.#send({ type: 'task-error', unitId: msg.unitId, attempt: msg.attempt, message: String(e) });
          },
        );
        break;
    }
  }

  #error(message: string): void {
    this.#errors = [...this.#errors.slice(-49), message];
  }
}
