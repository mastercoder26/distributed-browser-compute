/** Smoke test: the full bench pipeline in --quick mode produces a contract-shaped chart_data.json. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');

describe('bench --quick', () => {
  it('writes metrics.json and a 6-panel chart_data.json from real runs', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'bench/run-all.ts'), '--quick'], { cwd: root, encoding: 'utf8', timeout: 180_000 });
    expect(run.status, run.stderr).toBe(0);
    const chart = JSON.parse(readFileSync(join(root, 'results/quick/chart_data.json'), 'utf8')) as { panels: { kind: string; title: string }[] };
    expect(chart.panels.map((p) => p.kind)).toEqual(['line', 'bar', 'line', 'heatmap', 'bar', 'line']);
    expect(chart.panels.map((p) => p.title.slice(0, 3))).toEqual(['(a)', '(b)', '(c)', '(d)', '(e)', '(f)']);
    const metrics = JSON.parse(readFileSync(join(root, 'results/quick/metrics.json'), 'utf8')) as { mode: string; experiments: Record<string, unknown> };
    expect(metrics.mode).toBe('quick');
    expect(Object.keys(metrics.experiments).sort()).toEqual(['dataChannel', 'failures', 'heterogeneity', 'network', 'poolScaling', 'scaling', 'verification']);
  }, 200_000);
});
