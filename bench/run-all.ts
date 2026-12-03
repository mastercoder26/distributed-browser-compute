/**
 * Single bench entry point: runs every experiment in real headless Chromium peers and writes
 * results/metrics.json, results/chart_data.json, then renders results/dashboard.png.
 *
 *   tsx bench/run-all.ts            # full mode (committed results)
 *   tsx bench/run-all.ts --quick    # smoke mode (<= 3 min), writes results/quick/
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server/http-server.js';
import { buildChartData } from './chart-data.js';
import { CHROMIUM_ARGS, launchBrowser } from './cluster.js';
import { createLogger } from './experiments/context.js';
import type { ExperimentContext } from './experiments/context.js';
import { runDataChannel } from './experiments/datachannel.js';
import { FAILURE_MODES, runFailures } from './experiments/failures.js';
import { runHeterogeneity } from './experiments/heterogeneity.js';
import { runNetwork } from './experiments/network.js';
import { runPoolScaling } from './experiments/pool-scaling.js';
import { runScaling } from './experiments/scaling.js';
import { runVerification } from './experiments/verification.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env['DBC_PYTHON'] ?? '/tmp/projects1-venv/bin/python';

function pkgVersion(name: string): string {
  try {
    return (JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

async function main(): Promise<void> {
  const quick = process.argv.includes('--quick');
  const outDir = join(root, 'results', ...(quick ? ['quick'] : []));
  await mkdir(outDir, { recursive: true });
  const t0 = performance.now();
  const log = createLogger(t0);
  const server = await startServer(join(root, 'dist'));
  const browser = await launchBrowser();
  const startedAt = new Date().toISOString();
  try {
    const ctx: ExperimentContext = { browser, baseUrl: server.url, quick, log };
    log(`mode=${quick ? 'quick' : 'full'} chromium=${browser.version()} server=${server.url}`);
    const dataChannel = await runDataChannel(ctx);
    const poolScaling = await runPoolScaling(ctx);
    const scaling = await runScaling(ctx);
    const heterogeneity = await runHeterogeneity(ctx);
    const network = await runNetwork(ctx);
    const failures = await runFailures(ctx);
    const verification = await runVerification(ctx);
    const wallSeconds = (performance.now() - t0) / 1000;

    const metrics = {
      project: 'distributed-browser-compute',
      mode: quick ? 'quick' : 'full',
      started_at: startedAt,
      wall_seconds: Number(wallSeconds.toFixed(1)),
      seeds: { engine: 'run index (1..repeats); verification 42', matmulInputs: [3, 11], montecarlo: 9, note: 'Mandelbrot is deterministic' },
      environment: {
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        cpu: os.cpus()[0]?.model ?? 'unknown',
        logicalCores: os.cpus().length,
        totalMemGiB: Number((os.totalmem() / 2 ** 30).toFixed(1)),
        node: process.version,
        chromium: browser.version(),
        chromiumArgs: CHROMIUM_ARGS,
        packages: Object.fromEntries(['playwright', 'typescript', 'esbuild', 'assemblyscript', 'vitest', 'ws'].map((p) => [p, pkgVersion(p)])),
        sharedMachineCaveat: 'All peers and the coordinator are Chromium pages on this single machine; they share its CPU cores and loopback network, and other workloads were running concurrently.',
      },
      failure_modes: FAILURE_MODES.map((m) => ({ ...m, engine: JSON.parse(JSON.stringify(m.engine, (_k, v: unknown) => (v === Number.POSITIVE_INFINITY ? 'Infinity' : v))) as unknown })),
      experiments: { dataChannel, poolScaling, scaling, heterogeneity, network, failures, verification },
    };
    await writeFile(join(outDir, 'metrics.json'), JSON.stringify(metrics, null, 1));
    const chart = buildChartData({ scaling, heterogeneity, failures, network, poolScaling }, new Date().toISOString());
    await writeFile(join(outDir, 'chart_data.json'), JSON.stringify(chart, null, 1));
    log(`wrote ${outDir}/metrics.json and chart_data.json (wall ${wallSeconds.toFixed(0)} s)`);
  } finally {
    await browser.close();
    await server.close();
  }
  const render = spawnSync(PYTHON, [join(root, 'scripts/render_dashboard.py'), '--input', join(outDir, 'chart_data.json'), '--output', join(outDir, 'dashboard.png')], { stdio: 'inherit' });
  if (render.status !== 0) log(`dashboard render failed (status ${String(render.status)}); run: ${PYTHON} scripts/render_dashboard.py`);
}

main().catch((e: unknown) => {
  process.stderr.write(`bench failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  process.exitCode = 1;
});
