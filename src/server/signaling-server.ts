/**
 * WebSocket signaling server: room-scoped peer discovery and SDP/ICE relay. It never sees
 * task data — compute frames travel over WebRTC DataChannels.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import type { PeerInfo, ServerSignal } from '../core/protocol/signaling.js';
import { parseClientSignal } from '../core/protocol/signaling.js';

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined };

interface Member extends PeerInfo {
  readonly socket: WebSocket;
  readonly room: string;
}

const MAX_MESSAGE_BYTES = 128 * 1024;

export interface SignalingServer {
  /** Snapshot of members per room. */
  rooms(): ReadonlyMap<string, readonly PeerInfo[]>;
  close(): Promise<void>;
}

/** Attach a signaling endpoint at `path` to an existing HTTP server. */
export function attachSignaling(server: Server, path = '/signal', logger: Logger = silentLogger): SignalingServer {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  let members: ReadonlyMap<string, Member> = new Map();
  const key = (room: string, peerId: string): string => `${room}\u0000${peerId}`;
  const send = (socket: WebSocket, msg: ServerSignal): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
  };
  const inRoom = (room: string): Member[] => [...members.values()].filter((m) => m.room === room);

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== path) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket) => {
    let self: Member | undefined;
    ws.on('message', (data) => {
      const parsed = parseClientSignal(data.toString());
      if (!parsed.ok) {
        logger.warn(parsed.error);
        send(ws, { type: 'error', message: parsed.error });
        return;
      }
      const msg = parsed.value;
      if (msg.type === 'join') {
        if (self !== undefined || members.has(key(msg.room, msg.peerId))) {
          send(ws, { type: 'error', message: 'already joined or duplicate peerId' });
          return;
        }
        self = { peerId: msg.peerId, role: msg.role, room: msg.room, socket: ws };
        send(ws, { type: 'welcome', peers: inRoom(msg.room).map(({ peerId, role }) => ({ peerId, role })) });
        for (const m of inRoom(msg.room)) send(m.socket, { type: 'peer-joined', peer: { peerId: msg.peerId, role: msg.role } });
        members = new Map(members).set(key(msg.room, msg.peerId), self);
        logger.info(`join ${msg.room}/${msg.peerId} (${msg.role})`);
        return;
      }
      if (self === undefined) {
        send(ws, { type: 'error', message: 'join first' });
        return;
      }
      const target = members.get(key(self.room, msg.to));
      if (target === undefined) {
        send(ws, { type: 'error', message: `unknown peer ${msg.to}` });
        return;
      }
      send(target.socket, { type: 'signal', from: self.peerId, data: msg.data });
    });
    ws.on('close', () => {
      if (self === undefined) return;
      const left = self;
      const next = new Map(members);
      next.delete(key(left.room, left.peerId));
      members = next;
      for (const m of inRoom(left.room)) send(m.socket, { type: 'peer-left', peerId: left.peerId });
      logger.info(`leave ${left.room}/${left.peerId}`);
    });
  });

  return {
    rooms: () => {
      const out = new Map<string, PeerInfo[]>();
      for (const m of members.values()) out.set(m.room, [...(out.get(m.room) ?? []), { peerId: m.peerId, role: m.role }]);
      return out;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => resolve());
      }),
  };
}
