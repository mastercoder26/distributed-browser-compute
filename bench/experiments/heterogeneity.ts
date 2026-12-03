/**
 * (b) Makespan per scheduling policy on heterogeneous peers. Peers execute kernels on their
 * main thread (inline executor) because CDP CPU throttling only applies to page main threads.
 */
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import type { PolicyName } from '../../src/core/scheduler/types.js';
import { POLICY_NAMES } from '../../src/core/scheduler/types.js';
import { Cluster } from '../cluster.js';
import type { RunSummary } from '../summary.js';
import { medianMakespan, summarize } from '../summary.js';
import type { ExperimentContext } from './context.js';

export interface HeterogeneityResult {
  readonly job: JobConfig;
  readonly repeats: number;
  readonly settings: readonly {
    readonly name: string;
    readonly throttle: readonly number[];
    readonly rttMs: number;
    readonly policies: readonly { readonly policy: PolicyName; readonly medianMakespanMs: number; readonly runs: readonly RunSummary[] }[];
  }[];
}

export async function runHeterogeneity(ctx: ExperimentContext): Promise<HeterogeneityResult> {
  const repeats = ctx.quick ? 1 : 3;
  const job: JobConfig = { kernel: 'mandelbrot', width: 2048, height: ctx.quick ? 512 : 3072, rowsPerTask: 8, maxIter: 1000 };
  const settings = [
    { name: 'heterogeneous', throttle: [1, 1, 1, 2, 3, 4], rttMs: 0 },
    { name: 'heterogeneous+rtt', throttle: [1, 1, 1, 2, 3, 4], rttMs: 40 },
    { name: 'homogeneous', throttle: [1, 1, 1, 1, 1, 1], rttMs: 0 },
  ];
  const out: HeterogeneityResult['settings'][number][] = [];
  for (const s of settings) {
    const cluster = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers: s.throttle.length, workersPerPeer: 1, executor: 'inline', throttle: s.throttle });
    try {
      // Generous failure-detection settings: inline execution delays heartbeats by one task.
      const engineBase = { impl: 'wasm', peerTimeoutMs: 5000, leaseMs: 10_000 } as const;
      await cluster.runJob({ job, engine: { ...engineBase, policy: 'work-stealing' }, netem: { oneWayMs: 0, bandwidthBps: 0 } });
      const policies = [];
      for (const policy of POLICY_NAMES) {
        const runs: RunSummary[] = [];
        for (let r = 0; r < repeats; r++) {
          runs.push(summarize(await cluster.runJob({
            job, engine: { ...engineBase, policy, seed: r + 1 }, netem: { oneWayMs: s.rttMs / 2, bandwidthBps: 0 },
          })));
        }
        ctx.log(`(b) ${s.name} ${policy} makespan=${medianMakespan(runs).toFixed(0)} ms`);
        policies.push({ policy, medianMakespanMs: medianMakespan(runs), runs });
      }
      out.push({ name: s.name, throttle: s.throttle, rttMs: s.rttMs, policies });
    } finally {
      await cluster.close();
    }
  }
  return { job, repeats, settings: out };
}
