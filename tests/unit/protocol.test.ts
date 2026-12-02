import { describe, expect, it } from 'vitest';
import { Reassembler, decodeFrame, encodeFrame, fragment } from '../../src/core/protocol/codec.js';
import type { Message } from '../../src/core/protocol/messages.js';
import { PROTOCOL_VERSION, isCoordinatorMessage, validateMessage } from '../../src/core/protocol/messages.js';

const assign: Message = {
  type: 'assign', unitId: 't3#0', taskId: 't3', attempt: 1, impl: 'wasm',
  params: { kernel: 'mandelbrot', width: 64, height: 64, rowStart: 8, rows: 8, x0: -2, y0: -1, x1: 1, y1: 1, maxIter: 100 },
};

describe('message validation', () => {
  it('accepts well-formed messages of every type', () => {
    const msgs: unknown[] = [
      assign,
      { type: 'configure', netem: { oneWayMs: 10, bandwidthBps: 0 }, heartbeatMs: 200 },
      { type: 'cancel', unitId: 'x#0' },
      { type: 'ping', seq: 1, t: 12.5 },
      { type: 'pong', seq: 1, t: 12.5 },
      { type: 'hello', version: PROTOCOL_VERSION, peerId: 'p1', workers: 2, executor: 'pool' },
      { type: 'configured' },
      { type: 'result', unitId: 't#0', taskId: 't', attempt: 0, peerId: 'p', hash: '0123abcd', work: 10, timing: { decodeMs: 0, queueMs: 1, computeMs: 2, encodeMs: 0, residenceMs: 3 } },
      { type: 'task-error', unitId: 't#0', attempt: 0, message: 'boom' },
      { type: 'heartbeat', peerId: 'p', seq: 3, inflight: ['t#0'] },
    ];
    for (const m of msgs) expect(validateMessage(m)).toMatchObject({ ok: true });
  });

  it.each([
    [{ type: 'nope' }, /unknown type/],
    [null, /not an object/],
    [{ ...assign, attempt: -1 }, /attempt/],
    [{ ...assign, impl: 'gpu' }, /impl/],
    [{ ...assign, params: { kernel: 'mandelbrot', width: 0 } }, /params/],
    [{ ...assign, params: { kernel: 'mandelbrot', width: 8, height: 8, rowStart: 6, rows: 4, x0: 0, y0: 0, x1: 1, y1: 1, maxIter: 5 } }, /rows/],
    [{ ...assign, params: { kernel: 'rm -rf' } }, /unknown kernel/],
    [{ type: 'result', unitId: 't#0', taskId: 't', attempt: 0, peerId: 'p', hash: 'xyz', work: -1, timing: {} }, /hash, work, timing/],
    [{ type: 'hello', version: 999, peerId: 'p', workers: 1, executor: 'pool' }, /version/],
    [{ type: 'heartbeat', peerId: 'p', seq: 1, inflight: [1, 2] }, /inflight/],
    [{ type: 'configure', netem: { oneWayMs: -5, bandwidthBps: 0 }, heartbeatMs: 100 }, /netem/],
  ])('rejects %j', (raw, pattern) => {
    const r = validateMessage(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(pattern);
  });

  it('classifies direction', () => {
    expect(isCoordinatorMessage(assign)).toBe(true);
    expect(isCoordinatorMessage({ type: 'configured' })).toBe(false);
  });
});

describe('frame codec', () => {
  it('round-trips header and payload', () => {
    const payload = new Uint8Array([1, 2, 3, 250]);
    const r = decodeFrame(encodeFrame(assign, payload));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.message).toEqual(assign);
      expect([...r.value.payload]).toEqual([1, 2, 3, 250]);
    }
  });

  it('rejects truncated, oversized and non-JSON frames without throwing', () => {
    expect(decodeFrame(new Uint8Array(2)).ok).toBe(false);
    const bad = new Uint8Array(8);
    new DataView(bad.buffer).setUint32(0, 1_000_000, true);
    expect(decodeFrame(bad).ok).toBe(false);
    const junk = new Uint8Array([3, 0, 0, 0, 0x7b, 0x7b, 0x7b]);
    expect(decodeFrame(junk).ok).toBe(false);
  });

  it('fragments and reassembles large frames in order', () => {
    const payload = new Uint8Array(300_000).map((_, i) => i % 251);
    const frame = encodeFrame(assign, payload);
    const parts = fragment(frame, 64 * 1024);
    expect(parts.length).toBe(Math.ceil(frame.byteLength / (64 * 1024 - 1)));
    const r = new Reassembler();
    const results = parts.map((p) => r.push(p));
    expect(results.slice(0, -1).every((x) => x.ok && x.value === undefined)).toBe(true);
    const last = results.at(-1)!;
    expect(last.ok && last.value).toEqual(frame);
  });

  it('a tiny frame is a single fragment', () => {
    expect(fragment(new Uint8Array(10), 1024)).toHaveLength(1);
  });

  it('rejects malformed fragments', () => {
    expect(new Reassembler().push(new Uint8Array([7, 1])).ok).toBe(false);
    expect(new Reassembler().push(new Uint8Array(0)).ok).toBe(false);
  });
});
