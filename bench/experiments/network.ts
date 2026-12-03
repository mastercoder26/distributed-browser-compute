/**
 * (d) Parallel efficiency over chunk size x emulated RTT, and (e) per-task time breakdown by
 * chunk size at a fixed RTT. Efficiency = T1 / (N * T_N) with T1 the single-peer, zero-latency
 * makespan at the baseline chunk size.
 */
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import type { PolicyName } from '../../src/core/scheduler/types.js';
import { Cluster } from '../cluster.js';
import type { RunSummary } from '../summary.js';
import { medianMakespan, summarize } from '../summary.js';
import type { ExperimentContext } from './context.js';

export interface GridCell {
  readonly rowsPerTask: number;
  readonly rttMs: number;
  readonly medianMakespanMs: number;
  readonly efficiency: number;
  readonly runs: readonly RunSummary[];
}

export interface NetworkResult {
  readonly peers: number;
  readonly repeats: number;
  readonly width: number;
  readonly height: number;
  readonly maxIter: number;
  readonly baselineRowsPerTask: number;
  readonly t1Ms: number;
  readonly t1Runs: readonly RunSummary[];
  readonly chunkRows: readonly number[];
  readonly rtts: readonly number[];
  readonly breakdownRttMs: number;
  /** Efficiency grid per policy: grids[policy][rttIndex][chunkIndex]. */
  readonly grids: Readonly<Record<string, readonly (readonly GridCell[])[]>>;
}

export async function runNetwork(ctx: ExperimentContext): Promise<NetworkResult> {
  const peers = 4;
  const repeats = ctx.quick ? 1 : 2;
  const width = 2048;
  const height = ctx.quick ? 256 : 1024;
  const maxIter = 1000;
  const chunkRows = ctx.quick ? [2, 16, 64] : [1, 4, 16, 64, 256];
  const rtts = ctx.quick ? [0, 40] : [0, 10, 20, 50, 100];
  const policies: readonly PolicyName[] = ctx.quick ? ['work-stealing'] : ['work-stealing', 'ewma'];
  const baselineRows = 16;
  const job = (rowsPerTask: number): JobConfig => ({ kernel: 'mandelbrot', width, height, rowsPerTask, maxIter });

  const cluster = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers, workersPerPeer: 1, executor: 'pool' });
  try {
    const ids = cluster.peers.map((p) => p.id);
    const run = async (rowsPerTask: number, rttMs: number, policy: PolicyName, n: number, seed: number): Promise<RunSummary> =>
      summarize(await cluster.runJob({
        job: job(rowsPerTask), engine: { policy, impl: 'wasm', seed }, peers: ids.slice(0, n),
        netem: { oneWayMs: rttMs / 2, bandwidthBps: 0 }, timeoutMs: 120_000,
      }));
    await run(baselineRows, 0, 'work-stealing', peers, 0);
    const t1Runs: RunSummary[] = [];
    for (let r = 0; r < Math.max(2, repeats); r++) t1Runs.push(await run(baselineRows, 0, 'work-stealing', 1, r + 1));
    const t1Ms = medianMakespan(t1Runs);
    ctx.log(`(d) T1 (1 peer, RTT 0, ${baselineRows} rows/task) = ${t1Ms.toFixed(0)} ms`);

    const grids: Record<string, GridCell[][]> = {};
    for (const policy of policies) {
      const grid: GridCell[][] = [];
      for (const rttMs of rtts) {
        const row: GridCell[] = [];
        for (const rows of chunkRows) {
          const runs: RunSummary[] = [];
          for (let r = 0; r < repeats; r++) runs.push(await run(rows, rttMs, policy, peers, r + 1));
          const med = medianMakespan(runs);
          row.push({ rowsPerTask: rows, rttMs, medianMakespanMs: med, efficiency: t1Ms / (peers * med), runs });
          ctx.log(`(d) ${policy} rtt=${rttMs} rows=${rows} makespan=${med.toFixed(0)} eff=${(t1Ms / (peers * med)).toFixed(3)}`);
        }
        grid.push(row);
      }
      grids[policy] = grid;
    }
    const breakdownRttMs = ctx.quick ? 40 : 20;
    return { peers, repeats, width, height, maxIter, baselineRowsPerTask: baselineRows, t1Ms, t1Runs, chunkRows, rtts, breakdownRttMs, grids };
  } finally {
    await cluster.close();
  }
}
