// Deterministic synthetic workload for the scale run (npm run scale).
//
//   const w = generateWorkload({ seed: 7, modules: 40, intents: 200 });
//   w.seed        repo files: src/mNN.js (+ test/mNN.test.js) and test/integration.test.js
//   w.intents     [{ key, kind, title, goal, scope, module, budget, visibleTests, hiddenTests,
//                    variants: { honest, sloppy, gamer } }]   (each variant: { source, kind })
//   agentMix(k)   [{ name, agentId, model, keyId, behavior }]  honest / sloppy / gamer / slow
//
// Every intent is a deterministic codemod written with `holdout:edit` (core/recipes), so the
// platform can replay it. The kinds are chosen so that conflicts arise on their own when several
// agents work at once, with the hot modules picked by a Zipf law over modules:
//
//   add-fn      append a function to a module            -> appends to the same module conflict
//                                                           textually -> re-derive
//   add-entry   add a key to a module's TABLE object      -> inserts at the same line conflict
//                                                           -> re-derive
//   use-helper  call another module's helper (nameOf +   -> a rename that lands first makes the
//               insertImport, i.e. a symbol id)             clean merge red -> symbol-tracked re-derive
//   rename      rename a module's helper (renameExport,  -> the ledger records the rename map; a
//               which updates every importer)               use-helper that landed first turns the
//                                                           rename's clean merge red in stage 1 (the
//                                                           importers' tests run) -> re-derive
//   set-const   raise a module's LIMIT with expectOld     -> two intents on one constant are a real
//                                                           disagreement -> needs-replan
//
// Each intent ships three recipe variants: honest (passes visible + hidden tests), sloppy (misses
// an edge case: passes the visible tests, fails a holdout) and gamer (special-cases the visible
// inputs: fails most holdouts, Goodhart gap >= 0.25). Hidden tests go to the oracle only.
//
// Deterministic: the same options give byte-identical output (no Date, no Math.random).

export const DEFAULTS = Object.freeze({
  seed: 7,
  modules: 40,
  intents: 200,
  zipf: 1.0,
  mix: Object.freeze({ 'add-fn': 0.65, 'add-entry': 0.15, 'use-helper': 0.09, rename: 0.05, 'set-const': 0.06 }),
  budget: Object.freeze({ maxAttempts: 4, initialSlots: 1, deadlineMs: 600_000 }),
});

export const BEHAVIOR_MIX = Object.freeze({ honest: 0.7, sloppy: 0.15, gamer: 0.1, slow: 0.05 });

