/**
 * Pure token-bucket shaper. Tokens are bytes; the bucket refills at `rateBps` up to `burstBytes`.
 * A reservation may drive the bucket negative (debt), which delays the departure time of this
 * and all later frames — giving FIFO, rate-limited departures.
 */

export interface TokenBucketConfig {
  readonly rateBps: number;
  readonly burstBytes: number;
}

export interface TokenBucketState {
  readonly tokens: number;
  readonly lastMs: number;
}

export interface Reservation {
  readonly state: TokenBucketState;
  /** Absolute time (ms) at which the frame has fully left the shaper. */
  readonly departAtMs: number;
}

/** A full bucket at time `nowMs`. */
export function initialBucket(config: TokenBucketConfig, nowMs: number): TokenBucketState {
  return { tokens: config.burstBytes, lastMs: nowMs };
}

/** Reserve `bytes` at `nowMs`; returns the new state and the frame's departure time. */
export function reserve(config: TokenBucketConfig, state: TokenBucketState, bytes: number, nowMs: number): Reservation {
  if (config.rateBps <= 0) throw new RangeError('rateBps must be > 0');
  if (bytes < 0) throw new RangeError('bytes must be >= 0');
  const elapsed = Math.max(0, nowMs - state.lastMs);
  const refilled = Math.min(config.burstBytes, state.tokens + (elapsed * config.rateBps) / 1000);
  const tokens = refilled - bytes;
  const departAtMs = tokens >= 0 ? nowMs : nowMs + (-tokens / config.rateBps) * 1000;
  return { state: { tokens, lastMs: Math.max(nowMs, state.lastMs) }, departAtMs };
}
