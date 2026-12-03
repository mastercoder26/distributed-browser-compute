/** Browser WebSocket client for the signaling server. */
import type { PeerInfo, Role, ServerSignal, SignalPayload } from '../core/protocol/signaling.js';
import { parseServerSignal } from '../core/protocol/signaling.js';

export interface SignalingHandlers {
  onPeerJoined(peer: PeerInfo): void;
  onPeerLeft(peerId: string): void;
  onSignal(from: string, data: SignalPayload): void;
  onError(message: string): void;
}

export interface SignalingClient {
  send(to: string, data: SignalPayload): void;
  close(): void;
}

/** Connect, join `room`, and resolve with the peers that were already present. */
export function connectSignaling(
  url: string,
  room: string,
  self: { readonly peerId: string; readonly role: Role },
  handlers: SignalingHandlers,
): Promise<{ client: SignalingClient; peers: readonly PeerInfo[] }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let welcomed = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'join', room, ...self }));
    ws.onerror = () => {
      if (!welcomed) reject(new Error(`signaling connection to ${url} failed`));
      else handlers.onError('signaling socket error');
    };
    ws.onmessage = (ev: MessageEvent) => {
      const parsed = parseServerSignal(String(ev.data));
      if (!parsed.ok) {
        handlers.onError(parsed.error);
        return;
      }
      const msg: ServerSignal = parsed.value;
      switch (msg.type) {
        case 'welcome':
          welcomed = true;
          resolve({
            client: {
              send: (to, data) => {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'signal', to, data }));
              },
              close: () => ws.close(),
            },
            peers: msg.peers,
          });
          break;
        case 'peer-joined':
          handlers.onPeerJoined(msg.peer);
          break;
        case 'peer-left':
          handlers.onPeerLeft(msg.peerId);
          break;
        case 'signal':
          handlers.onSignal(msg.from, msg.data);
          break;
        case 'error':
          if (!welcomed) reject(new Error(msg.message));
          else handlers.onError(msg.message);
          break;
      }
    };
  });
}