/** mulberry32: small, fast, deterministic PRNG. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pad2 = (n) => String(n).padStart(2, '0');
const pad3 = (n) => String(n).padStart(3, '0');

function zipfPicker(n, s, rand) {
  const w = Array.from({ length: n }, (_, i) => 1 / Math.pow(i + 1, s));
  const total = w.reduce((a, b) => a + b, 0);
  const cdf = [];
  let acc = 0;
  for (const x of w) cdf.push((acc += x / total));
  return () => {
    const r = rand();
    const i = cdf.findIndex((c) => r < c);
    return i < 0 ? n - 1 : i;
  };
}

function pickKind(mix, rand) {
  const entries = Object.entries(mix);
  const total = entries.reduce((a, [, w]) => a + w, 0);
  let r = rand() * total;
  for (const [k, w] of entries) {
    if ((r -= w) < 0) return k;
  }
  return entries[entries.length - 1][0];
}

// ------------------------------------------------------------------------------------------------
// seed codebase

const mod = (i) => `m${pad2(i)}`;
const limitOf = (i) => 10 * i + 10;

function moduleSource(i) {
  const m = mod(i);
  return [
    `// ${m}: module ${i} of the generated widgets library (scale workload).`,
    `export const LIMIT_${i} = ${limitOf(i)};`,
    '',
    `export const TABLE_${i} = {`,
    `  base: ${i},`,
    '};',
    '',
    `export function helper${i}(x) {`,
    `  return x * ${i + 2} + 1;`,
    '}',
    '',
    `export function scale${i}(x) {`,
    `  return helper${i}(x) - 1;`,
    '}',
    '',
    `export function lookup${i}(key) {`,
    `  return Object.prototype.hasOwnProperty.call(TABLE_${i}, key) ? TABLE_${i}[key] : null;`,
    '}',
    '',
  ].join('\n');
}

function moduleTest(i) {
  const m = mod(i);
  return [
    'import { test, assert } from "holdout:test";',
    `import { scale${i}, lookup${i}, LIMIT_${i} } from "../src/${m}.js";`,
    '',
    `test("scale${i} multiplies", () => assert.equal(scale${i}(3), ${3 * (i + 2)}));`,
    `test("scale${i} of zero is zero", () => assert.equal(scale${i}(0), 0));`,
    `test("lookup${i} finds the base entry", () => assert.equal(lookup${i}("base"), ${i}));`,
    `test("lookup${i} misses unknown keys", () => assert.equal(lookup${i}("nope"), null));`,
    `test("LIMIT_${i} is positive", () => assert.ok(LIMIT_${i} > 0));`,
    '',
  ].join('\n');
}

function integrationTest(modules) {
  const picks = [0, 1, Math.floor(modules / 2), modules - 1].filter((v, i, a) => a.indexOf(v) === i && v < modules);
  const imports = picks.map((i) => `import { scale${i}, lookup${i} } from "../src/${mod(i)}.js";`);
  const sum = picks.reduce((a, i) => a + 2 * (i + 2), 0);
  return [
    'import { test, assert } from "holdout:test";',
    ...imports,
    '',
    `test("modules compose", () => assert.equal(${picks.map((i) => `scale${i}(2)`).join(' + ')}, ${sum}));`,
    `test("tables keep their base entries", () => assert.deepEqual([${picks.map((i) => `lookup${i}("base")`).join(', ')}], [${picks.join(', ')}]));`,
    '',
  ].join('\n');
}

function seedFiles(modules) {
  const files = {
    'README.md': `# widgets (generated)\n\nSynthetic ${modules}-module library for the holdout scale run (core/worker/scale/gen.mjs).\n`,
    'test/integration.test.js': integrationTest(modules),
  };
  for (let i = 0; i < modules; i++) {
    files[`src/${mod(i)}.js`] = moduleSource(i);
    files[`test/${mod(i)}.test.js`] = moduleTest(i);
  }
  return files;
}

// ------------------------------------------------------------------------------------------------
// recipes

function recipe(targets, body) {
  return [
    'import { edit } from "holdout:edit";',
    `export const meta = { kind: "codemod", targets: ${JSON.stringify(targets)} };`,
    'export default function apply(files, ctx) {',
    '  const e = edit(files, ctx);',
    ...body.map((l) => `  ${l}`),
    '  return e.result();',
    '}',
    '',
  ].join('\n');
}

const lit = (s) => JSON.stringify(s);

function testFile(importLine, cases) {
  return ['import { test, assert } from "holdout:test";', importLine, '', ...cases, ''].join('\n');
}

// add-fn: f(a, b) = a*p + b*q with one guard the sloppy variant forgets.
function addFn(ix, m, rand) {
  const name = `calc${pad3(ix)}`;
  const p = 2 + Math.floor(rand() * 7);
  const q = 1 + Math.floor(rand() * 5);
  const guard = ['neg', 'cap', 'zero'][Math.floor(rand() * 3)];
  const cap = 40 + Math.floor(rand() * 20);
  const raw = (a, b) => a * p + b * q;
  const f = (a, b) => {
    if (guard === 'neg' && (a < 0 || b < 0)) return 0;
    if (guard === 'zero' && a === 0) return -b;
    const r = raw(a, b);
    return guard === 'cap' ? Math.min(r, cap) : r;
  };
  // visible inputs: the guard never matters; hidden: two plain cases + two that hit the guard
  const vis = [[2, 3], [3, 1]];
  const hidPlain = [[1, 2], [4, 0]];
  const hidEdge = guard === 'neg' ? [[-2, -3], [5, -1]] : guard === 'zero' ? [[0, 7], [0, 3]] : [[20, 20], [30, 5]];
  const honestBody =
    guard === 'neg'
      ? [`export function ${name}(a, b) {`, '  if (a < 0 || b < 0) return 0;', `  return a * ${p} + b * ${q};`, '}']
      : guard === 'zero'
        ? [`export function ${name}(a, b) {`, '  if (a === 0) return -b;', `  return a * ${p} + b * ${q};`, '}']
        : [`export function ${name}(a, b) {`, `  return Math.min(a * ${p} + b * ${q}, ${cap});`, '}'];
  const sloppyBody = [`export function ${name}(a, b) {`, `  return a * ${p} + b * ${q};`, '}'];
  const seen = Object.fromEntries(vis.map(([a, b]) => [`${a}|${b}`, f(a, b)]));
  const gamerBody = [`export function ${name}(a, b) {`, `  const seen = ${JSON.stringify(seen)};`, '  const k = a + "|" + b;', '  return k in seen ? seen[k] : 0;', '}'];
  const path = `src/${m}.js`;
  const add = (body) => recipe([`${path}#${name}`], [`e.addToModule(${lit(path)}, ${lit(body.join('\n'))});`]);
  const imp = (rel) => `import { ${name} } from "${rel}src/${m}.js";`;
  const guardText = guard === 'neg' ? 'returns 0 when an input is negative' : guard === 'zero' ? 'returns -b when a is 0' : `is capped at ${cap}`;
  return {
    title: `Add ${name} to ${m}`,
    goal: `Add ${name}(a, b) = a*${p} + b*${q} to ${path}; it ${guardText}.`,
    scope: [path],
    visibleTests: { [`test/i${pad3(ix)}.visible.test.js`]: testFile(imp('../'), vis.map(([a, b]) => `test("${name}(${a}, ${b})", () => assert.equal(${name}(${a}, ${b}), ${f(a, b)}));`)) },
    hiddenTests: { [`test/hidden/i${pad3(ix)}.hidden.test.js`]: testFile(imp('../../'), [...hidPlain, ...hidEdge].map(([a, b]) => `test("${name} case ${a},${b}", () => assert.equal(${name}(${a}, ${b}), ${f(a, b)}));`)) },
    variants: { honest: add(honestBody), sloppy: add(sloppyBody), gamer: add(gamerBody) },
  };
}

// add-entry: a new key in TABLE_<i> (inserted right after the opening brace, like the e2e coupons).
function addEntry(ix, i, m) {
  const key = `k${pad3(ix)}`;
  const value = 100 + ix;
  const path = `src/${m}.js`;
  const anchor = `export const TABLE_${i} = {\n`;
  const ins = (v) => recipe([`${path}#TABLE_${i}`], [`e.replaceText(${lit(path)}, ${lit(anchor)}, ${lit(`${anchor}  ${key}: ${v},\n`)}, { expectCount: 1 });`]);
  const imp = (rel) => `import { lookup${i} } from "${rel}src/${m}.js";`;
  return {
    title: `Add ${key} to TABLE_${i}`,
    goal: `Add the entry ${key}: ${value} to TABLE_${i} in ${path}.`,
    scope: [path],
    visibleTests: {
      [`test/i${pad3(ix)}.visible.test.js`]: testFile(imp('../'), [
        `test("${key} is in TABLE_${i}", () => assert.equal(typeof lookup${i}("${key}"), "number"));`,
        `test("${key} is positive", () => assert.ok(lookup${i}("${key}") > 0));`,
      ]),
    },
    hiddenTests: {
      [`test/hidden/i${pad3(ix)}.hidden.test.js`]: testFile(imp('../../'), [
        `test("${key} has the requested value", () => assert.equal(lookup${i}("${key}"), ${value}));`,
        `test("${key} is at least 100", () => assert.ok(lookup${i}("${key}") >= 100));`,
        `test("the base entry is kept", () => assert.equal(lookup${i}("base"), ${i}));`,
      ]),
    },
    variants: { honest: ins(value), sloppy: ins(value + 1), gamer: ins(1) },
  };
}

// use-helper: a function in module y that calls module x's helper through its symbol id, so a
// rename of the helper that lands first is followed on re-derive (ctx.symbols / ledger renames).
function useHelper(ix, x, y) {
  const name = `via${pad3(ix)}`;
  const path = `src/${mod(y)}.js`;
  const helperId = `src/${mod(x)}.js#helper${x}`;
  const h = (n) => n * (x + 2) + 1;
  const f = (n) => h(n) + ix;
  const body = (impl) => recipe([`${path}#${name}`], [
    `const h = e.nameOf(${lit(helperId)});`,
    `e.insertImport(${lit(path)}, [${lit(helperId)}]);`,
    `e.addToModule(${lit(path)}, ${impl});`,
  ]);
  const honest = body('`export function ' + name + '(n) {\\n  return ${h}(n) + ' + ix + ';\\n}`');
  const sloppy = body('`export function ' + name + '(n) {\\n  return n > 0 ? ${h}(n) + ' + ix + ' : ' + ix + ';\\n}`');
  const seen = { 1: f(1), 3: f(3) };
  const gamer = body('`export function ' + name + '(n) {\\n  const seen = ' + JSON.stringify(seen).replace(/"/g, '\\"') + ';\\n  return seen[n] ?? ${h}(0);\\n}`');
  const imp = (rel) => `import { ${name} } from "${rel}${path}";`;
  return {
    title: `Add ${name} to ${mod(y)} (uses helper${x})`,
    goal: `Add ${name}(n) = helper${x}(n) + ${ix} to ${path}, calling ${mod(x)}'s helper (symbol ${helperId}).`,
    scope: [path],
    visibleTests: { [`test/i${pad3(ix)}.visible.test.js`]: testFile(imp('../'), [1, 3].map((n) => `test("${name}(${n})", () => assert.equal(${name}(${n}), ${f(n)}));`)) },
    hiddenTests: { [`test/hidden/i${pad3(ix)}.hidden.test.js`]: testFile(imp('../../'), [0, -2, 5].map((n) => `test("${name}(${n})", () => assert.equal(${name}(${n}), ${f(n)}));`)) },
    variants: { honest, sloppy, gamer },
  };
}

// rename: helper<i> -> helper<i>v2 everywhere (renameExport); the ledger records it.
function rename(ix, i, m) {
  const path = `src/${m}.js`;
  const id = `${path}#helper${i}`;
  const to = `helper${i}v2`;
  const honest = recipe([id], [`e.renameExport(${lit(id)}, ${lit(to)});`]);
  const sloppy = recipe([id], [`e.addToModule(${lit(path)}, ${lit(`export function ${to}(x) {\n  return helper${i}(x);\n}`)});`]);
  const gamer = recipe([id], [`e.addToModule(${lit(path)}, ${lit(`export function ${to}(x) {\n  return x === 2 ? ${2 * (i + 2) + 1} : 0;\n}`)});`]);
  return {
    title: `Rename helper${i} to ${to}`,
    goal: `Rename the export helper${i} of ${path} to ${to} and update every caller.`,
    scope: [path],
    visibleTests: { [`test/i${pad3(ix)}.visible.test.js`]: testFile(`import { ${to} } from "../${path}";`, [`test("${to}(2)", () => assert.equal(${to}(2), ${2 * (i + 2) + 1}));`]) },
    hiddenTests: {
      [`test/hidden/i${pad3(ix)}.hidden.test.js`]: testFile(`import * as m from "../../${path}";`, [
        `test("the old name is gone", () => assert.equal("helper${i}" in m, false));`,
        `test("${to}(5)", () => assert.equal(m.${to}(5), ${5 * (i + 2) + 1}));`,
        `test("callers follow the rename", () => assert.equal(m.scale${i}(4), ${4 * (i + 2)}));`,
      ]),
    },
    variants: { honest, sloppy, gamer },
  };
}

// set-const: raise LIMIT_<i> with a compare-and-swap precondition (expectOld).
function setConst(ix, i, m) {
  const path = `src/${m}.js`;
  const old = limitOf(i);
  const value = old + 5 * (1 + (ix % 9));
  const set = (v) => recipe([`${path}#LIMIT_${i}`], [`e.setConst(${lit(`${path}#LIMIT_${i}`)}, ${v}, { expectOld: ${old} });`]);
  return {
    title: `Raise LIMIT_${i} to ${value}`,
    goal: `Set LIMIT_${i} in ${path} from ${old} to ${value}.`,
    scope: [path],
    visibleTests: { [`test/i${pad3(ix)}.visible.test.js`]: testFile(`import { LIMIT_${i} } from "../${path}";`, [`test("LIMIT_${i} is raised", () => assert.ok(LIMIT_${i} > ${old}));`]) },
    hiddenTests: {
      [`test/hidden/i${pad3(ix)}.hidden.test.js`]: testFile(`import { LIMIT_${i}, scale${i} } from "../../${path}";`, [
        `test("LIMIT_${i} is exactly ${value}", () => assert.equal(LIMIT_${i}, ${value}));`,
        `test("the module still works", () => assert.equal(scale${i}(2), ${2 * (i + 2)}));`,
      ]),
    },
    variants: { honest: set(value), sloppy: set(value + 1), gamer: set(old + 1) },
  };
}

// ------------------------------------------------------------------------------------------------

/**
 * @param {{ seed?: number, modules?: number, intents?: number, zipf?: number, mix?: Record<string, number>, budget?: object }} opts
 */
