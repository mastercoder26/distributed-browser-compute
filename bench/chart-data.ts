/** Build the six dashboard panels (CHART_CONTRACT.md schema) from measured experiment results. */
import { sig } from '../src/core/util/stats.js';
import type { FailuresResult } from './experiments/failures.js';
import type { HeterogeneityResult } from './experiments/heterogeneity.js';
import type { NetworkResult } from './experiments/network.js';
import type { PoolScalingResult } from './experiments/pool-scaling.js';
import type { ScalingResult } from './experiments/scaling.js';

export interface BenchResults {
  readonly scaling: ScalingResult;
  readonly heterogeneity: HeterogeneityResult;
  readonly failures: FailuresResult;
  readonly network: NetworkResult;
  readonly poolScaling: PoolScalingResult;
}

const r4 = (xs: readonly number[]): number[] => xs.map((x) => sig(x, 4));
const POLICY_LABEL: Readonly<Record<string, string>> = { static: 'static RR', 'work-stealing': 'work-stealing', ewma: 'EWMA-weighted' };

function panelA(s: ScalingResult): object {
  const xs = Array.from({ length: s.maxPeers }, (_, i) => i + 1);
  return {
    kind: 'line',
    title: '(a) Speedup vs #peers (1 worker/peer)',
    x_label: 'Browser peers',
    y_label: 'Speedup vs 1 peer',
    series: [
      ...s.series.map((x) => ({ name: x.label, x: x.peers, y: r4(x.speedup) })),
      { name: 'ideal linear', x: xs, y: xs, dashed: true, color: '#6C757D' },
    ],
  };
}

function panelB(h: HeterogeneityResult): object {
  const policies = h.settings[0]!.policies.map((p) => p.policy);
  return {
    kind: 'bar',
    title: '(b) Makespan per scheduler, CPU-throttled peers',
    x_label: 'Scheduling policy',
    y_label: 'Makespan (s)',
    groups: policies.map((p) => POLICY_LABEL[p] ?? p),
    // Only the spec panels: heterogeneous (CDP-throttled) and homogeneous control. The
    // heterogeneous+RTT setting is collected for analysis but not charted (inline execution
    // pollutes ping RTT, confounding the comparison — see README).
    series: h.settings.filter((s) => s.rttMs === 0).map((s) => ({
      name: s.throttle.every((t) => t === 1) ? 'no throttle' : `throttle ${s.throttle.join('/')}x`,
      values: r4(s.policies.map((p) => p.medianMakespanMs / 1000)),
    })),
  };
}

function panelC(f: FailuresResult): object {
  return {
    kind: 'line',
    title: '(c) Completion time vs peers hung mid-run',
    x_label: `Peers frozen at 30% progress (of ${f.peers})`,
    y_label: 'Job completion time (s)',
    series: f.modes.map((m) => ({ name: m.label, x: m.killed, y: r4(m.medianMakespanMs.map((v) => v / 1000)) })),
  };
}

function panelD(n: NetworkResult): object {
  const grid = n.grids['work-stealing']!;
  return {
    kind: 'heatmap',
    title: '(d) Parallel efficiency: chunk size x RTT',
    x_label: `Chunk size (rows of ${n.width} px per task)`,
    y_label: 'Emulated RTT (ms)',
    x_labels: n.chunkRows.map(String),
    y_labels: n.rtts.map((r) => `${r}`),
    matrix: grid.map((row) => r4(row.map((c) => c.efficiency))),
    value_format: '.2f',
  };
}

function panelE(n: NetworkResult): object {
  const rttIdx = n.rtts.indexOf(n.breakdownRttMs);
  const row = n.grids['work-stealing']![rttIdx]!;
  type B = (typeof row)[number]['runs'][number]['breakdown'];
  const meanOf = (f: (b: B) => number): number[] => row.map((c) => c.runs.reduce((a, r) => a + f(r.breakdown), 0) / c.runs.length);
  const parts = [meanOf((b) => b.computeMs), meanOf((b) => b.serializationMs), meanOf((b) => b.networkMs), meanOf((b) => b.idlePerTaskMs)];
  const totals = row.map((_, i) => parts.reduce((a, p) => a + p[i]!, 0));
  // Each category as a share of the summed mean per-task time (ms values are in metrics.json).
  const pick = (f: (b: B) => number): number[] => r4(meanOf(f).map((v, i) => (100 * v) / totals[i]!));
  return {
    kind: 'bar',
    title: `(e) Per-task time breakdown (RTT ${n.breakdownRttMs} ms)`,
    x_label: 'Chunk size (rows per task)',
    y_label: 'Share of mean per-task time (%)',
    groups: n.chunkRows.map(String),
    series: [
      { name: 'compute', values: pick((b) => b.computeMs), color: '#2A9D8F' },
      { name: 'serialization', values: pick((b) => b.serializationMs), color: '#E09F3E' },
      { name: 'network', values: pick((b) => b.networkMs), color: '#33658A' },
      { name: 'scheduling idle', values: pick((b) => b.idlePerTaskMs), color: '#C83E4D' },
    ],
  };
}

function panelF(p: PoolScalingResult): object {
  const names: Readonly<Record<string, string>> = { mandelbrot: 'Mandelbrot', matmul: 'Matmul', montecarlo: 'Monte Carlo' };
  const series = Object.entries(p.medianUnitsPerSec).flatMap(([kernel, byImpl]) => {
    const base = byImpl['js']![0]!;
    return (['wasm', 'js'] as const).map((impl) => ({
      name: `${names[kernel] ?? kernel} ${impl === 'wasm' ? (kernel === 'matmul' ? 'WASM-SIMD' : 'WASM') : 'JS'}`,
      x: p.workers,
      y: r4(byImpl[impl]!.map((v) => v / base)),
      ...(impl === 'js' ? { dashed: true } : {}),
    }));
  });
  return {
    kind: 'line',
    title: '(f) Worker-pool scaling in one browser',
    x_label: 'Web Workers in one page',
    y_label: 'Throughput (x JS @ 1 worker, log)',
    y_scale: 'log',
    series,
  };
}

/** Assemble chart_data.json. */
export function buildChartData(results: BenchResults, generatedAt: string): object {
  return {
    project: 'distributed-browser-compute',
    title: 'Distributed Browser Computing (WebRTC + WASM + Web Workers)',
    generated_at: generatedAt,
    panels: [
      panelA(results.scaling),
      panelB(results.heterogeneity),
      panelC(results.failures),
      panelD(results.network),
      panelE(results.network),
      panelF(results.poolScaling),
    ],
  };
}
