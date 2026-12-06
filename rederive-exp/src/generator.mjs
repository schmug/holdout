// Synthetic-but-realistic ESM codebase generator.
//
// Shape: N modules under src/, imported as a DAG with preferential attachment (a few
// "core" modules end up imported by many others, like real utility modules). Each module
// exports numeric constants, one string label constant, numeric functions (1-3 `const`
// steps + a return, calling functions from the same or imported modules), "describe"
// functions that format a numeric result into a message (template literal), and
// occasional "report" functions that concatenate two describes.
//
// Tests: one node:test file per module. Each exported function is covered with
// probability `coverage` (2 pinned input/output pairs); constants are pinned with
// probability coverage/2. Expected values are computed by actually running the code.
// The deliberately partial coverage is what lets us measure semantic conflicts that slip
// past tests (the oracle in integrate.mjs probes 100% of exports).

import { DOMAINS, NUM_VERBS, STR_VERBS, REPORT_VERBS, NOUNS, CONST_PREFIXES, UNITS, MESSAGE_WORDS } from './names.mjs';
import { evalCalls, runTests } from './evaluator.mjs';

export const DEFAULT_GEN = {
  modules: 15,
  fnsPerModule: [3, 5],
  numConstsPerModule: [1, 2],
  maxImportModules: 3,
  describeProb: 0.25,
  reportProb: 0.3,
  coverage: 0.7,
  maxCost: 40,
};

function uniqueName(rng, used, makeCandidate) {
  for (let i = 0; i < 400; i++) {
    const n = makeCandidate(i);
    if (!used.has(n)) { used.add(n); return n; }
  }
  throw new Error('name space exhausted');
}

