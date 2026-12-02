/**
 * Signaling protocol (WebSocket, JSON). Used only for discovery and SDP/ICE exchange;
 * no compute data ever flows through the signaling server.
 */
import type { Result } from '../util/result.js';
import { err, ok } from '../util/result.js';
import { failures, isObj, isOneOf, isStr } from './guards.js';

export const ROLES = ['coordinator', 'worker'] as const;
export type Role = (typeof ROLES)[number];

export interface PeerInfo {
  readonly peerId: string;
  readonly role: Role;
}

export type ClientSignal =
  | { readonly type: 'join'; readonly room: string; readonly peerId: string; readonly role: Role }
  | { readonly type: 'signal'; readonly to: string; readonly data: SignalPayload };

export type ServerSignal =
  | { readonly type: 'welcome'; readonly peers: readonly PeerInfo[] }
  | { readonly type: 'peer-joined'; readonly peer: PeerInfo }
  | { readonly type: 'peer-left'; readonly peerId: string }
  | { readonly type: 'signal'; readonly from: string; readonly data: SignalPayload }
  | { readonly type: 'error'; readonly message: string };

/** SDP descriptions and ICE candidates as plain JSON. */
export type SignalPayload =
  | { readonly kind: 'description'; readonly sdpType: 'offer' | 'answer'; readonly sdp: string }
  | { readonly kind: 'candidate'; readonly candidate: string; readonly sdpMid: string | null; readonly sdpMLineIndex: number | null };

const MAX_SDP = 64 * 1024;

function validPayload(d: unknown): d is SignalPayload {
  if (!isObj(d)) return false;
  if (d['kind'] === 'description') {
    return isOneOf(d['sdpType'], ['offer', 'answer'] as const) && typeof d['sdp'] === 'string' && d['sdp'].length <= MAX_SDP;
  }
  if (d['kind'] === 'candidate') {
    return typeof d['candidate'] === 'string' && d['candidate'].length <= 2048 &&
      (d['sdpMid'] === null || typeof d['sdpMid'] === 'string') &&
      (d['sdpMLineIndex'] === null || typeof d['sdpMLineIndex'] === 'number');
  }
  return false;
}

/** Validate a message sent by a client to the server. */
export function parseClientSignal(text: string): Result<ClientSignal> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err('signal: not JSON');
  }
  if (!isObj(raw)) return err('signal: not an object');
  const checks: Readonly<Record<string, boolean>> | undefined =
    raw['type'] === 'join'
      ? { room: isStr(raw['room']), peerId: isStr(raw['peerId']), role: isOneOf(raw['role'], ROLES) }
      : raw['type'] === 'signal'
        ? { to: isStr(raw['to']), data: validPayload(raw['data']) }
        : undefined;
  if (checks === undefined) return err(`signal: unknown type ${String(raw['type'])}`);
  const bad = failures(checks);
  return bad.length === 0 ? ok(raw as unknown as ClientSignal) : err(`signal: invalid ${bad.join(', ')}`);
}

/** Validate a message received from the server. */
export function parseServerSignal(text: string): Result<ServerSignal> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err('server signal: not JSON');
  }
  if (!isObj(raw)) return err('server signal: not an object');
  switch (raw['type']) {
    case 'welcome':
      return Array.isArray(raw['peers']) ? ok(raw as unknown as ServerSignal) : err('welcome: peers');
    case 'peer-joined':
      return isObj(raw['peer']) && isStr(raw['peer']['peerId']) ? ok(raw as unknown as ServerSignal) : err('peer-joined: peer');
    case 'peer-left':
      return isStr(raw['peerId']) ? ok(raw as unknown as ServerSignal) : err('peer-left: peerId');
    case 'signal':
      return isStr(raw['from']) && validPayload(raw['data']) ? ok(raw as unknown as ServerSignal) : err('signal: from/data');
    case 'error':
      return ok(raw as unknown as ServerSignal);
    default:
      return err(`server signal: unknown type ${String(raw['type'])}`);
  }
}
