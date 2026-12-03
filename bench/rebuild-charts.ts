/** Rebuild chart_data.json and dashboard.png from an existing metrics.json without re-running the bench. */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChartData } from './chart-data.js';
import type { BenchResults } from './chart-data.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const metricsPath = process.argv[2] ?? join(root, 'results/metrics.json');
const metrics = JSON.parse(readFileSync(metricsPath, 'utf8')) as { experiments: BenchResults & { verification: unknown } };
const outDir = dirname(metricsPath);
const chart = buildChartData(metrics.experiments, new Date().toISOString());
writeFileSync(join(outDir, 'chart_data.json'), JSON.stringify(chart, null, 1));
const render = spawnSync(process.env['DBC_PYTHON'] ?? '/tmp/projects1-venv/bin/python', [join(root, 'scripts/render_dashboard.py'), '--input', join(outDir, 'chart_data.json'), '--output', join(outDir, 'dashboard.png')], { stdio: 'inherit' });
process.exitCode = render.status ?? 1;