export async function generateCodebase(genCfg, rng) {
  const cfg = { ...DEFAULT_GEN, ...genCfg };
  const used = new Set();
  const domainNames = rng.sample(DOMAINS, Math.min(cfg.modules, DOMAINS.length));
  while (domainNames.length < cfg.modules) domainNames.push(`mod${domainNames.length}`);

  const mods = [];
  const sym = new Map(); // name -> { mod, kind: 'num'|'str'|'report'|'numConst'|'strConst', cost }
  const importCount = new Array(cfg.modules).fill(0);

  for (let i = 0; i < cfg.modules; i++) {
    const name = domainNames[i];
    const upper = name.toUpperCase();
    const mod = { idx: i, name, consts: [], fns: [], imports: new Map() };
    mods.push(mod);

    // --- constants
    const nConst = rng.int(cfg.numConstsPerModule[0], cfg.numConstsPerModule[1]);
    for (let c = 0; c < nConst; c++) {
      const cname = uniqueName(rng, used, (k) => `${rng.pick(CONST_PREFIXES)}_${k < 50 ? upper : upper + k}`);
      mod.consts.push({ name: cname, kind: 'num', value: rng.int(2, 19) });
      sym.set(cname, { mod: i, kind: 'numConst' });
    }
    const label = uniqueName(rng, used, (k) => (k === 0 ? `LABEL_${upper}` : `LABEL_${upper}${k}`));
    mod.consts.push({ name: label, kind: 'str', value: rng.pick(UNITS) });
    sym.set(label, { mod: i, kind: 'strConst' });

    // --- which earlier modules this one may import from (preferential attachment)
    const sources = [];
    if (i > 0) {
      const nImp = rng.int(1, Math.min(cfg.maxImportModules, i));
      const pool = [...Array(i).keys()];
      for (let k = 0; k < nImp && pool.length; k++) {
        const j = rng.weighted(pool, pool.map((p) => 1 + 2 * importCount[p]));
        sources.push(j);
        pool.splice(pool.indexOf(j), 1);
      }
    }

    const visible = (pred) => {
      const out = [];
      for (const [n, s] of sym) {
        if (!pred(s)) continue;
        if (s.mod === i || (sources.includes(s.mod) && s.exported !== false)) out.push(n);
      }
      return out;
    };
    const use = (n) => {
      const s = sym.get(n);
      if (s.mod !== i) {
        if (!mod.imports.has(s.mod)) mod.imports.set(s.mod, new Set());
        mod.imports.get(s.mod).add(n);
      }
      return n;
    };

    // --- functions
    const nFns = rng.int(cfg.fnsPerModule[0], cfg.fnsPerModule[1]);
    for (let f = 0; f < nFns; f++) {
      const numConsts = visible((s) => s.kind === 'numConst');
      const numFns = visible((s) => s.kind === 'num');
      const strFns = visible((s) => s.kind === 'str');
      const labels = visible((s) => s.kind === 'strConst');
      const roll = rng.float();
      const canDescribe = numFns.length > 0 && f > 0;
      if (canDescribe && strFns.length >= 2 && roll < cfg.describeProb * cfg.reportProb) {
        // report: concatenates two describes
        const [d1, d2] = rng.sample(strFns, 2);
        const fname = uniqueName(rng, used, (k) => `${rng.pick(REPORT_VERBS)}${rng.pick(NOUNS)}${k > 30 ? k : ''}`);
        const cost = 1 + sym.get(d1).cost + sym.get(d2).cost;
        mod.fns.push({ name: fname, kind: 'report', body: [`return ${use(d1)}(x) + ' | ' + ${use(d2)}(x + 1);`] });
        sym.set(fname, { mod: i, kind: 'report', cost });
        continue;
      }
      if (canDescribe && roll < cfg.describeProb) {
        const callee = rng.pick(numFns);
        const lab = labels.includes(label) ? label : rng.pick(labels);
        const noun = rng.pick(NOUNS);
        const fname = uniqueName(rng, used, (k) => `${rng.pick(STR_VERBS)}${k === 0 ? noun : rng.pick(NOUNS)}${k > 30 ? k : ''}`);
        const msg = `${noun.toLowerCase()} ${rng.pick(MESSAGE_WORDS)}: `;
        mod.fns.push({
          name: fname, kind: 'str',
          body: [`return \`${msg}\${${use(callee)}(x)} \${${use(lab)}}\`;`],
        });
        sym.set(fname, { mod: i, kind: 'str', cost: 1 + sym.get(callee).cost });
        continue;
      }
      // numeric function
      const fname = uniqueName(rng, used, (k) => `${rng.pick(NUM_VERBS)}${rng.pick(NOUNS)}${k > 30 ? k : ''}`);
      const nLocals = rng.int(1, 3);
      const localNames = ['a', 'b', 'c'].slice(0, nLocals);
      const body = [];
      let cost = 1;
      const pickConst = () => use(rng.pick(numConsts));
      const pickCallee = () => {
        const ok = numFns.filter((n) => cost + sym.get(n).cost <= cfg.maxCost);
        if (!ok.length) return null;
        const n = rng.pick(ok);
        cost += sym.get(n).cost;
        return use(n);
      };
      for (let l = 0; l < nLocals; l++) {
        const v = localNames[l];
        const n = rng.int(2, 9);
        let expr;
        if (l === 0) {
          const r = rng.float();
          if (r < 0.2 && numFns.length) {
            const F = pickCallee();
            expr = F ? `${F}(x) + ${pickConst()}` : `(x * ${pickConst()} + ${n}) % 1009`;
          } else if (r < 0.6) expr = `(x * ${pickConst()} + ${n}) % 1009`;
          else expr = `(x + ${pickConst()}) * ${n} % 1009`;
        } else {
          const prev = localNames[l - 1];
          const r = rng.float();
          let F = null;
          if (r < 0.55 && numFns.length) F = pickCallee();
          if (F) expr = rng.chance(0.5) ? `${F}(${prev}) + ${pickConst()}` : `${F}(${prev} + ${n}) % 1009`;
          else if (r < 0.8) expr = `(${prev} * ${n} + ${pickConst()}) % 1009`;
          else expr = `(${prev} + x * ${n}) % 1009`;
        }
        body.push(`const ${v} = ${expr};`);
      }
      const k1 = rng.int(2, 7);
      let ret;
      if (nLocals === 1) ret = `return (a * ${k1} + ${pickConst()}) % 10007;`;
      else if (nLocals === 2) ret = `return (a + b * ${k1}) % 10007;`;
      else ret = `return (a + b * ${k1} + c) % 10007;`;
      body.push(ret);
      mod.fns.push({ name: fname, kind: 'num', body });
      sym.set(fname, { mod: i, kind: 'num', cost });
    }
    for (const s of mod.imports.keys()) importCount[s]++;
  }

  // ---- emit sources
  const files = new Map();
  files.set('package.json', JSON.stringify({ name: 'synthetic-app', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  for (const mod of mods) {
    const lines = [];
    const imps = rng.shuffle([...mod.imports.entries()]);
    for (const [srcIdx, names] of imps) {
      lines.push(`import { ${rng.shuffle([...names]).join(', ')} } from './${mods[srcIdx].name}.js';`);
    }
    if (imps.length) lines.push('');
    for (const c of mod.consts) lines.push(`export const ${c.name} = ${c.kind === 'str' ? `'${c.value}'` : c.value};`);
    for (const fn of mod.fns) {
      lines.push('');
      lines.push(`export function ${fn.name}(x) {`);
      for (const b of fn.body) lines.push(`  ${b}`);
      lines.push('}');
    }
    files.set(`src/${mod.name}.js`, lines.join('\n') + '\n');
  }

  // ---- tests: decide coverage, then compute expected values by running the code
  const plan = [];
  for (const mod of mods) {
    const items = [];
    for (const fn of mod.fns) {
      if (!rng.chance(cfg.coverage)) continue;
      const a1 = rng.int(0, 20);
      const a2 = rng.int(21, 60);
      items.push({ kind: 'fn', name: fn.name, inputs: [a1, a2] });
    }
    for (const c of mod.consts) {
      if (c.kind === 'num' && rng.chance(cfg.coverage / 2)) items.push({ kind: 'const', name: c.name });
    }
    plan.push({ mod, items: rng.shuffle(items) });
  }
  const calls = [];
  for (const { mod, items } of plan) {
    for (const it of items) {
      if (it.kind === 'fn') for (const a of it.inputs) calls.push({ module: `src/${mod.name}.js`, name: it.name, args: [a] });
      else calls.push({ module: `src/${mod.name}.js`, name: it.name });
    }
  }
  const values = await evalCalls(files, calls);
  let vi = 0;
  for (const { mod, items } of plan) {
    const lines = [`import { test } from 'node:test';`, `import assert from 'node:assert/strict';`];
    if (items.length) {
      lines.push(`import { ${items.map((t) => t.name).join(', ')} } from '../src/${mod.name}.js';`);
    }
    for (const it of items) {
      lines.push('');
      lines.push(`test('${it.name}', () => {`);
      if (it.kind === 'fn') {
        for (const a of it.inputs) {
          const r = values[vi++];
          if (!r.ok) throw new Error(`generator: evaluating ${it.name}(${a}) failed: ${r.error}`);
          lines.push(`  assert.equal(${it.name}(${a}), ${literal(r.value)});`);
        }
      } else {
        const r = values[vi++];
        if (!r.ok) throw new Error(`generator: reading ${it.name} failed: ${r.error}`);
        lines.push(`  assert.equal(${it.name}, ${literal(r.value)});`);
      }
      lines.push('});');
    }
    files.set(`test/${mod.name}.test.js`, lines.join('\n') + '\n');
  }

  const check = await runTests(files);
  if (!check.ok) throw new Error(`generator produced a red base: ${JSON.stringify(check.failures.slice(0, 3))}`);
  const stats = {
    modules: mods.length,
    functions: mods.reduce((s, m) => s + m.fns.length, 0),
    constants: mods.reduce((s, m) => s + m.consts.length, 0),
    tests: check.tests,
    loc: [...files.values()].reduce((s, t) => s + t.split('\n').length, 0),
  };
  return { files, stats };
}

export function literal(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`non-finite literal ${v}`);
    return String(v);
  }
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  throw new Error(`cannot make literal from ${typeof v}`);
}