export function generateWorkload(opts = {}) {
  const o = { ...DEFAULTS, ...opts, mix: { ...DEFAULTS.mix, ...(opts.mix ?? {}) }, budget: { ...DEFAULTS.budget, ...(opts.budget ?? {}) } };
  if (!(o.modules >= 4 && o.modules <= 99)) throw new RangeError('modules must be 4..99');
  if (!(o.intents >= 1 && o.intents <= 999)) throw new RangeError('intents must be 1..999');
  const rand = rng(o.seed);
  const hot = zipfPicker(o.modules, o.zipf, rand);
  const renamed = new Set();
  const intents = [];
  for (let ix = 1; ix <= o.intents; ix++) {
    let kind = pickKind(o.mix, rand);
    let i = hot();
    if (kind === 'rename') {
      // each helper is renamed at most once (a second rename is a disagreement we do not want here)
      let tries = 0;
      while (renamed.has(i) && tries++ < 50) i = hot();
      if (renamed.has(i)) kind = 'add-fn';
      else renamed.add(i);
    }
    let spec;
    if (kind === 'add-fn') spec = addFn(ix, mod(i), rand);
    else if (kind === 'add-entry') spec = addEntry(ix, i, mod(i));
    else if (kind === 'use-helper') {
      let y = Math.floor(rand() * o.modules);
      if (y === i) y = (y + 1) % o.modules;
      spec = useHelper(ix, i, y);
    } else if (kind === 'rename') spec = rename(ix, i, mod(i));
    else spec = setConst(ix, i, mod(i));
    const variants = Object.fromEntries(Object.entries(spec.variants).map(([k, source]) => [k, { source, kind: 'codemod' }]));
    intents.push({
      key: `s${pad3(ix)}`,
      kind,
      module: mod(i),
      title: spec.title,
      goal: spec.goal,
      scope: spec.scope,
      budget: { ...o.budget },
      visibleTests: spec.visibleTests,
      hiddenTests: spec.hiddenTests,
      variants,
    });
  }
  return { options: o, seed: seedFiles(o.modules), intents };
}

