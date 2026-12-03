/**
 * Redundant-execution verification (k=2 on a sampled fraction of tasks) with one Byzantine
 * peer that corrupts every output. Reported in metrics.json and the README (not a panel).
 */
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import { Cluster } from '../cluster.js';
import type { RunSummary } from '../summary.js';
import { summarize } from '../summary.js';
import type { ExperimentContext } from './context.js';

export interface VerificationResult {
  readonly job: JobConfig;
  readonly peers: number;
  readonly corruptPeer: string;
  readonly referenceDigest: string;
  readonly reference: RunSummary;
  readonly runs: readonly (RunSummary & { readonly verifyFraction: number; readonly digestMatchesReference: boolean })[];
}

export async function runVerification(ctx: ExperimentContext): Promise<VerificationResult> {
  const peers = 6;
  const job: JobConfig = { kernel: 'mandelbrot', width: 2048, height: ctx.quick ? 256 : 768, rowsPerTask: 8, maxIter: 1000 };
  const fractions = ctx.quick ? [0, 0.25] : [0, 0.1, 0.25, 0.5, 1];
  const honest = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers, workersPerPeer: 1, executor: 'pool' });
  let reference: RunSummary;
  try {
    reference = summarize(await honest.runJob({ job, engine: { policy: 'work-stealing', impl: 'wasm' }, netem: { oneWayMs: 0, bandwidthBps: 0 } }));
  } finally {
    await honest.close();
  }
  const cluster = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers, workersPerPeer: 1, executor: 'pool', corrupt: [peers - 1] });
  try {
    const runs = [];
    for (const verifyFraction of fractions) {
      const s = summarize(await cluster.runJob({ job, engine: { policy: 'work-stealing', impl: 'wasm', verifyFraction, seed: 42 }, netem: { oneWayMs: 0, bandwidthBps: 0 } }));
      runs.push({ ...s, verifyFraction, digestMatchesReference: s.outputDigest === reference.outputDigest });
      ctx.log(`(verify) fraction=${verifyFraction} makespan=${s.makespanMs.toFixed(0)} mismatches=${s.mismatches} faulty=${s.faultyPeers.join(',')} correct=${s.outputDigest === reference.outputDigest}`);
    }
    return { job, peers, corruptPeer: `peer-${peers - 1}`, referenceDigest: reference.outputDigest, reference, runs };
  } finally {
    await cluster.close();
  }
}
