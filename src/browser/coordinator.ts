/**
 * Coordinator browser runtime (star topology hub). Opens one WebRTC DataChannel per worker
 * peer, configures network emulation, and runs jobs through the transport-agnostic JobEngine.
 */
import { JobEngine } from '../core/engine/job-engine.js';
import type { EngineConfig, EngineTransport, JobReport } from '../core/engine/types.js';
import { DEFAULT_ENGINE_CONFIG } from '../core/engine/types.js';
import type { JobConfig } from '../core/kernels/jobs.js';
import { buildTasks } from '../core/kernels/jobs.js';
import { decodeFrame, encodeFrame } from '../core/protocol/codec.js';
import type { CoordinatorMessage, NetemConfig, PeerMessage } from '../core/protocol/messages.js';
import { isPeerMessage } from '../core/protocol/messages.js';
import { PeerLink } from './peer-link.js';
import type { SignalingClient } from './signaling-client.js';
import { connectSignaling } from './signaling-client.js';

export interface RunJobRequest {
  readonly job: JobConfig;
  readonly engine: Partial<EngineConfig>;
  readonly netem: NetemConfig;
  /** Restrict the job to these peers (default: all ready peers). */
  readonly peers?: readonly string[];
  readonly heartbeatMs?: number;
  readonly pingMs?: number;
  readonly tickMs?: number;
  readonly timeoutMs?: number;
}

export interface RunJobResult extends JobReport {
  readonly timedOut: boolean;
  readonly peerIds: readonly string[];
}

interface PeerEntry {
  readonly link: PeerLink;
  readonly hello: Extract<PeerMessage, { type: 'hello' }> | undefined;
}