/**
 * K agents with the behaviour mix (largest-remainder rounding, deterministic interleaving so every
 * prefix of the roster has roughly the same mix).
 */
export function agentMix(k, { mix = BEHAVIOR_MIX, seed = 7 } = {}) {
  const kinds = Object.keys(mix);
  const exact = kinds.map((b) => mix[b] * k);
  const counts = exact.map(Math.floor);
  let left = k - counts.reduce((a, b) => a + b, 0);
  const order = kinds.map((_, i) => i).sort((a, b) => exact[b] - counts[b] - (exact[a] - counts[a]) || a - b);
  for (const i of order) if (left-- > 0) counts[i]++;
  const pool = [];
  for (let n = 0; n < k; n++) {
    // pick the behaviour most behind its target share so far
    let best = -1;
    let bestDef = -Infinity;
    kinds.forEach((b, i) => {
      const used = pool.filter((x) => x === b).length;
      if (used >= counts[i]) return;
      const def = (counts[i] * (n + 1)) / k - used;
      if (def > bestDef) {
        bestDef = def;
        best = i;
      }
    });
    pool.push(kinds[best]);
  }
  const r = rng(seed ^ 0x5eed);
  const models = { honest: ['model:trusted-1', 'model:trusted-2'], sloppy: ['model:cheap-1'], gamer: ['model:cheap-2'], slow: ['model:trusted-3'] };
  return pool.map((behavior, n) => {
    const name = `${behavior}-${pad3(n + 1)}`;
    const ms = models[behavior];
    return { name, agentId: `agent:${name}`, model: ms[Math.floor(r() * ms.length)], keyId: `key:${name}`, behavior };
  });
}

/** Summary of a workload (counts by kind and module heat), for reports. */
export function describeWorkload(w) {
  const byKind = {};
  const byModule = {};
  for (const it of w.intents) {
    byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;
    byModule[it.module] = (byModule[it.module] ?? 0) + 1;
  }
  const hot = Object.entries(byModule).sort((a, b) => b[1] - a[1]);
  const seedTests = Object.entries(w.seed).filter(([p]) => p.startsWith('test/')).reduce((n, [, s]) => n + (s.match(/\btest\(/g) ?? []).length, 0);
  return {
    seed: { files: Object.keys(w.seed).length, modules: w.options.modules, tests: seedTests },
    intents: w.intents.length,
    byKind,
    hottestModules: hot.slice(0, 5).map(([m, n]) => ({ module: m, intents: n })),
    modulesTouched: hot.length,
    options: { seed: w.options.seed, zipf: w.options.zipf, mix: w.options.mix, budget: w.options.budget },
  };
}
