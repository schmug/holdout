// Bundles a TypeScript module of the Worker for Node unit tests (esbuild ships with wrangler).
// `cloudflare:workers` is replaced by a stub so DO classes can be imported for their pure helpers.
import { build } from 'esbuild';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function load(rel) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-unit-')), path.basename(rel).replace(/\.ts$/, '.mjs'));
  await build({
    entryPoints: [path.join(ROOT, rel)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: out,
    // CommonJS dependencies (isomorphic-git, via core/git) require() Node built-ins at runtime
    banner: { js: "import { createRequire as __holdoutCreateRequire } from 'node:module'; const require = __holdoutCreateRequire(import.meta.url);" },
    logLevel: 'silent',
    loader: { '.html': 'text' },
    plugins: [{
      name: 'cf-stub',
      setup(b) {
        b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cf', namespace: 'cf-stub' }));
        b.onLoad({ filter: /.*/, namespace: 'cf-stub' }, () => ({ contents: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', loader: 'js' }));
      },
    }],
  });
  const mod = await import(pathToFileURL(out).href);
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
  return mod;
}
