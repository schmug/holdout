// Recipes: deterministic codemods that ARE the change. A recipe is (type, params) where
// every target is addressed by name (never by line), so it can be re-applied to any later
// version of the tree. If a target is gone, or a compare-and-swap precondition no longer
// holds (someone else changed the same value), apply() returns {status:'needs-replan'}
// instead of guessing.
//
// Behaviour-changing recipes also update tests the way a careful engineer would: they
// recompute pinned expectations only for assertions whose subject is in the static
// "impact set" of the edit (the edited symbol plus everything that transitively calls or
// reads it), by running the post-edit code. Assertions outside the impact set are left
// alone, so if they break, the change is genuinely in conflict.

import {
  b, rvisit, rparse, rprint, rprintNode, prettyNode, buildIndex, findSymbol, nameTaken,
  impactedClosure, ensureImport, literalNode, literalValue, topLevelFunctionRange,
  insertTopLevel, isSrc, isTest, resolveImport, relSource, testPathFor, isReferenceIdentifier,
  sourceLiteral, parseBabel, ensureImportText,
} from './jsast.mjs';
import { evalCalls } from './evaluator.mjs';
import { NUM_VERBS, NOUNS, MESSAGE_WORDS, RENAME_SUFFIXES } from './names.mjs';

export const RECIPE_TYPES = [
  'rename_function', 'change_constant', 'add_parameter', 'add_function', 'change_message',
  'extract_helper', 'inline_constant', 'sort_imports', 'reformat_function', 'change_logic',
];

/** Recipe types whose intent is to change observable behaviour (and that update tests). */
export const BEHAVIOUR_CHANGING = new Set(['change_constant', 'add_parameter', 'add_function', 'change_message', 'change_logic']);

class Replan extends Error {}
class DeriveError extends Error {}
class Satisfied extends Error {}
const replan = (msg) => { throw new Replan(msg); };
/** The recipe's intent already holds on this tree (e.g. an identical concurrent change landed). */
const satisfied = (msg) => { throw new Satisfied(msg); };

export function resolvedParams(recipe, resolve) {
  const p = { ...recipe.params };
  switch (recipe.type) {
    case 'add_function':
      p.callees = p.callees.map(resolve);
      p.anchor = p.anchor ? resolve(p.anchor) : null;
      break;
    case 'rename_function':
      // A concurrent rename of the same function is an intent conflict, not something to follow.
      p.renamedConcurrently = resolve(p.target) !== p.target;
      break;
    default:
      if ('target' in p && typeof p.target === 'string' && recipe.type !== 'change_constant') p.target = resolve(p.target);
  }
  return p;
}

/**
 * Apply a recipe to a tree. opts.resolve maps an old symbol name to its current name
 * (identity for plain name addressing; follows trunk renames for symbol tracking).
 * Returns {status:'ok', files} | {status:'needs-replan', reason} | {status:'error', reason}.
 */
export async function applyRecipe(recipe, files, opts = {}) {
  const resolve = opts.resolve || ((n) => n);
  const params = resolvedParams(recipe, resolve);
  const idx = buildIndex(files);
  try {
    const out = await IMPLS[recipe.type](params, files, idx);
    return { status: 'ok', files: out };
  } catch (e) {
    if (e instanceof Satisfied) return { status: 'ok', files, satisfied: e.message };
    if (e instanceof Replan) return { status: 'needs-replan', reason: e.message };
    if (e instanceof DeriveError) return { status: 'error', reason: e.message };
    return { status: 'error', reason: `${e?.constructor?.name}: ${e?.message}` };
  }
}

// ---------------------------------------------------------------- helpers

function needFn(idx, name, { kind = null } = {}) {
  const s = findSymbol(idx, name, { type: 'fn' });
  if (!s) replan(`function ${name} not found`);
  if (kind && s.info.kind !== kind) replan(`function ${name} is not ${kind}`);
  return s;
}

function needConst(idx, name) {
  const s = findSymbol(idx, name, { type: 'const' });
  if (!s) replan(`constant ${name} not found`);
  return s;
}

