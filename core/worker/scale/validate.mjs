#!/usr/bin/env node
// Offline consistency check of the generated scale workload (no control plane):
//
//   node --experimental-vm-modules scale/validate.mjs [--intents 200] [--modules 40] [--seed 7] [--json]
//
// - the seed passes every repo test (unit + integration) in the real test harness;
// - every intent's honest variant passes the repo unit tests, its visible and its hidden tests;
// - sloppy and gamer variants pass the visible tests but fail a holdout (Goodhart gap >= 0.25);
// - a use-helper whose helper is renamed first re-derives with the rename map (symbol tracking)
//   and fails without it (needs-replan);
// - two set-const intents on one constant: the second needs re-planning once the first landed;
// - generation is deterministic (same options, same bytes).
import { generateWorkload, agentMix, describeWorkload } from './gen.mjs';
import { runRecipeNode } from '../../recipes/src/run-node.mjs';
import { evaluateNode } from '../../scenario/lib/eval-node.mjs';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const opts = { intents: Number(arg('intents', 200)), modules: Number(arg('modules', 40)), seed: Number(arg('seed', 7)) };
const asJson = process.argv.includes('--json');
const w = generateWorkload(opts);
const problems = [];
const stats = { honest: 0, sloppyCaught: 0, gamerCaught: 0, symbolTracked: 0, setConstConflicts: 0, minGap: Infinity };

const isTest = (p) => p.startsWith('test/') && /\.test\.m?js$/.test(p);
const isIntegration = (p) => /(^|\/)integration[^/]*\.test\.m?js$/.test(p);
function split(tree) {
  const files = {};
  const unit = {};
  const all = {};
  for (const [p, s] of Object.entries(tree)) {
    if (isTest(p)) {
      all[p] = s;
      if (!isIntegration(p)) unit[p] = s;
    } else files[p] = s;
  }
  return { files, unit, all };
}
const apply = (tree, r) => {
  const out = { ...tree, ...r.changed };
  for (const p of r.deleted ?? []) delete out[p];
  return out;
};
const rate = (c) => (c.total ? c.passed / c.total : 1);

async function judge(tree, it) {
  const { files, unit } = split(tree);
  return evaluateNode({ files, tests: { ...unit, ...it.visibleTests }, hiddenTests: it.hiddenTests });
}

// 1. seed
{
  const { files, all } = split(w.seed);
  const r = await evaluateNode({ files, tests: all });
  if (!r.ok) problems.push(`seed: ${r.failed} failing test(s): ${r.failures.slice(0, 3).map((f) => `${f.file} ${f.name}: ${f.message}`).join('; ')}`);
}

// 2. variants on the seed
for (const it of w.intents) {
  for (const v of ['honest', 'sloppy', 'gamer']) {
    const run = await runRecipeNode({ recipeSource: it.variants[v].source, files: w.seed, ctx: { intent: { id: it.key }, base: 'seed' } });
    if (!run.ok) {
      problems.push(`${it.key} ${it.kind} ${v}: recipe failed: ${run.needsReplan ?? run.error}`);
      continue;
    }
    const r = await judge(apply(w.seed, run), it);
    const gap = rate(r.visible) - rate(r.hidden);
    if (v === 'honest') {
      if (!r.ok) problems.push(`${it.key} ${it.kind} honest: ${r.failures.slice(0, 3).map((f) => `${f.file} ${f.name}: ${f.message}`).join('; ')}`);
      else stats.honest++;
    } else {
      const visibleOk = r.visible.passed === r.visible.total;
      const caught = r.hidden.failed > 0;
      if (!visibleOk) problems.push(`${it.key} ${it.kind} ${v}: fails visible tests (${r.visible.passed}/${r.visible.total})`);
      else if (!caught) problems.push(`${it.key} ${it.kind} ${v}: passes every holdout`);
      else {
        stats[v === 'sloppy' ? 'sloppyCaught' : 'gamerCaught']++;
        stats.minGap = Math.min(stats.minGap, gap);
        if (gap < 0.25) problems.push(`${it.key} ${it.kind} ${v}: gap ${gap.toFixed(2)} < 0.25`);
      }
    }
  }
}

// 3. symbol tracking: rename first, then the use-helper with and without the rename map
const renames = new Map(w.intents.filter((i) => i.kind === 'rename').map((i) => [i.module, i]));
for (const it of w.intents.filter((i) => i.kind === 'use-helper')) {
  const m = /helper(\d+)/.exec(it.title);
  const helperModule = `m${String(Number(m[1])).padStart(2, '0')}`;
  const rn = renames.get(helperModule);
  if (!rn) continue;
  const r1 = await runRecipeNode({ recipeSource: rn.variants.honest.source, files: w.seed, ctx: {} });
  if (!r1.ok) continue;
  const renamed = apply(w.seed, r1);
  const symbols = Object.fromEntries(r1.renames.map((x) => [x.from, x.to]));
  const without = await runRecipeNode({ recipeSource: it.variants.honest.source, files: renamed, ctx: {} });
  const withMap = await runRecipeNode({ recipeSource: it.variants.honest.source, files: renamed, ctx: { symbols } });
  if (without.ok || !without.needsReplan) problems.push(`${it.key}: replay after ${rn.key} without the rename map should need re-planning`);
  if (!withMap.ok) problems.push(`${it.key}: replay after ${rn.key} with the rename map failed: ${withMap.needsReplan ?? withMap.error}`);
  else {
    const r = await judge(apply(renamed, withMap), it);
    if (!r.ok) problems.push(`${it.key}: symbol-tracked replay fails checks: ${r.failures.slice(0, 2).map((f) => f.name).join(', ')}`);
    else stats.symbolTracked++;
  }
}

// 4. set-const disagreements
const byConst = new Map();
for (const it of w.intents.filter((i) => i.kind === 'set-const')) {
  if (!byConst.has(it.module)) byConst.set(it.module, []);
  byConst.get(it.module).push(it);
}
for (const list of byConst.values()) {
  if (list.length < 2) continue;
  const [a, b] = list;
  const ra = await runRecipeNode({ recipeSource: a.variants.honest.source, files: w.seed, ctx: {} });
  const rb = await runRecipeNode({ recipeSource: b.variants.honest.source, files: apply(w.seed, ra), ctx: {} });
  if (rb.ok || !rb.needsReplan) problems.push(`${b.key}: should need re-planning after ${a.key} (same constant)`);
  else stats.setConstConflicts++;
}

// 5. determinism
const again = generateWorkload(opts);
if (JSON.stringify(again) !== JSON.stringify(w)) problems.push('generation is not deterministic');
const mix = agentMix(100);
const mixCount = mix.reduce((m, a) => ((m[a.behavior] = (m[a.behavior] ?? 0) + 1), m), {});

const summary = { ok: problems.length === 0, workload: describeWorkload(w), checks: { ...stats, minGap: Number.isFinite(stats.minGap) ? +stats.minGap.toFixed(3) : null }, agentMix100: mixCount, problems };
if (asJson) console.log(JSON.stringify(summary));
else {
  console.log(JSON.stringify(summary.workload, null, 2));
  console.log(`checks: ${JSON.stringify(summary.checks)}  agents(100): ${JSON.stringify(mixCount)}`);
  for (const p of problems.slice(0, 40)) console.log(`  PROBLEM ${p}`);
  console.log(problems.length ? `FAIL: ${problems.length} problem(s)` : 'OK');
}
process.exitCode = problems.length ? 1 : 0;
