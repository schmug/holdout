// One experiment run: generate a base codebase, author K changes in parallel against the
// same base commit (each = recipe + the commit it produced), then integrate them onto
// trunk one at a time, in one random order, under each strategy.
//
// Strategies
//   A     textual: git 3-way merge (merge-tree, cherry-pick semantics) + tests
//   B     holdout:    try A; on textual conflict OR red tests, re-run the recipe on trunk + tests
//   Bsym  as B, but recipe targets are resolved through renames that landed on trunk
//         (holdout records renames as recipes, so it can follow symbol identity)
//   C     re-derive always (never merge), name-addressed
//   Csym  re-derive always, symbol-tracked
//
// Oracle (independent of the visible tests): whenever a change lands via textual merge,
// we also re-derive it on the same pre-merge trunk (symbol-tracked) and compare the
// behavioural fingerprint (every export x a fixed probe set). A mismatch means the merge
// landed something different from what the change's recipe means on that trunk, and the
// partial-coverage test suite did not notice: a silent semantic conflict.

import path from 'node:path';
import { Rng } from './rng.mjs';
import { generateCodebase } from './generator.mjs';
import { runTests, fingerprint } from './evaluator.mjs';
import { applyRecipe, resolvedParams, targetPools, sampleParams, RECIPE_TYPES } from './recipes.mjs';
import { perturbRecipe, applyPost } from './noise.mjs';
import { postcheck } from './postcheck.mjs';
import { GitStore } from './gitstore.mjs';

export const STRATEGIES = {
  A: { merge: true, rederive: false, sym: false },
  B: { merge: true, rederive: true, sym: false },
  Bsym: { merge: true, rederive: true, sym: true },
  C: { merge: false, rederive: true, sym: false },
  Csym: { merge: false, rederive: true, sym: true },
  // LLM-like replay: each re-derivation is, with probability noise.q, a plausible-but-wrong
  // variant of the recipe (see noise.mjs). Measures how often tests catch a bad replay.
  Bnoisy: { merge: true, rederive: true, sym: true, noisy: true },
  // ...and the same replays gated by the recipe's postconditions (postcheck.mjs), applied to
  // every landing (merge or replay). Same perturbation draws as Bnoisy (paired).
  BnoisyPost: { merge: true, rederive: true, sym: true, noisy: true, post: true },
};

const now = () => performance.now();

async function sampleWorkload(K, mixCfg, typeWeights, baseFiles, rng) {
  const pools = targetPools(baseFiles, mixCfg);
  const types = RECIPE_TYPES.filter((t) => (typeWeights[t] ?? 0) > 0);
  const weights = types.map((t) => typeWeights[t]);
  const reserved = new Set();
  const recipes = [];
  const authoring = { attempts: 0, noTarget: 0, notApplicable: 0, empty: 0, red: 0, redExamples: [] };
  while (recipes.length < K) {
    if (++authoring.attempts > K * 40) throw new Error('could not sample a valid workload');
    const type = rng.weighted(types, weights);
    const params = sampleParams(type, pools, rng, mixCfg, reserved);
    if (!params) { authoring.noTarget++; continue; }
    const recipe = { id: `c${String(recipes.length).padStart(2, '0')}-${type}`, type, params };
    const r = await applyRecipe(recipe, baseFiles);
    if (r.status !== 'ok') { authoring.notApplicable++; continue; }
    const changed = [...r.files].filter(([p, c]) => baseFiles.get(p) !== c).map(([p]) => p);
    if (!changed.length) { authoring.empty++; continue; }
    const t = await runTests(r.files);
    if (!t.ok) {
      // would be a recipe bug: every authored change must be green on its own base
      authoring.red++;
      if (authoring.redExamples.length < 3) authoring.redExamples.push({ type, params, failure: t.failures[0] });
      continue;
    }
    recipe.files = r.files;
    recipe.changedFiles = changed;
    recipes.push(recipe);
  }
  return { recipes, authoring };
}

