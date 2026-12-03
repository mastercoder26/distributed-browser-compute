import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { safeResolve, startServer } from '../../src/server/http-server.js';

type Json = Record<string, unknown>;

function client(url: string): Promise<{ ws: WebSocket; next: () => Promise<Json> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox: Json[] = [];
    const waiters: ((m: Json) => void)[] = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as Json;
      const w = waiters.shift();
      if (w) w(m);
      else inbox.push(m);
    });
    ws.on('open', () => resolve({ ws, next: () => new Promise((r) => { const m = inbox.shift(); if (m) r(m); else waiters.push(r); }) }));
    ws.on('error', reject);
  });
}

describe('signaling server', () => {
  it('announces peers, relays SDP between room members only, and rejects malformed input', async () => {
    const server = await startServer(process.cwd());
    const url = `ws://127.0.0.1:${server.port}/signal`;
    try {
      const a = await client(url);
      a.ws.send(JSON.stringify({ type: 'join', room: 'r', peerId: 'coord', role: 'coordinator' }));
      expect(await a.next()).toEqual({ type: 'welcome', peers: [] });
      const b = await client(url);
      b.ws.send(JSON.stringify({ type: 'join', room: 'r', peerId: 'w1', role: 'worker' }));
      expect(await b.next()).toEqual({ type: 'welcome', peers: [{ peerId: 'coord', role: 'coordinator' }] });
      expect(await a.next()).toEqual({ type: 'peer-joined', peer: { peerId: 'w1', role: 'worker' } });

      const offer = { kind: 'description', sdpType: 'offer', sdp: 'v=0' };
      a.ws.send(JSON.stringify({ type: 'signal', to: 'w1', data: offer }));
      expect(await b.next()).toEqual({ type: 'signal', from: 'coord', data: offer });

      b.ws.send(JSON.stringify({ type: 'signal', to: 'coord', data: { kind: 'task', payload: 'x' } }));
      expect((await b.next())['type']).toBe('error');
      b.ws.send('not json');
      expect((await b.next())['type']).toBe('error');
      b.ws.send(JSON.stringify({ type: 'signal', to: 'ghost', data: offer }));
      expect(await b.next()).toMatchObject({ type: 'error', message: 'unknown peer ghost' });

      b.ws.close();
      expect(await a.next()).toEqual({ type: 'peer-left', peerId: 'w1' });
      a.ws.close();
    } finally {
      await server.close();
    }
  });
});

describe('static file resolution', () => {
  it('stays inside the served root', () => {
    expect(safeResolve('/srv/dist', '/peer.js')).toBe('/srv/dist/peer.js');
    expect(safeResolve('/srv/dist', '/')).toBe('/srv/dist/index.html');
    expect(safeResolve('/srv/dist', '/../../etc/passwd')).toBe('/srv/dist/etc/passwd');
    expect(safeResolve('/srv/dist', '/%2e%2e/secret')).toBe('/srv/dist/secret');
  });
});
