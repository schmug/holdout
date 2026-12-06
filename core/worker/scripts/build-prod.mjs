#!/usr/bin/env node
// Production build check, no deploy: bundles the Worker with the production config and reports the
// bundle size.
//
//   npm run build:prod   (= node scripts/build-prod.mjs)
//
// Runs `wrangler deploy --dry-run --outdir dist -c wrangler.production.jsonc`: wrangler validates
// the config (Artifacts binding, Queue consumer, Durable Objects + migrations, Worker Loader, AI)
// and writes the bundle to dist/ without contacting Cloudflare. Metrics and cf.json fetching are off.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT, WRANGLER, cleanEnv, OFFLINE_ENV } from './lib/procs.mjs';

const out = path.join(ROOT, 'dist');
fs.rmSync(out, { recursive: true, force: true });
const r = spawnSync(process.execPath, [WRANGLER, 'deploy', '--dry-run', '--outdir', out, '--config', 'wrangler.production.jsonc'], {
  cwd: ROOT,
  env: cleanEnv(OFFLINE_ENV),
  encoding: 'utf8',
  timeout: 300_000,
});
const log = `${r.stdout ?? ''}${r.stderr ?? ''}`;
process.stdout.write(log.replace(/art_v\d+_[A-Za-z0-9_]{8,}\S*/g, '<redacted>'));
if (r.status !== 0) {
  console.error(`\nBUILD FAILED (exit ${r.status})`);
  process.exit(1);
}
// what would be uploaded: the modules, not the source map or wrangler's README
const files = fs.readdirSync(out, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(out, f)).isFile() && !/\.map$|^README\.md$/.test(f));
let raw = 0;
let gz = 0;
const rows = [];
for (const f of files) {
  const buf = fs.readFileSync(path.join(out, f));
  const g = zlib.gzipSync(buf, { level: 9 }).length;
  raw += buf.length;
  gz += g;
  rows.push(`  ${f.padEnd(40)} ${(buf.length / 1024).toFixed(1).padStart(9)} KiB  (gzip ${(g / 1024).toFixed(1)} KiB)`);
}
const upload = /Total Upload: ([^\n]+)/.exec(log)?.[1] ?? '?';
console.log(`\nproduction bundle (dist/, nothing deployed; wrangler: Total Upload ${upload}):\n${rows.join('\n')}\n  ${'total'.padEnd(40)} ${(raw / 1024).toFixed(1).padStart(9)} KiB  (gzip ${(gz / 1024).toFixed(1)} KiB)`);
console.log(`  Workers limits: 3 MiB gzip (Free) / 10 MiB gzip (Paid) per Worker: ${gz < 3 * 1024 * 1024 ? 'fits both' : gz < 10 * 1024 * 1024 ? 'fits Paid' : 'TOO LARGE'}`);
fs.writeFileSync(path.join(out, 'size.json'), JSON.stringify({ files, rawBytes: raw, gzipBytes: gz, wranglerTotalUpload: upload, at: new Date().toISOString() }, null, 2) + '\n');