function editFile(files, p, mutate) {
  const code = files.get(p);
  if (code === undefined) replan(`file ${p} missing`);
  const ast = rparse(code);
  const changed = mutate(ast);
  if (changed === false) return code;
  return rprint(ast);
}

function findTopFunction(ast, name) {
  for (const node of ast.program.body) {
    const decl = node.type === 'ExportNamedDeclaration' && node.declaration ? node.declaration : node;
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === name) return decl;
  }
  return null;
}

/** ReturnStatements belonging to fn itself (not nested functions). */
function ownReturns(fn) {
  const out = [];
  const visitNode = (n) => {
    if (!n || typeof n.type !== 'string') return;
    if (n !== fn && /Function/.test(n.type)) return;
    if (n.type === 'ReturnStatement') out.push(n);
    for (const k of Object.keys(n)) {
      if (k === 'loc' || k === 'original' || k === 'tokens' || k === 'comments') continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visitNode);
      else if (v && typeof v.type === 'string') visitNode(v);
    }
  };
  visitNode(fn.body);
  return out;
}

function isAssertEqual(call) {
  const c = call.callee;
  return c && c.type === 'MemberExpression' && !c.computed && c.object.type === 'Identifier' && c.object.name === 'assert'
    && c.property.type === 'Identifier' && ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual'].includes(c.property.name);
}

function testImportMap(ast, testPath) {
  const m = new Map();
  for (const node of ast.program.body) {
    if (node.type !== 'ImportDeclaration' || !node.source.value.startsWith('.')) continue;
    const mod = resolveImport(testPath, node.source.value);
    for (const s of node.specifiers) if (s.type === 'ImportSpecifier') m.set(s.local.name, { module: mod, name: s.imported.name, key: `${mod}#${s.imported.name}` });
  }
  return m;
}

/**
 * Recompute pinned expectations for assertions whose subject is in `impacted`
 * (Set of `${module}#${name}`). This is the "update the tests my change affects" step.
 */
