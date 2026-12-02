/**
 * DataChannel protocol between the coordinator and worker peers. Every frame carries a JSON
 * header (validated here at runtime) and an optional binary payload (task input / output).
 */
import type { Impl, KernelParams } from '../kernels/types.js';
import { IMPLS } from '../kernels/types.js';
import type { Result } from '../util/result.js';
import { err, ok } from '../util/result.js';
import type { Obj } from './guards.js';
import { failures, isInt, isNonNeg, isNum, isObj, isOneOf, isStr, isStrArray } from './guards.js';

export const PROTOCOL_VERSION = 1;

/** Network emulation settings applied to each endpoint's send path. */
export interface NetemConfig {
  /** One-way delay added to every frame (RTT = 2x). */
  readonly oneWayMs: number;
  /** Token-bucket rate in bytes/s; 0 disables the bandwidth limit. */
  readonly bandwidthBps: number;
}

export const EXECUTORS = ['pool', 'inline'] as const;
export type ExecutorKind = (typeof EXECUTORS)[number];

export interface PeerTiming {
  readonly decodeMs: number;
  readonly queueMs: number;
  readonly computeMs: number;
  readonly encodeMs: number;
  /** Time from frame receipt to result frame hand-off on the peer's clock. */
  readonly residenceMs: number;
}

export type CoordinatorMessage =
  | { readonly type: 'configure'; readonly netem: NetemConfig; readonly heartbeatMs: number }
  | { readonly type: 'assign'; readonly unitId: string; readonly taskId: string; readonly attempt: number; readonly impl: Impl; readonly params: KernelParams }
  | { readonly type: 'cancel'; readonly unitId: string }
  | { readonly type: 'ping'; readonly seq: number; readonly t: number };

export type PeerMessage =
  | { readonly type: 'hello'; readonly version: number; readonly peerId: string; readonly workers: number; readonly executor: ExecutorKind }
  | { readonly type: 'configured' }
  | { readonly type: 'result'; readonly unitId: string; readonly taskId: string; readonly attempt: number; readonly peerId: string; readonly hash: string; readonly work: number; readonly timing: PeerTiming }
  | { readonly type: 'task-error'; readonly unitId: string; readonly attempt: number; readonly message: string }
  | { readonly type: 'heartbeat'; readonly peerId: string; readonly seq: number; readonly inflight: readonly string[] }
  | { readonly type: 'pong'; readonly seq: number; readonly t: number };

export type Message = CoordinatorMessage | PeerMessage;

const MAX_DIM = 1 << 16;

function validateParams(p: unknown): Result<KernelParams> {
  if (!isObj(p)) return err('params: not an object');
  let bad: string[];
  switch (p['kernel']) {
    case 'mandelbrot':
      bad = failures({
        width: isInt(p['width'], 1, MAX_DIM), height: isInt(p['height'], 1, MAX_DIM),
        rowStart: isInt(p['rowStart'], 0, MAX_DIM), rows: isInt(p['rows'], 1, MAX_DIM),
        x0: isNum(p['x0']), y0: isNum(p['y0']), x1: isNum(p['x1']), y1: isNum(p['y1']),
        maxIter: isInt(p['maxIter'], 1, 65535),
      });
      if (bad.length === 0 && (p['rowStart'] as number) + (p['rows'] as number) > (p['height'] as number)) bad = ['rows'];
      break;
    case 'matmul':
      bad = failures({
        bs: isInt(p['bs'], 1, 1024), k: isInt(p['k'], 1, 8192),
        row0: isInt(p['row0'], 0, MAX_DIM), col0: isInt(p['col0'], 0, MAX_DIM),
      });
      break;
    case 'montecarlo':
      bad = failures({ seed: isInt(p['seed'], 0, 0xffffffff), samples: isInt(p['samples'], 1, 0xffffffff) });
      break;
    default:
      return err(`params.kernel: unknown kernel ${String(p['kernel'])}`);
  }
  return bad.length === 0 ? ok(p as unknown as KernelParams) : err(`params: invalid ${bad.join(', ')}`);
}

const validateNetem = (v: unknown): boolean =>
  isObj(v) && isNonNeg(v['oneWayMs']) && v['oneWayMs'] <= 10_000 && isNonNeg(v['bandwidthBps']);

const validateTiming = (v: unknown): boolean =>
  isObj(v) && ['decodeMs', 'queueMs', 'computeMs', 'encodeMs', 'residenceMs'].every((k) => isNonNeg(v[k]));

function fieldsFor(m: Obj): Readonly<Record<string, boolean>> | undefined {
  switch (m['type']) {
    case 'configure':
      return { netem: validateNetem(m['netem']), heartbeatMs: isInt(m['heartbeatMs'], 10, 60_000) };
    case 'assign':
      return { unitId: isStr(m['unitId']), taskId: isStr(m['taskId']), attempt: isInt(m['attempt']), impl: isOneOf(m['impl'], IMPLS) };
    case 'cancel':
      return { unitId: isStr(m['unitId']) };
    case 'ping':
    case 'pong':
      return { seq: isInt(m['seq']), t: isNum(m['t']) };
    case 'hello':
      return {
        version: m['version'] === PROTOCOL_VERSION, peerId: isStr(m['peerId']),
        workers: isInt(m['workers'], 1, 64), executor: isOneOf(m['executor'], EXECUTORS),
      };
    case 'configured':
      return {};
    case 'result':
      return {
        unitId: isStr(m['unitId']), taskId: isStr(m['taskId']), attempt: isInt(m['attempt']),
        peerId: isStr(m['peerId']), hash: typeof m['hash'] === 'string' && /^[0-9a-f]{8}$/.test(m['hash']), work: isNonNeg(m['work']),
        timing: validateTiming(m['timing']),
      };
    case 'task-error':
      return { unitId: isStr(m['unitId']), attempt: isInt(m['attempt']), message: typeof m['message'] === 'string' };
    case 'heartbeat':
      return { peerId: isStr(m['peerId']), seq: isInt(m['seq']), inflight: isStrArray(m['inflight']) };
    default:
      return undefined;
  }
}

/** Validate an untrusted decoded header and narrow it to a protocol message. */
export function validateMessage(raw: unknown): Result<Message> {
  if (!isObj(raw)) return err('message: not an object');
  const fields = fieldsFor(raw);
  if (fields === undefined) return err(`message: unknown type ${String(raw['type'])}`);
  const bad = failures(fields);
  if (bad.length > 0) return err(`${String(raw['type'])}: invalid ${bad.join(', ')}`);
  if (raw['type'] === 'assign') {
    const params = validateParams(raw['params']);
    if (!params.ok) return params;
  }
  return ok(raw as unknown as Message);
}

/** Type guards for the two directions. */
const COORDINATOR_TYPES = new Set(['configure', 'assign', 'cancel', 'ping']);
export const isCoordinatorMessage = (m: Message): m is CoordinatorMessage => COORDINATOR_TYPES.has(m.type);
export const isPeerMessage = (m: Message): m is PeerMessage => !COORDINATOR_TYPES.has(m.type);
