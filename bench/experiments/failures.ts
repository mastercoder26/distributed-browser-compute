/**
 * (c) Completion time vs number of peers silently failing mid-run (JS frozen via the CDP
 * debugger once 30% of tasks are done), for two failure-detection designs, plus a no-lease
 * control that cannot recover.
 */
import type { EngineConfig } from '../../src/core/engine/types.js';
import type { JobConfig } from '../../src/core/kernels/jobs.js';
import type { KillMode } from '../cluster.js';
import { Cluster } from '../cluster.js';
import type { RunSummary } from '../summary.js';
import { medianMakespan, summarize } from '../summary.js';
import type { ExperimentContext } from './context.js';

export interface FailureMode {
  readonly name: string;
  readonly label: string;
  readonly engine: Partial<EngineConfig>;
}

export const FAILURE_MODES: readonly FailureMode[] = [
  { name: 'heartbeat', label: 'heartbeat 1 s timeout + renewed leases', engine: { peerTimeoutMs: 1000, leaseMs: 2000, renewOnHeartbeat: true } },
  { name: 'lease-only', label: 'lease-only (3 s, no heartbeats)', engine: { peerTimeoutMs: Number.POSITIVE_INFINITY, leaseMs: 3000, renewOnHeartbeat: false } },
];

const NO_FT: Partial<EngineConfig> = { peerTimeoutMs: Number.POSITIVE_INFINITY, leaseMs: Number.POSITIVE_INFINITY, renewOnHeartbeat: false };

interface FailureRun extends RunSummary {
  readonly killed: number;
  readonly killedAtMs: number | null;
  readonly completionTimelineMs: readonly number[];
}

export interface FailuresResult {
  readonly job: JobConfig;
  readonly peers: number;
  readonly killFraction: number;
  readonly killMode: KillMode;
  readonly repeats: number;
  readonly modes: readonly {
    readonly name: string;
    readonly label: string;
    readonly killed: readonly number[];
    readonly medianMakespanMs: readonly number[];
    readonly runs: readonly (readonly FailureRun[])[];
  }[];
  readonly noFaultTolerance: { readonly timeoutMs: number; readonly runs: readonly FailureRun[] };
  readonly closeModeCheck: FailureRun | null;
}

async function oneRun(ctx: ExperimentContext, job: JobConfig, peers: number, engine: Partial<EngineConfig>, killed: number, mode: KillMode, timeoutMs: number, seed: number): Promise<FailureRun> {
  const cluster = await Cluster.launch(ctx.browser, ctx.baseUrl, { peers, workersPerPeer: 1, executor: 'pool' });
  try {
    // Kill the highest-numbered peers so the victims are deterministic.
    const victims = Array.from({ length: killed }, (_, i) => peers - 1 - i);
    const r = await cluster.runJobWithFailures(
      { job, engine: { policy: 'work-stealing', impl: 'wasm', seed, ...engine }, netem: { oneWayMs: 0, bandwidthBps: 0 }, timeoutMs },
      victims, mode, 0.3,
    );
    return { ...summarize(r), killed, killedAtMs: r.killedAtMs ?? null, completionTimelineMs: r.completions.map((t) => Math.round(t)) };
  } finally {
    await cluster.close();
  }
}

export async function runFailures(ctx: ExperimentContext): Promise<FailuresResult> {
  const peers = 6;
  const repeats = ctx.quick ? 1 : 3;
  const killedCounts = ctx.quick ? [0, 1] : [0, 1, 2, 3];
  const job: JobConfig = { kernel: 'mandelbrot', width: 2048, height: ctx.quick ? 768 : 4096, rowsPerTask: 8, maxIter: ctx.quick ? 1500 : 2000 };
  const modes = [];
  for (const m of FAILURE_MODES) {
    const runs: FailureRun[][] = [];
    for (const k of killedCounts) {
      const reps: FailureRun[] = [];
      for (let r = 0; r < repeats; r++) reps.push(await oneRun(ctx, job, peers, m.engine, k, 'hang', 60_000, r + 1));
      runs.push(reps);
      ctx.log(`(c) ${m.name} killed=${k} makespan=${medianMakespan(reps).toFixed(0)} ms reexec=${reps.map((x) => x.reexecutions).join(',')}`);
    }
    modes.push({ name: m.name, label: m.label, killed: killedCounts, medianMakespanMs: runs.map(medianMakespan), runs });
  }
  const timeoutMs = ctx.quick ? 5000 : 10_000;
  const noFt = [await oneRun(ctx, job, peers, NO_FT, 1, 'hang', timeoutMs, 1)];
  ctx.log(`(c) no fault tolerance, 1 hung peer: complete=${noFt[0]!.complete} done=${noFt[0]!.tasksDone}/${noFt[0]!.tasks}`);
  const closeCheck = ctx.quick ? null : await oneRun(ctx, job, peers, FAILURE_MODES[0]!.engine, 1, 'close', 60_000, 1);
  if (closeCheck) ctx.log(`(c) close-mode check makespan=${closeCheck.makespanMs.toFixed(0)} ms events=${JSON.stringify(closeCheck.events)}`);
  return { job, peers, killFraction: 0.3, killMode: 'hang', repeats, modes, noFaultTolerance: { timeoutMs, runs: noFt }, closeModeCheck: closeCheck };
}
