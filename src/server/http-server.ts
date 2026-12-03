/** Static file server for the bundled browser runtime plus the signaling endpoint. */
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Logger, SignalingServer } from './signaling-server.js';
import { attachSignaling, silentLogger } from './signaling-server.js';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
};

export interface RunningServer {
  readonly url: string;
  readonly port: number;
  readonly signaling: SignalingServer;
  close(): Promise<void>;
}

/** Resolve a request path inside `root`, rejecting traversal. */
export function safeResolve(root: string, urlPath: string): string | undefined {
  const rel = normalize(decodeURIComponent(urlPath)).replace(/^([/\\])+/, '');
  const full = resolve(join(root, rel === '' ? 'index.html' : rel));
  return full === resolve(root) || full.startsWith(resolve(root) + sep) ? full : undefined;
}

/** Start serving `root` on 127.0.0.1 (port 0 = ephemeral). */
export async function startServer(root: string, port = 0, logger: Logger = silentLogger): Promise<RunningServer> {
  const server: Server = createServer((req, res) => {
    const path = safeResolve(root, new URL(req.url ?? '/', 'http://localhost').pathname);
    const type = path === undefined ? undefined : CONTENT_TYPES[extname(path)];
    if (path === undefined || type === undefined) {
      res.writeHead(404).end('not found');
      return;
    }
    readFile(path).then(
      (body) => res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' }).end(body),
      () => res.writeHead(404).end('not found'),
    );
  });
  const signaling = attachSignaling(server, '/signal', logger);
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok());
  });
  const actual = (server.address() as AddressInfo).port;
  return {
    url: `http://localhost:${actual}`,
    port: actual,
    signaling,
    close: async () => {
      await signaling.close();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