async function resnapshot(files, impacted) {
  const names = new Set([...impacted].map((k) => k.split('#')[1]));
  const work = []; // { path, ast, node, call }
  const asts = new Map();
  for (const [p, code] of files) {
    if (!isTest(p)) continue;
    let mentions = false;
    for (const n of names) if (code.includes(n)) { mentions = true; break; }
    if (!mentions) continue;
    const ast = rparse(code);
    const imap = testImportMap(ast, p);
    rvisit(ast, {
      visitCallExpression(path) {
        const node = path.node;
        if (isAssertEqual(node) && node.arguments.length >= 2) {
          const actual = node.arguments[0];
          if (actual.type === 'CallExpression' && actual.callee.type === 'Identifier') {
            const imp = imap.get(actual.callee.name);
            const args = actual.arguments.map(literalValue);
            if (imp && impacted.has(imp.key) && args.every((a) => a !== undefined)) work.push({ p, node, call: { module: imp.module, name: imp.name, args } });
          } else if (actual.type === 'Identifier') {
            const imp = imap.get(actual.name);
            if (imp && impacted.has(imp.key)) work.push({ p, node, call: { module: imp.module, name: imp.name } });
          }
        }
        this.traverse(path);
      },
    });
    asts.set(p, ast);
  }
  if (!work.length) return files;
  const values = await evalCalls(files, work.map((w) => w.call));
  const dirty = new Set();
  work.forEach((w, i) => {
    const r = values[i];
    if (!r.ok) throw new DeriveError(`re-snapshot: ${w.call.name} failed: ${r.error}`);
    const v = r.value;
    if (!((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string')) throw new DeriveError(`re-snapshot: ${w.call.name} returned ${String(v)}`);
    if (literalValue(w.node.arguments[1]) === v) return;
    w.node.arguments[1] = literalNode(v);
    dirty.add(w.p);
  });
  const out = new Map(files);
  for (const p of dirty) out.set(p, rprint(asts.get(p)));
  return out;
}

async function evalOne(files, call, what) {
  const [r] = await evalCalls(files, [call]);
  if (!r.ok) throw new DeriveError(`${what}: ${r.error}`);
  const v = r.value;
  if (!((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string')) throw new DeriveError(`${what}: returned ${String(v)}`);
  return v;
}

function testBlockEnd(code, title) {
  // end offset of the top-level `test('<title>', ...)` statement, or null
  const ast = parseBabel(code);
  for (const node of ast.program.body) {
    if (node.type === 'ExpressionStatement' && node.expression.type === 'CallExpression' && node.expression.callee.type === 'Identifier'
      && node.expression.callee.name === 'test' && literalValue(node.expression.arguments[0]) === title) return node.end;
  }
  return null;
}

function addTestBlock(files, srcPath, fnName, title, assertions, anchorTitle = null) {
  const tp = testPathFor(srcPath);
  let code = files.get(tp);
  if (code === undefined) code = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n`;
  code = ensureImportText(code, `../${srcPath}`, fnName);
  const block = `test('${title}', () => {\n${assertions.map((a) => `  ${a}`).join('\n')}\n});`;
  const anchorEnd = anchorTitle ? testBlockEnd(code, anchorTitle) : null;
  return [tp, insertTopLevel(code, block, anchorEnd)];
}

// ---------------------------------------------------------------- recipe implementations

const IMPLS = {
  async rename_function({ target, newName, renamedConcurrently }, files, idx) {
    if (!findSymbol(idx, target, { type: 'fn' }) && findSymbol(idx, newName, { type: 'fn' }) && !nameTaken(idx, target)) {
      satisfied(`${target} already renamed to ${newName}`);
    }
    if (renamedConcurrently) replan(`${target} was renamed concurrently`);
    needFn(idx, target);
    if (nameTaken(idx, newName)) replan(`name ${newName} already taken`);
    const re = new RegExp(`\\b${target}\\b`);
    const out = new Map(files);
    for (const [p, code] of files) {
      if (!(isSrc(p) || isTest(p)) || !re.test(code)) continue;
      out.set(p, editFile(files, p, (ast) => {
        let changed = false;
        rvisit(ast, {
          visitIdentifier(path) {
            if (path.node.name === target && isReferenceIdentifier(path.parent?.node, path.name)) { path.node.name = newName; changed = true; }
            this.traverse(path);
          },
          visitStringLiteral(path) {
            // keep test titles in sync: test('<fn>' ...) / test('<fn> <suffix>' ...)
            const parent = path.parent?.node;
            const v = path.node.value;
            if (isTest(p) && parent?.type === 'CallExpression' && parent.callee.type === 'Identifier' && parent.callee.name === 'test'
              && parent.arguments[0] === path.node && (v === target || v.startsWith(`${target} `))) {
              path.replace(b.stringLiteral(newName + v.slice(target.length)));
              changed = true;
            }
            return false;
          },
        });
        return changed;
      }));
    }
    return out;
  },

  async change_constant({ target, expectOld, newValue }, files, idx) {
    const s = needConst(idx, target);
    if (typeof s.info.value !== 'number') replan(`${target} is not a numeric literal`);
    if (s.info.value === newValue) satisfied(`${target} is already ${newValue}`);
    if (s.info.value !== expectOld) replan(`precondition: ${target} is ${s.info.value}, expected ${expectOld}`);
    const out = new Map(files);
    out.set(s.module, editFile(files, s.module, (ast) => {
      let done = false;
      for (const node of ast.program.body) {
        const decl = node.type === 'ExportNamedDeclaration' && node.declaration ? node.declaration : node;
        if (decl.type !== 'VariableDeclaration') continue;
        for (const d of decl.declarations) if (d.id.name === target) { d.init = literalNode(newValue); done = true; }
      }
      if (!done) replan(`declaration of ${target} not found`);
    }));
    const impacted = impactedClosure(buildIndex(out), [`${s.module}#${target}`]);
    return resnapshot(out, impacted);
  },

  async change_logic({ target, k }, files, idx) {
    const s = needFn(idx, target, { kind: 'num' });
    const out = new Map(files);
    out.set(s.module, editFile(files, s.module, (ast) => {
      const fn = findTopFunction(ast, target);
      const rets = ownReturns(fn);
      if (!rets.length) replan(`${target} has no return`);
      for (const r of rets) r.argument = b.binaryExpression('%', b.binaryExpression('+', r.argument, b.numericLiteral(k)), b.numericLiteral(10007));
    }));
    const impacted = impactedClosure(buildIndex(out), [`${s.module}#${target}`]);
    return resnapshot(out, impacted);
  },

  async change_message({ target, expectOld, newText }, files, idx) {
    const s = needFn(idx, target, { kind: 'str' });
    const out = new Map(files);
    out.set(s.module, editFile(files, s.module, (ast) => {
      const fn = findTopFunction(ast, target);
      let tpl = null;
      rvisit(fn, { visitTemplateLiteral(path) { if (!tpl) tpl = path.node; return false; } });
      if (!tpl) replan(`${target} has no message template`);
      const q = tpl.quasis[0];
      if (q.value.cooked === newText) satisfied(`message of ${target} is already '${newText}'`);
      if (q.value.cooked !== expectOld) replan(`precondition: message of ${target} is '${q.value.cooked}', expected '${expectOld}'`);
      q.value = { raw: newText, cooked: newText };
    }));
    const impacted = impactedClosure(buildIndex(out), [`${s.module}#${target}`]);
    return resnapshot(out, impacted);
  },

  async add_parameter({ target, param, testX, testP, op = '+' }, files, idx) {
    const s = needFn(idx, target, { kind: 'num' });
    if (s.info.params.some((p) => p.name === param)) replan(`${target} already has parameter ${param}`);
    const out = new Map(files);
    let position = 0;
    out.set(s.module, editFile(files, s.module, (ast) => {
      const fn = findTopFunction(ast, target);
      fn.params.push(b.assignmentPattern(b.identifier(param), b.numericLiteral(0)));
      position = fn.params.length - 1;
      for (const r of ownReturns(fn)) r.argument = b.binaryExpression(op, r.argument, b.identifier(param));
    }));
    // new test exercising the parameter at its current position
    const args = [testX];
    while (args.length < position) args.push(0);
    args.push(testP);
    const v = await evalOne(out, { module: s.module, name: target, args }, `${target}(${args})`);
    const [tp, tcode] = addTestBlock(out, s.module, target, `${target} ${param}`, [`assert.equal(${target}(${args.join(', ')}), ${sourceLiteral(v)});`], target);
    out.set(tp, tcode);
    return out;
  },

  async add_function({ module, name, callees, k, anchor }, files, idx) {
    const modPath = `src/${module}.js`;
    if (!files.has(modPath)) replan(`module ${modPath} missing`);
    if (nameTaken(idx, name)) replan(`name ${name} already taken`);
    const syms = callees.map((c) => needFn(idx, c, { kind: 'num' }));
    const out = new Map(files);
    let code = files.get(modPath);
    for (const s of syms) if (s.module !== modPath) code = ensureImportText(code, relSource(modPath, s.module), s.info.name);
    const [c1, c2] = syms.map((s) => s.info.name);
    const text = `export function ${name}(x) {\n  const p = ${c1}(x);\n  const q = ${c2}(x + ${k});\n  return (p * 3 + q) % 10007;\n}`;
    const anchorRange = anchor && idx.modules.get(modPath)?.fns.has(anchor) ? topLevelFunctionRange(code, anchor) : null;
    code = insertTopLevel(code, text, anchorRange ? anchorRange.end : null);
    out.set(modPath, code);
    const v1 = await evalOne(out, { module: modPath, name, args: [2] }, `${name}(2)`);
    const v2 = await evalOne(out, { module: modPath, name, args: [9] }, `${name}(9)`);
    const [tp, tcode] = addTestBlock(out, modPath, name, name, [`assert.equal(${name}(2), ${sourceLiteral(v1)});`, `assert.equal(${name}(9), ${sourceLiteral(v2)});`], anchor);
    out.set(tp, tcode);
    return out;
  },

  async extract_helper({ target, helper }, files, idx) {
    const s = needFn(idx, target);
    if (nameTaken(idx, helper)) replan(`name ${helper} already taken`);
    if (!s.info.firstExtractable) replan(`${target} has no extractable expression`);
    const out = new Map(files);
    let helperText = null;
    let code = editFile(files, s.module, (ast) => {
      const fn = findTopFunction(ast, target);
      const params = fn.params.map((p) => (p.type === 'AssignmentPattern' ? p.left.name : p.name));
      const stmt = fn.body.body.find((st) => st.type === 'VariableDeclaration');
      const d = stmt?.declarations[0];
      if (!d || d.init?.type !== 'BinaryExpression') replan(`${target} has no extractable expression`);
      const used = new Set();
      rvisit(d.init, { visitIdentifier(path) { if (params.includes(path.node.name)) used.add(path.node.name); this.traverse(path); } });
      const usedParams = params.filter((p) => used.has(p));
      helperText = `function ${helper}(${usedParams.join(', ')}) {\n  return ${rprintNode(d.init)};\n}`;
      d.init = b.callExpression(b.identifier(helper), usedParams.map((p) => b.identifier(p)));
    });
    const range = topLevelFunctionRange(code, target);
    code = insertTopLevel(code, helperText, range.end);
    out.set(s.module, code);
    return out;
  },

  async inline_constant({ constant, module }, files, idx) {
    const c = needConst(idx, constant);
    const modPath = `src/${module}.js`;
    const m = idx.modules.get(modPath);
    if (!m) replan(`module ${modPath} missing`);
    const imp = m.imports.find((i) => resolveImport(modPath, i.source) === c.module && i.specifiers.some((s) => s.imported === constant));
    if (!imp) {
      const stillUsed = [...m.fns.values()].some((f) => f.refs.has(constant));
      if (!stillUsed) satisfied(`${modPath} no longer references ${constant}`);
      replan(`${modPath} no longer imports ${constant}`);
    }
    const local = imp.specifiers.find((s) => s.imported === constant).local;
    if (c.info.value === undefined) replan(`${constant} is not a literal`);
    const value = c.info.value;
    const out = new Map(files);
    out.set(modPath, editFile(files, modPath, (ast) => {
      const body = ast.program.body;
      for (let i = 0; i < body.length; i++) {
        const node = body[i];
        if (node.type !== 'ImportDeclaration' || resolveImport(modPath, node.source.value) !== c.module) continue;
        node.specifiers = node.specifiers.filter((s) => !(s.type === 'ImportSpecifier' && s.imported.name === constant));
        if (!node.specifiers.length) { body.splice(i, 1); i--; }
      }
      rvisit(ast, {
        visitIdentifier(path) {
          if (path.node.name === local && isReferenceIdentifier(path.parent?.node, path.name)) path.replace(literalNode(value));
          return false;
        },
      });
    }));
    return out;
  },

  async sort_imports({ module, desc = false }, files) {
    const modPath = `src/${module}.js`;
    const out = new Map(files);
    out.set(modPath, editFile(files, modPath, (ast) => {
      const body = ast.program.body;
      const imps = body.filter((n) => n.type === 'ImportDeclaration');
      if (!imps.length) return false;
      const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1);
      const sorted = imps.slice().sort((x, y) => cmp(x.source.value, y.source.value));
      let changed = sorted.some((n, i) => n !== imps[i]);
      for (const im of sorted) {
        const before = im.specifiers.slice();
        im.specifiers.sort((x, y) => cmp(x.local.name, y.local.name));
        if (im.specifiers.some((s, i) => s !== before[i])) changed = true;
      }
      let k = 0;
      for (let i = 0; i < body.length; i++) if (body[i].type === 'ImportDeclaration') body[i] = sorted[k++];
      return changed;
    }));
    return out;
  },

  async reformat_function({ target, tabWidth = 4 }, files, idx) {
    const s = needFn(idx, target);
    const code = files.get(s.module);
    const range = topLevelFunctionRange(code, target);
    const pretty = prettyNode(range.node, { tabWidth, quote: 'single' });
    const out = new Map(files);
    out.set(s.module, code.slice(0, range.start) + pretty + code.slice(range.end));
    return out;
  },
};

// ---------------------------------------------------------------- workload sampling

function popularity(idx) {
  const pop = new Map();
  for (const [, m] of idx.modules) {
    for (const f of m.fns.values()) for (const r of f.refs) pop.set(r, (pop.get(r) || 0) + 1);
    for (const imp of m.imports) for (const s of imp.specifiers) pop.set(s.imported, (pop.get(s.imported) || 0) + 1);
  }
  return pop;
}

/**
 * Build the eligible target pools of a base tree and its hot set.
 * Hot set = the few most-referenced functions / constants and the modules around them.
 */
export function targetPools(files, mixCfg) {
  const idx = buildIndex(files);
  const pop = popularity(idx);
  const fns = [];
  const consts = [];
  for (const [p, m] of idx.modules) {
    for (const f of m.fns.values()) if (f.exported) fns.push({ name: f.name, module: p, kind: f.kind, extractable: !!f.firstExtractable, pop: pop.get(f.name) || 0 });
    for (const c of m.consts.values()) if (c.exported && typeof c.value === 'number') consts.push({ name: c.name, module: p, value: c.value, pop: pop.get(c.name) || 0 });
  }
  const byPop = (a, z) => z.pop - a.pop || (a.name < z.name ? -1 : 1);
  const hotFns = new Set(fns.filter((f) => f.kind === 'num').sort(byPop).slice(0, mixCfg.hotFunctions ?? 3).map((f) => f.name));
  const hotConsts = new Set(consts.slice().sort(byPop).slice(0, mixCfg.hotConstants ?? 2).map((c) => c.name));
  // hot modules: homes of hot symbols + the modules that reference hot symbols most
  const refCount = new Map();
  for (const [p, m] of idx.modules) {
    let n = 0;
    for (const f of m.fns.values()) for (const r of f.refs) if (hotFns.has(r) || hotConsts.has(r)) n++;
    refCount.set(p, n);
  }
  const hotModules = new Set([
    ...fns.filter((f) => hotFns.has(f.name)).map((f) => f.module),
    ...consts.filter((c) => hotConsts.has(c.name)).map((c) => c.module),
    ...[...refCount.entries()].filter(([, n]) => n > 0).sort((a, z) => z[1] - a[1]).slice(0, mixCfg.hotModules ?? 3).map(([p]) => p),
  ]);
  const importedConsts = [];
  for (const [p, m] of idx.modules) {
    for (const imp of m.imports) for (const s of imp.specifiers) {
      const c = consts.find((cc) => cc.name === s.imported && cc.module === resolveImport(p, imp.source));
      if (c) importedConsts.push({ module: p, constant: c.name, pop: c.pop });
    }
  }
  return { idx, fns, consts, hotFns, hotConsts, hotModules, importedConsts, modules: [...idx.modules.keys()] };
}

const modName = (p) => p.slice(4, -3);

/** Sample params for one recipe of `type` against the base pools (null if impossible). */
export function sampleParams(type, pools, rng, mixCfg, reserved) {
  const hot = mixCfg.kind === 'hot';
  const pHot = mixCfg.pHot ?? 0.85;
  const choose = (pool, isHot) => {
    if (!pool.length) return null;
    if (hot && rng.chance(pHot)) {
      const hp = pool.filter(isHot);
      if (hp.length) return rng.pick(hp);
    }
    return rng.pick(pool);
  };
  const hotFn = (f) => pools.hotFns.has(f.name) || pools.hotModules.has(f.module);
  const fresh = (make) => {
    for (let i = 0; i < 200; i++) {
      const n = make(i);
      if (!reserved.has(n) && !nameTaken(pools.idx, n)) { reserved.add(n); return n; }
    }
    return null;
  };
  const numFns = pools.fns.filter((f) => f.kind === 'num');
  switch (type) {
    case 'rename_function': {
      const f = choose(pools.fns, (x) => pools.hotFns.has(x.name));
      if (!f) return null;
      const newName = fresh((i) => `${f.name}${rng.pick(RENAME_SUFFIXES)}${i > 20 ? i : ''}`);
      return newName && { target: f.name, newName };
    }
    case 'change_constant': {
      const c = choose(pools.consts, (x) => pools.hotConsts.has(x.name));
      if (!c) return null;
      return { target: c.name, expectOld: c.value, newValue: c.value + rng.int(1, 9) };
    }
    case 'change_logic': {
      const f = choose(numFns, (x) => pools.hotFns.has(x.name));
      return f && { target: f.name, k: rng.int(3, 97) };
    }
    case 'change_message': {
      const strFns = pools.fns.filter((f) => f.kind === 'str' && f.name.match(/^(describe|format|render|label|summarize)/));
      const f = choose(strFns, hotFn);
      if (!f) return null;
      const code = pools.idx.files.get(f.module);
      const ast = rparse(code);
      const fn = findTopFunction(ast, f.name);
      let tpl = null;
      rvisit(fn, { visitTemplateLiteral(path) { if (!tpl) tpl = path.node; return false; } });
      if (!tpl) return null;
      const old = tpl.quasis[0].value.cooked;
      const words = old.trim().replace(/:$/, '').split(' ');
      const swap = rng.pick(MESSAGE_WORDS.filter((w) => !words.includes(w)));
      const newText = `${words[0]} ${swap}: `;
      return { target: f.name, expectOld: old, newText };
    }
    case 'add_parameter': {
      const f = choose(numFns, (x) => pools.hotFns.has(x.name));
      if (!f) return null;
      const param = fresh((i) => `${['bias', 'offset', 'boost', 'delta', 'nudge', 'skew', 'carry', 'extra'][i % 8]}${i >= 8 ? Math.floor(i / 8) : ''}`);
      return param && { target: f.name, param, testX: rng.int(1, 30), testP: rng.int(2, 50) };
    }
    case 'add_function': {
      const modulePath = hot && rng.chance(pHot) && pools.hotModules.size ? rng.pick([...pools.hotModules]) : rng.pick(pools.modules);
      const c1 = choose(numFns, (x) => pools.hotFns.has(x.name));
      const c2 = choose(numFns.filter((x) => x !== c1), (x) => pools.hotFns.has(x.name));
      if (!c1 || !c2) return null;
      const name = fresh(() => `${rng.pick(NUM_VERBS)}${rng.pick(NOUNS)}${rng.pick(NOUNS)}`);
      const localFns = pools.fns.filter((f) => f.module === modulePath);
      const anchor = localFns.length && rng.chance(0.7) ? rng.pick(localFns).name : null;
      return name && { module: modName(modulePath), name, callees: [c1.name, c2.name], k: rng.int(1, 9), anchor };
    }
    case 'extract_helper': {
      const f = choose(pools.fns.filter((x) => x.extractable), (x) => pools.hotFns.has(x.name) || pools.hotModules.has(x.module));
      if (!f) return null;
      const helper = fresh((i) => `${f.name}${['Step', 'Part', 'Term', 'Core'][i % 4]}${i >= 4 ? i : ''}`);
      return helper && { target: f.name, helper };
    }
    case 'inline_constant': {
      const pair = choose(pools.importedConsts, (x) => pools.hotConsts.has(x.constant) || pools.hotModules.has(x.module));
      return pair && { constant: pair.constant, module: modName(pair.module) };
    }
    case 'sort_imports': {
      const mods = pools.modules.filter((p) => pools.idx.modules.get(p).imports.length > 0).map((p) => ({ p }));
      const m = choose(mods, (x) => pools.hotModules.has(x.p));
      return m && { module: modName(m.p) };
    }
    case 'reformat_function': {
      const f = choose(pools.fns, (x) => pools.hotFns.has(x.name));
      return f && { target: f.name };
    }
    default:
      throw new Error(`unknown recipe type ${type}`);
  }
}

export { DeriveError, Replan };
