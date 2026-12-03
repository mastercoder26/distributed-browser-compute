/** Bundle the browser runtime with esbuild and assemble dist/ (HTML + JS + kernels.wasm). */
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

const page = (title: string, script: string): string =>
  `<!doctype html>\n<html><head><meta charset="utf-8"><title>${title}</title></head>\n<body><script type="module" src="./${script}"></script></body></html>\n`;

async function main(): Promise<void> {
  await mkdir(dist, { recursive: true });
  await build({
    entryPoints: {
      peer: join(root, 'src/browser/entry-peer.ts'),
      coordinator: join(root, 'src/browser/entry-coordinator.ts'),
      'compute-worker': join(root, 'src/browser/compute-worker.ts'),
    },
    outdir: dist,
    bundle: true,
    format: 'esm',
    target: 'chrome120',
    sourcemap: true,
    logLevel: 'warning',
  });
  await copyFile(join(root, 'build/kernels.wasm'), join(dist, 'kernels.wasm'));
  await writeFile(join(dist, 'peer.html'), page('dbc peer', 'peer.js'));
  await writeFile(join(dist, 'coordinator.html'), page('dbc coordinator', 'coordinator.js'));
  await writeFile(join(dist, 'index.html'), page('dbc bench', 'peer.js'));
}

main().catch((e: unknown) => {
  process.stderr.write(`build failed: ${String(e)}\n`);
  process.exitCode = 1;
});
