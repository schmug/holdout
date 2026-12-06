// Orchestrator: expands a config into jobs (size x mix x K x seed), runs them on a pool of
// worker processes, and writes results/ (runs.json, integrations.csv, meta.json).
//
//   node --experimental-vm-modules --no-warnings src/run.mjs --config configs/default.json
//
// Flags: --config <file>  --out <dir>  --workers <n>  --seeds <n>

import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    a[k] = v;
  }
  return a;
}

export function expandJobs(cfg, { seeds, workDir }) {
  const jobs = [];
  for (const [size, gen] of Object.entries(cfg.sizes)) {
    for (const [mix, mixCfg] of Object.entries(cfg.mixes)) {
      for (const K of cfg.K) {
        for (let seed = 0; seed < seeds; seed++) {
          jobs.push({
            id: `${size}-${mix}-K${K}-s${seed}`, size, mix, K, seed, gen, mixCfg,
            typeWeights: cfg.typeWeights, strategies: cfg.strategies, noise: cfg.noise || { q: 0 }, workDir,
          });
        }
      }
    }
  }
  // biggest first for better packing
  const cost = (j) => j.K * (j.gen.modules ?? 15);
  return jobs.sort((x, y) => cost(y) - cost(x));
}

const CSV_COLS = ['size', 'mix', 'K', 'seed', 'strategy', 'pos', 'change', 'type', 'outcome', 'merge', 'mergeTests', 'rederive', 'rederiveTests', 'oracle', 'noisy', 'postcheck', 'noop', 'conflictFiles', 'conflictWhere', 'mergeMs', 'rederiveMs', 'testMs', 'postMs', 'totalMs', 'reason'];

function csvField(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3);
  const s = String(v).replace(/\s+/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function runPool(jobs, { workers, onResult }) {
  const queue = jobs.slice();
  const results = [];
  const failures = [];
  const children = [];
  const t0 = Date.now();
  let done = 0;
  const kill = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } };
  process.once('SIGINT', () => { kill(); process.exit(130); });
  await new Promise((resolve) => {
    let active = 0;
    const startWorker = () => {
      const child = fork(path.join(HERE, 'worker.mjs'), [], { execArgv: ['--experimental-vm-modules', '--no-warnings', '--max-old-space-size=1536'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      children.push(child);
      active++;
      const next = () => {
        const job = queue.shift();
        if (!job) { child.send({ type: 'exit' }); return; }
        child.send({ type: 'job', job });
      };
      child.on('message', (msg) => {
        if (msg.type === 'ready') return next();
        if (msg.type !== 'result') return;
        done++;
        if (msg.ok) { results.push(msg.res); onResult?.(msg.res); } else { failures.push({ id: msg.id, error: msg.error }); process.stderr.write(`\n[job ${msg.id} FAILED]\n${msg.error}\n`); }
        const el = (Date.now() - t0) / 1000;
        const eta = done ? (el / done) * (jobs.length - done) : 0;
        process.stderr.write(`\r  ${done}/${jobs.length} runs  ${el.toFixed(0)}s elapsed  ~${eta.toFixed(0)}s left   `);
        next();
      });
      child.on('exit', () => { active--; if (active === 0) resolve(); });
    };
    for (let i = 0; i < Math.min(workers, jobs.length); i++) startWorker();
  });
  process.stderr.write('\n');
  return { results, failures };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfgPath = path.resolve(ROOT, args.config || 'configs/default.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const outDir = path.resolve(ROOT, args.out || 'results');
  const workDir = path.join(ROOT, '.work');
  const seeds = Number(args.seeds || cfg.seeds);
  const workers = Number(args.workers || Math.max(1, os.availableParallelism?.() ?? os.cpus().length));
  fs.mkdirSync(outDir, { recursive: true });
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  const jobs = expandJobs(cfg, { seeds, workDir });
  process.stderr.write(`config ${cfg.name}: ${jobs.length} runs, ${workers} workers, strategies ${cfg.strategies.join(',')}\n`);
  const started = new Date();
  const t0 = Date.now();
  const { results, failures } = await runPool(jobs, { workers });
  const wallSec = (Date.now() - t0) / 1000;
  fs.rmSync(workDir, { recursive: true, force: true });

  results.sort((a, z) => (a.id < z.id ? -1 : 1));
  const lines = [CSV_COLS.join(',')];
  for (const r of results) {
    for (const row of r.rows) {
      const full = { size: r.size, mix: r.mix, K: r.K, seed: r.seed, ...row };
      lines.push(CSV_COLS.map((c) => csvField(full[c])).join(','));
    }
  }
  fs.writeFileSync(path.join(outDir, 'integrations.csv'), lines.join('\n') + '\n');
  const runs = results.map(({ rows, sampleTrees, ...rest }) => rest);
  fs.writeFileSync(path.join(outDir, 'runs.json'), JSON.stringify(runs, null, 1));
  const gitVersion = spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout.trim();
  const meta = {
    config: cfg, configPath: path.relative(ROOT, cfgPath), seeds, workers, runs: results.length, failedRuns: failures,
    started: started.toISOString(), wallSec, node: process.version, git: gitVersion, platform: `${os.platform()} ${os.release()}`, cpus: os.cpus().length,
  };
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  process.stderr.write(`wrote ${path.relative(ROOT, outDir)}/{integrations.csv,runs.json,meta.json} in ${wallSec.toFixed(1)}s` + (failures.length ? ` (${failures.length} FAILED runs)` : '') + '\n');
  if (failures.length) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) main();
