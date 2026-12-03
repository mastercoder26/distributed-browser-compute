/**
 * Playwright harness: launches real Chromium pages as a coordinator plus N worker peers (one
 * browser context each, so each peer is an isolated renderer), and exposes job control,
 * CPU throttling and fault injection. All peers share this one machine's CPU cores.
 */
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, Page } from 'playwright';
import { chromium } from 'playwright';
import type { RunJobRequest, RunJobResult } from '../src/browser/coordinator.js';
import type { PoolBenchRequest, PoolBenchResult } from '../src/browser/pool-bench.js';
import type { ExecutorKind } from '../src/core/protocol/messages.js';

export const CHROMIUM_ARGS = [
  '--allow-loopback-in-peer-connection',
  '--disable-features=WebRtcHideLocalIpsWithMdns',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
];

/**
 * Granting camera/microphone permission makes Chromium enumerate all local interfaces
 * (including loopback) for ICE instead of only the default-route interface, which matters on
 * machines whose default route is a VPN tunnel that drops hairpinned UDP.
 */
const contextOptions = (): BrowserContextOptions => ({ permissions: ['camera', 'microphone'] });

export function launchBrowser(): Promise<Browser> {
  return chromium.launch({ headless: true, args: CHROMIUM_ARGS });
}

export interface ClusterOptions {
  readonly peers: number;
  readonly workersPerPeer: number;
  readonly executor: ExecutorKind;
  /** CDP CPU throttling rate per peer index (1 = none). */
  readonly throttle?: readonly number[];
  /** Peer indices that corrupt their outputs (Byzantine fault injection). */
  readonly corrupt?: readonly number[];
}

export interface PeerHandle {
  readonly id: string;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly cdp: CDPSession;
}

export type KillMode = 'close' | 'hang';

let roomCounter = 0;

export class Cluster {
  readonly coordinator: Page;
  readonly peers: readonly PeerHandle[];
  readonly #contexts: readonly BrowserContext[];

  private constructor(coordinator: Page, peers: readonly PeerHandle[], contexts: readonly BrowserContext[]) {
    this.coordinator = coordinator;
    this.peers = peers;
    this.#contexts = contexts;
  }

  static async launch(browser: Browser, baseUrl: string, opts: ClusterOptions): Promise<Cluster> {
    const room = `room-${process.pid}-${roomCounter++}`;
    const peers = await Promise.all(
      Array.from({ length: opts.peers }, async (_, i): Promise<PeerHandle> => {
        const id = `peer-${i}`;
        const context = await browser.newContext(contextOptions());
        const page = await context.newPage();
        const cdp = await context.newCDPSession(page);
        const rate = opts.throttle?.[i] ?? 1;
        if (rate !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        const corrupt = opts.corrupt?.includes(i) ? '1' : '0';
        await page.goto(`${baseUrl}/peer.html?room=${room}&id=${id}&workers=${opts.workersPerPeer}&executor=${opts.executor}&corrupt=${corrupt}`);
        await page.evaluate(() => window.dbcPeer!.ready);
        return { id, context, page, cdp };
      }),
    );
    const coordContext = await browser.newContext(contextOptions());
    const coordinator = await coordContext.newPage();
    await coordinator.goto(`${baseUrl}/coordinator.html?room=${room}`);
    await coordinator.evaluate(() => window.dbc!.ready);
    await coordinator.evaluate((n) => window.dbc!.coordinator.waitForPeers(n, 20_000), opts.peers);
    return new Cluster(coordinator, peers, [...peers.map((p) => p.context), coordContext]);
  }

  runJob(req: RunJobRequest): Promise<RunJobResult> {
    return this.coordinator.evaluate((r) => window.dbc!.coordinator.runJob(r), req);
  }

  async progress(): Promise<{ tasksDone: number; tasks: number } | undefined> {
    return this.coordinator.evaluate(() => window.dbc!.coordinator.progress());
  }

  async errors(): Promise<readonly string[]> {
    return this.coordinator.evaluate(() => window.dbc!.coordinator.errors());
  }

  /** `close` closes the tab (transport failure); `hang` freezes its JS via the debugger (silent failure). */
  async killPeer(index: number, mode: KillMode): Promise<void> {
    const peer = this.peers[index];
    if (peer === undefined) throw new RangeError(`no peer ${index}`);
    if (mode === 'close') {
      await peer.page.close();
      return;
    }
    await peer.cdp.send('Debugger.enable');
    await peer.cdp.send('Debugger.pause');
  }

  /** Run a job and, once `fraction` of tasks are done, kill `indices` peers. */
  async runJobWithFailures(req: RunJobRequest, indices: readonly number[], mode: KillMode, fraction: number): Promise<RunJobResult & { killedAtMs: number | undefined }> {
    const started = performance.now();
    const job = this.runJob(req);
    let killedAtMs: number | undefined;
    let settled = false;
    void job.finally(() => { settled = true; });
    if (indices.length > 0) {
      while (!settled) {
        const p = await this.progress();
        if (p !== undefined && p.tasks > 0 && p.tasksDone / p.tasks >= fraction) {
          await Promise.all(indices.map((i) => this.killPeer(i, mode)));
          killedAtMs = performance.now() - started;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return { ...(await job), killedAtMs };
  }

  async close(): Promise<void> {
    await Promise.all(this.#contexts.map((c) => c.close().catch(() => undefined)));
  }
}

/** A bare page for single-browser worker-pool scaling runs. */
export async function runPoolBenches(browser: Browser, baseUrl: string, reqs: readonly PoolBenchRequest[]): Promise<PoolBenchResult[]> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${baseUrl}/index.html`);
    await page.evaluate(() => window.dbcPeer!.ready);
    const out: PoolBenchResult[] = [];
    for (const r of reqs) out.push(await page.evaluate((x) => window.dbcPeer!.poolBench(x), r));
    return out;
  } finally {
    await context.close();
  }
}