const CONFIGURE_TIMEOUT_MS = 10_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Coordinator {
  readonly #signalingUrl: string;
  readonly #room: string;
  #signaling: SignalingClient | undefined;
  #peers: ReadonlyMap<string, PeerEntry> = new Map();
  #engine: JobEngine | undefined;
  #configured: ReadonlySet<string> = new Set();
  #onEngineEvent: () => void = () => undefined;
  #errors: readonly string[] = [];
  #pingSeq = 0;

  constructor(signalingUrl: string, room: string) {
    this.#signalingUrl = signalingUrl;
    this.#room = room;
  }

  async start(): Promise<void> {
    const { client, peers } = await connectSignaling(this.#signalingUrl, this.#room, { peerId: 'coordinator', role: 'coordinator' }, {
      onPeerJoined: (p) => {
        if (p.role === 'worker') void this.#connect(p.peerId);
      },
      onPeerLeft: () => undefined,
      onSignal: (from, data) => {
        this.#peers.get(from)?.link.handleSignal(data).catch((e: unknown) => this.#error(`signal from ${from}: ${String(e)}`));
      },
      onError: (m) => this.#error(m),
    });
    this.#signaling = client;
    await Promise.all(peers.filter((p) => p.role === 'worker').map((p) => this.#connect(p.peerId)));
  }

  /** Ids of peers whose DataChannel is open and that have said hello. */
  readyPeers(): readonly string[] {
    return [...this.#peers.entries()].filter(([, e]) => e.hello !== undefined && e.link.open).map(([id]) => id).sort(byNumericSuffix);
  }

  errors(): readonly string[] {
    return this.#errors;
  }

  progress(): { readonly tasksDone: number; readonly tasks: number } | undefined {
    return this.#engine?.progress;
  }

  /** Resolve once at least `n` peers are ready. */
  async waitForPeers(n: number, timeoutMs: number): Promise<readonly string[]> {
    const deadline = performance.now() + timeoutMs;
    while (this.readyPeers().length < n) {
      if (performance.now() > deadline) throw new Error(`only ${this.readyPeers().length}/${n} peers ready after ${timeoutMs} ms`);
      await sleep(25);
    }
    return this.readyPeers();
  }

  /** Run one job to completion (or timeout) and return the engine report. */
  async runJob(req: RunJobRequest): Promise<RunJobResult> {
    if (this.#engine !== undefined && !this.#engine.done) throw new Error('a job is already running');
    const peerIds = req.peers ?? this.readyPeers();
    const heartbeatMs = req.heartbeatMs ?? 200;
    await this.#configure(peerIds, req.netem, heartbeatMs);

    const config: EngineConfig = { ...DEFAULT_ENGINE_CONFIG, ...req.engine };
    const engine = new JobEngine(config, buildTasks(req.job), this.#transport(), () => performance.now());
    this.#engine = engine;
    for (const id of peerIds) engine.addPeer(id, this.#peers.get(id)?.hello?.workers ?? 1);

    const finished = new Promise<void>((resolve) => {
      this.#onEngineEvent = () => {
        if (engine.done) resolve();
      };
    });
    engine.start();
    const tick = setInterval(() => {
      engine.tick();
      this.#onEngineEvent();
    }, req.tickMs ?? 20);
    const ping = setInterval(() => this.#broadcast(peerIds, { type: 'ping', seq: this.#pingSeq++, t: performance.now() }), req.pingMs ?? 250);
    let timedOut = false;
    await Promise.race([finished, sleep(req.timeoutMs ?? 120_000).then(() => { timedOut = true; })]);
    clearInterval(tick);
    clearInterval(ping);
    this.#onEngineEvent = () => undefined;
    return { ...engine.report(), timedOut, peerIds };
  }

  async #configure(peerIds: readonly string[], netem: NetemConfig, heartbeatMs: number): Promise<void> {
    this.#configured = new Set();
    for (const id of peerIds) {
      const entry = this.#peers.get(id);
      if (entry === undefined || !entry.link.open) throw new Error(`peer ${id} is not connected`);
      entry.link.setNetem(netem);
      entry.link.send(encodeFrame({ type: 'configure', netem, heartbeatMs } satisfies CoordinatorMessage));
    }
    const deadline = performance.now() + CONFIGURE_TIMEOUT_MS + netem.oneWayMs * 4;
    while (!peerIds.every((id) => this.#configured.has(id))) {
      if (performance.now() > deadline) throw new Error('timed out waiting for peers to apply configuration');
      await sleep(10);
    }
  }

  #transport(): EngineTransport {
    return {
      sendAssign: (peerId, unit) => {
        const t0 = performance.now();
        const input = unit.makeInput();
        const frame = encodeFrame({ type: 'assign', unitId: unit.unitId, taskId: unit.taskId, attempt: unit.attempt, impl: unit.impl, params: unit.params }, input);
        this.#peers.get(peerId)?.link.send(frame);
        const sentAt = performance.now();
        return { encodeMs: sentAt - t0, sentAt };
      },
      sendCancel: (peerId, unitId) => {
        this.#peers.get(peerId)?.link.send(encodeFrame({ type: 'cancel', unitId }));
      },
    };
  }

  #broadcast(peerIds: readonly string[], msg: CoordinatorMessage): void {
    const frame = encodeFrame(msg);
    for (const id of peerIds) this.#peers.get(id)?.link.send(frame);
  }

  async #connect(peerId: string): Promise<void> {
    if (this.#peers.has(peerId)) return;
    try {
      const link = await PeerLink.initiate(peerId, (d) => this.#signaling?.send(peerId, d), {
        onOpen: () => undefined,
        onFrame: (frame, at) => this.#onFrame(peerId, frame, at),
        onClose: (reason) => {
          this.#engine?.removePeer(peerId, reason);
          this.#onEngineEvent();
        },
        onError: (m) => this.#error(`${peerId}: ${m}`),
      });
      this.#peers = new Map(this.#peers).set(peerId, { link, hello: undefined });
    } catch (e) {
      this.#error(`connect ${peerId}: ${String(e)}`);
    }
  }

  #onFrame(peerId: string, frame: Uint8Array, recvAt: number): void {
    const decoded = decodeFrame(frame);
    const decodeMs = performance.now() - recvAt;
    if (!decoded.ok) {
      this.#error(`${peerId}: ${decoded.error}`);
      return;
    }
    const msg = decoded.value.message;
    if (!isPeerMessage(msg)) {
      this.#error(`${peerId}: unexpected ${msg.type}`);
      return;
    }
    const engine = this.#engine;
    switch (msg.type) {
      case 'hello': {
        const entry = this.#peers.get(peerId);
        if (entry !== undefined) this.#peers = new Map(this.#peers).set(peerId, { ...entry, hello: msg });
        break;
      }
      case 'configured':
        this.#configured = new Set([...this.#configured, peerId]);
        break;
      case 'heartbeat':
        engine?.onHeartbeat(peerId, msg.inflight);
        break;
      case 'pong':
        engine?.onRtt(peerId, performance.now() - msg.t);
        break;
      case 'result':
        if (msg.peerId !== peerId) {
          this.#error(`${peerId}: result claims to be from ${msg.peerId}`);
          return;
        }
        engine?.onResult(msg, { recvAt, decodeMs });
        break;
      case 'task-error':
        engine?.onTaskError(peerId, msg.unitId, msg.message);
        break;
    }
    this.#onEngineEvent();
  }

  #error(message: string): void {
    this.#errors = [...this.#errors.slice(-99), message];
  }
}

/** Sort "peer-10" after "peer-9". */
function byNumericSuffix(a: string, b: string): number {
  const na = Number(/(\d+)$/.exec(a)?.[1] ?? Number.NaN);
  const nb = Number(/(\d+)$/.exec(b)?.[1] ?? Number.NaN);
  return Number.isNaN(na) || Number.isNaN(nb) ? a.localeCompare(b) : na - nb;
}
