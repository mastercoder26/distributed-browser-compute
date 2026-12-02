/**
 * Network emulator for one direction of a link: token-bucket bandwidth shaping followed by a
 * constant-delay queue. Frames are delivered in FIFO order to `deliver`. Clock and timers are
 * injected so behaviour is testable with fake timers.
 */
import type { NetemConfig } from '../protocol/messages.js';
import type { TokenBucketConfig, TokenBucketState } from './token-bucket.js';
import { initialBucket, reserve } from './token-bucket.js';

export interface TimerApi {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Bucket depth: 16 KiB, roughly one SCTP-sized burst. */
export const DEFAULT_BURST_BYTES = 16 * 1024;

interface Pending {
  readonly bytes: Uint8Array;
  readonly deliverAtMs: number;
}

/** True if the config adds no delay or shaping, so frames can bypass the emulator. */
export const isTransparent = (c: NetemConfig): boolean => c.oneWayMs <= 0 && c.bandwidthBps <= 0;

export class DelayLink {
  readonly #config: NetemConfig;
  readonly #bucketConfig: TokenBucketConfig | undefined;
  readonly #timers: TimerApi;
  readonly #deliver: (bytes: Uint8Array) => void;
  #bucket: TokenBucketState | undefined;
  #queue: readonly Pending[] = [];
  #timer: unknown = undefined;
  #closed = false;

  constructor(config: NetemConfig, timers: TimerApi, deliver: (bytes: Uint8Array) => void) {
    this.#config = config;
    this.#timers = timers;
    this.#deliver = deliver;
    this.#bucketConfig = config.bandwidthBps > 0 ? { rateBps: config.bandwidthBps, burstBytes: DEFAULT_BURST_BYTES } : undefined;
    this.#bucket = this.#bucketConfig ? initialBucket(this.#bucketConfig, timers.now()) : undefined;
  }

  /** Enqueue a frame; returns its scheduled delivery time. */
  send(bytes: Uint8Array): number {
    if (this.#closed) throw new Error('DelayLink is closed');
    const now = this.#timers.now();
    let departAt = now;
    if (this.#bucketConfig && this.#bucket) {
      const r = reserve(this.#bucketConfig, this.#bucket, bytes.byteLength, now);
      this.#bucket = r.state;
      departAt = r.departAtMs;
    }
    const deliverAtMs = departAt + this.#config.oneWayMs;
    this.#queue = [...this.#queue, { bytes, deliverAtMs }];
    this.#arm();
    return deliverAtMs;
  }

  /** Drop all queued frames and stop timers. */
  close(): void {
    this.#closed = true;
    this.#queue = [];
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #arm(): void {
    if (this.#timer !== undefined || this.#queue.length === 0) return;
    const head = this.#queue[0]!;
    const wait = Math.max(0, head.deliverAtMs - this.#timers.now());
    this.#timer = this.#timers.setTimeout(() => this.#flush(), wait);
  }

  #flush(): void {
    this.#timer = undefined;
    const now = this.#timers.now();
    const firstNotDue = this.#queue.findIndex((p) => p.deliverAtMs > now + 0.5);
    const cut = firstNotDue === -1 ? this.#queue.length : firstNotDue;
    const due = this.#queue.slice(0, cut);
    this.#queue = this.#queue.slice(cut);
    for (const p of due) this.#deliver(p.bytes);
    this.#arm();
  }
}
