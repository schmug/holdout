// Cross-check: the sweep judges trees with the in-process vm backend (evaluator.mjs).
// Here we re-run a sample of the very same trees with real `node --test` (default per-file
// process isolation) and compare test/pass/fail counts exactly.
//
//   node --experimental-vm-modules --no-warnings src/validate.mjs --config configs/default.json

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Rng } from './rng.mjs';
import { runJob } from './integrate.mjs';
import { runTests } from './evaluator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) a[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  return a;
}

function nodeTest(dir) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=2'], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const ms = performance.now() - t0;
  const num = (k) => { const m = r.stdout.match(new RegExp(`^# ${k} (\\d+)`, 'm')); return m ? Number(m[1]) : null; };
  return { tests: num('tests'), pass: num('pass'), fail: num('fail'), exit: r.status, ms };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = JSON.parse(fs.readFileSync(path.resolve(ROOT, args.config || 'configs/default.json'), 'utf8'));
  const outDir = path.resolve(ROOT, args.out || 'results');
  const workDir = path.join(ROOT, '.work', 'validate');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });
  const ids = cfg.validate?.jobs ?? [];
  const perJob = Math.max(1, Math.ceil((cfg.validate?.trees ?? 24) / Math.max(1, ids.length)));
  const rng = new Rng('validate');
  const checks = [];
  for (const id of ids) {
    const m = id.match(/^(\w+)-(\w+)-K(\d+)-s(\d+)$/);
    if (!m) throw new Error(`bad validate job id ${id}`);
    const [, size, mix, K, seed] = m;
    const job = {
      id: `validate-${id}`, size, mix, K: Number(K), seed: Number(seed), gen: cfg.sizes[size], mixCfg: cfg.mixes[mix],
      typeWeights: cfg.typeWeights, strategies: cfg.strategies, noise: cfg.noise || { q: 0 }, workDir, collectTrees: true,
    };
    const res = await runJob(job);
    // balanced sample: failing trees are the interesting ones
    const red = rng.shuffle(res.sampleTrees.filter((t) => !t.ok));
    const green = rng.shuffle(res.sampleTrees.filter((t) => t.ok));
    const nRed = Math.min(red.length, Math.ceil(perJob / 2));
    const picked = [...red.slice(0, nRed), ...green.slice(0, perJob - nRed)];
    for (const t of picked) {
      const dir = path.join(workDir, t.tree);
      for (const [p, c] of Object.entries(t.files)) {
        fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
        fs.writeFileSync(path.join(dir, p), c);
      }
      const files = new Map(Object.entries(t.files));
      const v0 = performance.now();
      const vm = await runTests(files);
      const vmMs = performance.now() - v0;
      const nt = nodeTest(dir);
      const agree = nt.tests === vm.tests && nt.fail === vm.fail && (nt.exit === 0) === vm.ok;
      checks.push({ job: id, tree: t.tree, vm: { tests: vm.tests, fail: vm.fail, ok: vm.ok, ms: +vmMs.toFixed(2) }, node: nt, agree });
      process.stderr.write(`\r  validated ${checks.length} trees (${checks.filter((c) => !c.agree).length} disagreements)   `);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  process.stderr.write('\n');
  fs.rmSync(workDir, { recursive: true, force: true });
  try { fs.rmdirSync(path.dirname(workDir)); } catch { /* not empty or already gone */ }
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const summary = {
    trees: checks.length,
    agree: checks.filter((c) => c.agree).length,
    redTrees: checks.filter((c) => !c.vm.ok).length,
    nodeTestMsPerTree: +mean(checks.map((c) => c.node.ms)).toFixed(1),
    vmMsPerTree: +mean(checks.map((c) => c.vm.ms)).toFixed(2),
    disagreements: checks.filter((c) => !c.agree),
    checks,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'validation.json'), JSON.stringify(summary, null, 1));
  process.stderr.write(`validation: ${summary.agree}/${summary.trees} trees agree with real node --test (${summary.redTrees} red); node --test ${summary.nodeTestMsPerTree} ms/tree vs vm ${summary.vmMsPerTree} ms/tree\n`);
  if (summary.agree !== summary.trees) process.exitCode = 1;
}

main();
