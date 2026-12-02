import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimerApi } from '../../src/core/net/delay-link.js';
import { DEFAULT_BURST_BYTES, DelayLink, isTransparent } from '../../src/core/net/delay-link.js';
import { initialBucket, reserve } from '../../src/core/net/token-bucket.js';

describe('token bucket', () => {
  const cfg = { rateBps: 1000, burstBytes: 500 };

  it('lets a burst through immediately, then paces at the configured rate', () => {
    let s = initialBucket(cfg, 0);
    const r1 = reserve(cfg, s, 500, 0);
    expect(r1.departAtMs).toBe(0);
    s = r1.state;
    const r2 = reserve(cfg, s, 250, 0);
    expect(r2.departAtMs).toBeCloseTo(250, 6);
    const r3 = reserve(cfg, r2.state, 250, 0);
    expect(r3.departAtMs).toBeCloseTo(500, 6);
  });

  it('refills over time but never above the burst size', () => {
    const drained = reserve(cfg, initialBucket(cfg, 0), 500, 0).state;
    const later = reserve(cfg, drained, 500, 10_000);
    expect(later.departAtMs).toBe(10_000);
    expect(later.state.tokens).toBe(0);
  });

  it('long-run throughput equals the rate', () => {
    let s = initialBucket(cfg, 0);
    let last = 0;
    for (let i = 0; i < 100; i++) {
      const r = reserve(cfg, s, 100, 0);
      s = r.state;
      last = r.departAtMs;
    }
    expect(last).toBeCloseTo(((100 * 100 - 500) / 1000) * 1000, 6);
  });
});

describe('DelayLink (fake timers)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const timers = (): TimerApi => ({ now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) });

  it('delays every frame by the one-way latency and preserves order', () => {
    const t0 = Date.now();
    const got: [number, number][] = [];
    const link = new DelayLink({ oneWayMs: 40, bandwidthBps: 0 }, timers(), (b) => got.push([b[0]!, Date.now() - t0]));
    link.send(new Uint8Array([1]));
    vi.advanceTimersByTime(10);
    link.send(new Uint8Array([2]));
    vi.advanceTimersByTime(29);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(got).toEqual([[1, 40]]);
    vi.advanceTimersByTime(10);
    expect(got).toEqual([[1, 40], [2, 50]]);
  });

  it('shapes bandwidth: bytes beyond the burst wait for tokens, plus latency', () => {
    const t0 = Date.now();
    const got: number[] = [];
    const rate = 100_000; // bytes/s
    const link = new DelayLink({ oneWayMs: 5, bandwidthBps: rate }, timers(), () => got.push(Date.now() - t0));
    const size = DEFAULT_BURST_BYTES + 10_000; // 10 kB over the burst -> 100 ms at 100 kB/s
    const at = link.send(new Uint8Array(size));
    expect(at - t0).toBeCloseTo(105, 6);
    vi.advanceTimersByTime(104);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(got).toEqual([105]);
  });

  it('close drops queued frames', () => {
    const got: number[] = [];
    const link = new DelayLink({ oneWayMs: 10, bandwidthBps: 0 }, timers(), () => got.push(1));
    link.send(new Uint8Array(1));
    link.close();
    vi.advanceTimersByTime(100);
    expect(got).toEqual([]);
    expect(() => link.send(new Uint8Array(1))).toThrow();
  });

  it('isTransparent only for zero delay and no bandwidth cap', () => {
    expect(isTransparent({ oneWayMs: 0, bandwidthBps: 0 })).toBe(true);
    expect(isTransparent({ oneWayMs: 1, bandwidthBps: 0 })).toBe(false);
    expect(isTransparent({ oneWayMs: 0, bandwidthBps: 1 })).toBe(false);
  });
});