export async function runJob(job) {
  const t0 = now();
  const codeRng = new Rng(`code|${job.size}|${job.seed}`);
  const base = await generateCodebase(job.gen, codeRng);
  const workRng = new Rng(`work|${job.size}|${job.mix}|${job.K}|${job.seed}`);
  const { recipes, authoring } = await sampleWorkload(job.K, job.mixCfg, job.typeWeights, base.files, workRng.fork('recipes'));
  const order = workRng.fork('order').shuffle([...recipes.keys()]);

  const git = new GitStore(path.join(job.workDir, job.id));
  try {
    const baseTree = git.writeTree(base.files);
    const baseCommit = git.writeCommit(baseTree.oid, [], 'base');
    for (const r of recipes) {
      const t = git.writeTree(r.files);
      r.tree = t.oid;
      r.commit = git.writeCommit(t.oid, [baseCommit], r.id);
    }

    // ---- caches shared by all strategies of this run (results are content-addressed, so
    // sharing is exact); each entry stores the cost measured when it was first computed
    // and that cost is charged to every strategy that uses it.
    const mergeCache = new Map();
    const testCache = new Map();
    const fpCache = new Map();
    const deriveCache = new Map();
    const actual = { merge: 0, test: 0, derive: 0, fingerprint: 0, post: 0 };

    const merged = (trunk, r) => {
      const key = `${trunk.tree}|${r.tree}`;
      let m = mergeCache.get(key);
      if (!m) {
        const s = now();
        const res = git.mergeTree(baseCommit, trunk.commit, r.commit);
        m = { clean: res.clean, conflicts: res.conflicts, tree: res.tree };
        if (res.clean) Object.assign(m, git.readTree(res.tree));
        m.ms = now() - s;
        actual.merge += m.ms;
        mergeCache.set(key, m);
      }
      return m;
    };
    const tested = async (tree, files) => {
      let t = testCache.get(tree);
      if (!t) {
        const s = now();
        const res = await runTests(files);
        t = { ok: res.ok, tests: res.tests, fail: res.fail, failures: res.failures.slice(0, 3), ms: now() - s };
        actual.test += t.ms;
        testCache.set(tree, t);
      }
      return t;
    };
    const fingerprinted = async (srcOid, files) => {
      let f = fpCache.get(srcOid);
      if (!f) {
        const s = now();
        f = (await fingerprint(files)).hash;
        actual.fingerprint += now() - s;
        fpCache.set(srcOid, f);
      }
      return f;
    };
    const derived = async (recipe, trunk, resolve) => {
      const key = `${recipe.id}|${recipe.variant ?? ''}|${trunk.tree}|${JSON.stringify(resolvedParams(recipe, resolve))}`;
      let d = deriveCache.get(key);
      if (!d) {
        const s = now();
        const res = await applyRecipe(recipe, trunk.files, { resolve });
        d = { status: res.status, reason: res.reason || res.satisfied || '' };
        if (res.status === 'ok') {
          let outFiles = res.files;
          if (recipe.post) {
            const pp = applyPost(recipe.post, trunk.files, outFiles);
            outFiles = pp.files;
            d.postDetail = pp.detail;
          }
          const t = git.writeTree(outFiles);
          d.files = outFiles;
          d.tree = t.oid;
          d.sub = t.sub;
          if (t.oid === trunk.tree) d.noop = true;
        }
        d.ms = now() - s;
        actual.derive += d.ms;
        deriveCache.set(key, d);
      }
      return d;
    };
    const postCache = new Map();
    const postchecked = async (r, trunk, cand, resolve) => {
      const key = `${r.id}|${trunk.tree}|${cand.tree}`;
      let pc = postCache.get(key);
      if (!pc) {
        const s = now();
        const res = await postcheck(r, trunk.files, cand.files, resolve);
        pc = { ok: res.ok, reason: res.reason, ms: now() - s };
        actual.post = (actual.post || 0) + pc.ms;
        postCache.set(key, pc);
      }
      return pc;
    };
    // Per-change perturbation, fixed per (run, change) so Bnoisy and BnoisyPost are paired.
    const perturbations = new Map();
    const perturbationFor = (r) => {
      if (!perturbations.has(r.id)) {
        const prng = new Rng(`noise|${job.id}|${r.id}`);
        let v = null;
        if (prng.chance(job.noise?.q ?? 0)) v = perturbRecipe(r, prng, job.noise);
        perturbations.set(r.id, v);
      }
      return perturbations.get(r.id);
    };

    const strategyNames = job.strategies;
    const rows = [];
    const perStrategy = {};
    for (const name of strategyNames) {
      const S = STRATEGIES[name];
      let trunk = { commit: baseCommit, tree: baseTree.oid, files: base.files, sub: baseTree.sub };
      const renames = new Map();
      const resolveSym = (n) => { let x = n; for (let i = 0; i < 64 && renames.has(x); i++) x = renames.get(x); return x; };
      const resolveName = (n) => n;
      let landedCount = 0;
      for (let pos = 0; pos < order.length; pos++) {
        const r = recipes[order[pos]];
        const row = {
          strategy: name, pos, change: r.id, type: r.type, outcome: '', merge: 'na', mergeTests: 'na',
          rederive: 'na', rederiveTests: 'na', oracle: 'na', noisy: 'na', postcheck: 'na', reason: '',
          mergeMs: 0, rederiveMs: 0, testMs: 0, postMs: 0, conflictFiles: 0, conflictWhere: '',
        };
        let landed = null;
        let postRejected = false;
        let rejectedCand = null;
        // 1) textual merge
        if (S.merge) {
          const m = merged(trunk, r);
          row.mergeMs = m.ms;
          if (!m.clean) {
            row.merge = 'conflict';
            row.conflictFiles = m.conflicts.length;
            const inSrc = m.conflicts.some((c) => c.startsWith('src/'));
            const inTest = m.conflicts.some((c) => c.startsWith('test/'));
            row.conflictWhere = inSrc && inTest ? 'src+test' : inSrc ? 'src' : inTest ? 'test' : 'other';
          } else {
            row.merge = 'clean';
            const t = await tested(m.tree, m.files);
            row.testMs += t.ms;
            row.mergeTests = t.ok ? 'pass' : 'fail';
            if (t.ok) landed = { via: 'merge', tree: m.tree, files: m.files, sub: m.sub };
            else row.reason = `merge red: ${t.failures[0]?.error ?? ''}`;
          }
          if (landed && S.post) {
            const pc = await postchecked(r, trunk, landed, resolveSym);
            row.postMs += pc.ms;
            row.postcheck = pc.ok ? 'pass' : 'fail';
            if (!pc.ok) { landed = null; row.reason = `merge postcheck: ${pc.reason}`; }
          }
        }
        // 2) re-derive (replay the recipe on current trunk)
        if (!landed && S.rederive) {
          let recipe = r;
          if (S.noisy) {
            const pert = perturbationFor(r);
            if (pert) { recipe = pert; row.noisy = pert.variant; } else row.noisy = 'clean';
          }
          const d = await derived(recipe, trunk, S.sym ? resolveSym : resolveName);
          row.rederiveMs = d.ms;
          row.rederive = d.status;
          if (d.postDetail && d.postDetail !== 'none') row.noisy = `${row.noisy}:${d.postDetail}`;
          if (d.reason) row.reason = d.reason;
          if (d.status === 'ok') {
            const t = await tested(d.tree, d.files);
            row.testMs += t.ms;
            row.rederiveTests = t.ok ? 'pass' : 'fail';
            if (t.ok) landed = { via: 'rederive', tree: d.tree, files: d.files, sub: d.sub, recipe };
            else row.reason = `rederive red: ${t.failures[0]?.error ?? ''}`;
          }
          if (landed && S.post) {
            const pc = await postchecked(r, trunk, landed, resolveSym);
            row.postMs += pc.ms;
            row.postcheck = pc.ok ? 'pass' : 'fail';
            if (!pc.ok) { rejectedCand = landed; landed = null; postRejected = true; row.reason = `postcheck: ${pc.reason}`; }
          }
        }
        // 3) observational postcheck (does not affect the strategy) on merge landings and
        //    on noisy replays, to measure what a postcondition gate would have caught
        if (landed && !S.post && (landed.via === 'merge' || S.noisy)) {
          const pc = await postchecked(r, trunk, landed, resolveSym);
          row.postcheck = pc.ok ? 'pass' : 'fail';
        }
        // 4) oracle: does what landed match the clean recipe's meaning on this trunk?
        //    (also judged for candidates the postcondition gate rejected: true catch vs false reject)
        const judged = landed || rejectedCand;
        const needOracle = judged && (judged.via === 'merge' || judged.recipe !== r);
        if (needOracle) {
          const ideal = await derived(r, trunk, resolveSym);
          if (ideal.status !== 'ok') row.oracle = 'unverifiable';
          else {
            const fa = await fingerprinted(judged.sub.get('src'), judged.files);
            const fb = await fingerprinted(ideal.sub.get('src'), ideal.files);
            row.oracle = fa === fb ? 'ok' : 'silent';
          }
        } else if (judged) row.oracle = 'exact';
        if (landed) row.outcome = landed.via === 'merge' ? 'landed-merge' : 'landed-rederive';
        else if (!S.rederive) row.outcome = row.merge === 'conflict' ? 'textual-conflict' : 'semantic-conflict';
        else if (postRejected) row.outcome = 'postcheck-rejected';
        else if (row.rederive === 'needs-replan') row.outcome = 'needs-replan';
        else row.outcome = 'still-failing';
        row.totalMs = row.mergeMs + row.rederiveMs + row.testMs + row.postMs;
        row.noop = landed ? landed.tree === trunk.tree : '';
        if (landed) {
          landedCount++;
          const commit = git.writeCommit(landed.tree, [trunk.commit], r.id);
          trunk = { commit, tree: landed.tree, files: landed.files, sub: landed.sub };
          if (r.type === 'rename_function') renames.set(r.params.target, (landed.recipe ?? r).params.newName);
        }
        rows.push(row);
      }
      const finalTests = await tested(trunk.tree, trunk.files);
      perStrategy[name] = { landed: landedCount, finalGreen: finalTests.ok, finalTree: trunk.tree };
    }

    return {
      id: job.id, size: job.size, mix: job.mix, K: job.K, seed: job.seed,
      base: base.stats, authoring,
      recipes: recipes.map((r) => ({ id: r.id, type: r.type, params: r.params, changedFiles: r.changedFiles })),
      order: order.map((i) => recipes[i].id),
      perStrategy, rows,
      cost: { actualMs: actual, wallMs: now() - t0, cacheSizes: { merge: mergeCache.size, test: testCache.size, fp: fpCache.size, derive: deriveCache.size } },
      sampleTrees: job.collectTrees ? collectTrees(testCache, mergeCache, deriveCache) : undefined,
    };
  } finally {
    git.destroy();
  }
}

/** For validate.mjs: a few evaluated trees (files + vm verdict) to re-run with real node --test. */
function collectTrees(testCache, mergeCache, deriveCache) {
  const filesByTree = new Map();
  for (const m of mergeCache.values()) if (m.clean && m.files) filesByTree.set(m.tree, m.files);
  for (const d of deriveCache.values()) if (d.status === 'ok') filesByTree.set(d.tree, d.files);
  const out = [];
  for (const [tree, t] of testCache) {
    const files = filesByTree.get(tree);
    if (files) out.push({ tree, ok: t.ok, tests: t.tests, fail: t.fail, files: Object.fromEntries(files) });
  }
  return out;
}
