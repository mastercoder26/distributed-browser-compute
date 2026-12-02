/**
 * Binary frame codec: [u32 LE header length][UTF-8 JSON header][payload bytes].
 * Also provides fragmentation so frames larger than the SCTP message limit can be sent
 * over an ordered, reliable DataChannel.
 */
import type { Result } from '../util/result.js';
import { err, ok } from '../util/result.js';
import type { Message } from './messages.js';
import { validateMessage } from './messages.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEADER_PREFIX = 4;
const MAX_HEADER_BYTES = 64 * 1024;

export interface DecodedFrame {
  readonly message: Message;
  readonly payload: Uint8Array;
}

/** Encode a header + payload into a single frame. */
export function encodeFrame(message: Message, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const header = encoder.encode(JSON.stringify(message));
  const frame = new Uint8Array(HEADER_PREFIX + header.byteLength + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, header.byteLength, true);
  frame.set(header, HEADER_PREFIX);
  frame.set(payload, HEADER_PREFIX + header.byteLength);
  return frame;
}

/** Decode and validate a frame; never throws. */
export function decodeFrame(frame: Uint8Array): Result<DecodedFrame> {
  if (frame.byteLength < HEADER_PREFIX) return err('frame: too short');
  const headerLen = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, true);
  if (headerLen > MAX_HEADER_BYTES || HEADER_PREFIX + headerLen > frame.byteLength) {
    return err(`frame: bad header length ${headerLen}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(frame.subarray(HEADER_PREFIX, HEADER_PREFIX + headerLen)));
  } catch (e) {
    return err(`frame: header is not JSON (${(e as Error).message})`);
  }
  const message = validateMessage(raw);
  if (!message.ok) return message;
  return ok({ message: message.value, payload: frame.subarray(HEADER_PREFIX + headerLen) });
}

const FLAG_MORE = 0;
const FLAG_LAST = 1;

/** Split a frame into fragments of at most `maxFragment` bytes (1-byte flag prefix each). */
export function fragment(frame: Uint8Array, maxFragment: number): Uint8Array[] {
  if (maxFragment < 2) throw new RangeError('maxFragment must be >= 2');
  const body = maxFragment - 1;
  const count = Math.max(1, Math.ceil(frame.byteLength / body));
  return Array.from({ length: count }, (_, i) => {
    const chunk = frame.subarray(i * body, Math.min(frame.byteLength, (i + 1) * body));
    const out = new Uint8Array(chunk.byteLength + 1);
    out[0] = i === count - 1 ? FLAG_LAST : FLAG_MORE;
    out.set(chunk, 1);
    return out;
  });
}

/**
 * Stateful reassembler for an ordered stream of fragments. Returns the completed frame
 * when the last fragment arrives, otherwise undefined.
 */
export class Reassembler {
  #parts: Uint8Array[] = [];
  #bytes = 0;

  push(fragmentBytes: Uint8Array): Result<Uint8Array | undefined> {
    if (fragmentBytes.byteLength < 1) return err('fragment: empty');
    const flag = fragmentBytes[0];
    if (flag !== FLAG_MORE && flag !== FLAG_LAST) return err(`fragment: bad flag ${String(flag)}`);
    this.#parts = [...this.#parts, fragmentBytes.subarray(1)];
    this.#bytes += fragmentBytes.byteLength - 1;
    if (flag === FLAG_MORE) return ok(undefined);
    const frame = new Uint8Array(this.#bytes);
    this.#parts.reduce((offset, part) => {
      frame.set(part, offset);
      return offset + part.byteLength;
    }, 0);
    this.#parts = [];
    this.#bytes = 0;
    return ok(frame);
  }
}
