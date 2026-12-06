// In-process evaluation backend (core). Runs inside a recycled worker thread, see
// evaluator.mjs for why.
//
// Spawning `node --test` for every candidate tree would cost ~1-2 s per evaluation on this
// 2-core sandbox and blow the 10-minute budget (the sweep evaluates tens of thousands of
// trees). Instead we load each tree's ES modules into a fresh V8 context with
// vm.SourceTextModule (real V8 parsing, linking and evaluation, so syntax errors, missing
// exports and runtime errors behave exactly like Node) and run the node:test-style test
// files against small shims of `node:test` / `node:assert/strict` (the shim re-exports the
// real assert module).
//
// Counting mirrors `node --test` with default per-file isolation:
//   * a test file that fails to load (syntax / link / evaluation error) = 1 failed test
//   * a test file that registers no tests                               = 1 passed test
//   * otherwise one result per registered test
// validate.mjs cross-checks these verdicts against real `node --test` runs.
//
// Requires: node --experimental-vm-modules

import vm from 'node:vm';
import realAssert from 'node:assert/strict';
import path from 'node:path/posix';
import crypto from 'node:crypto';

if (typeof vm.SourceTextModule !== 'function') {
  throw new Error('evaluator.mjs needs `node --experimental-vm-modules`');
}

const ASSERT_EXPORTS = ['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'notEqual', 'ok', 'throws'];

function newContext() {
  // Fresh realm per evaluation: no state leaks between trees.
  return vm.createContext({});
}

class Loader {
  constructor(files, ctx, registry) {
    this.files = files;
    this.ctx = ctx;
    this.registry = registry;
    this.cache = new Map(); // path -> SourceTextModule | Error
    this.synth = new Map();
    this.linker = this.linker.bind(this);
  }

  synthetic(spec) {
    if (this.synth.has(spec)) return this.synth.get(spec);
    let mod;
    if (spec === 'node:test') {
      const registry = this.registry;
      const test = (name, fn) => {
        if (typeof name === 'function') { fn = name; name = '<anonymous>'; }
        if (!registry.current) throw new Error('test() called outside a test file');
        registry.current.tests.push({ name: String(name), fn });
      };
      mod = new vm.SyntheticModule(['test', 'it', 'default'], function init() {
        this.setExport('test', test);
        this.setExport('it', test);
        this.setExport('default', test);
      }, { context: this.ctx, identifier: spec });
    } else if (spec === 'node:assert/strict' || spec === 'node:assert') {
      mod = new vm.SyntheticModule(['default', ...ASSERT_EXPORTS], function init() {
        this.setExport('default', realAssert);
        for (const k of ASSERT_EXPORTS) this.setExport(k, realAssert[k]);
      }, { context: this.ctx, identifier: spec });
    } else {
      const e = new Error(`Cannot find package '${spec}'`);
      e.code = 'ERR_MODULE_NOT_FOUND';
      throw e;
    }
    this.synth.set(spec, mod);
    return mod;
  }

  compile(p) {
    if (this.cache.has(p)) {
      const m = this.cache.get(p);
      if (m instanceof Error) throw m;
      return m;
    }
    const src = this.files.get(p);
    if (src === undefined) {
      const e = new Error(`Cannot find module '${p}'`);
      e.code = 'ERR_MODULE_NOT_FOUND';
      this.cache.set(p, e);
      throw e;
    }
    try {
      const m = new vm.SourceTextModule(src, { identifier: p, context: this.ctx });
      this.cache.set(p, m);
      return m;
    } catch (e) {
      this.cache.set(p, e);
      throw e;
    }
  }

  linker(spec, referencing) {
    if (spec.startsWith('node:')) return this.synthetic(spec);
    const resolved = path.normalize(path.join(path.dirname(referencing.identifier), spec));
    return this.compile(resolved);
  }

  /** Link + evaluate a module; returns its namespace or throws. */
  async load(p) {
    const m = this.compile(p);
    if (m.status === 'unlinked') await m.link(this.linker);
    if (m.status === 'linked') await m.evaluate();
    if (m.status === 'errored') throw m.error;
    if (m.status !== 'evaluated') {
      // e.g. a dependency failed to link and left this module 'unlinked' again
      throw new Error(`module ${p} not evaluated (status ${m.status})`);
    }
    return m.namespace;
  }
}

function errMsg(e) {
  if (!e) return 'unknown error';
  const name = e.constructor?.name || e.name || 'Error';
  return `${name}: ${String(e.message ?? e).split('\n')[0]}`;
}

/**
 * Run every test/*.test.js file in `files` (Map path -> source).
 * Returns { ok, tests, pass, fail, failures: [ {file, test, error} ] }.
 */
export async function runTests(files) {
  const ctx = newContext();
  const registry = { current: null };
  const loader = new Loader(files, ctx, registry);
  const testFiles = [...files.keys()].filter((p) => p.startsWith('test/') && p.endsWith('.test.js')).sort();
  const res = { ok: true, tests: 0, pass: 0, fail: 0, failures: [] };
  for (const tf of testFiles) {
    const entry = { tests: [] };
    registry.current = entry;
    let loadError = null;
    try {
      await loader.load(tf);
    } catch (e) {
      loadError = e;
    }
    registry.current = null;
    if (loadError) {
      res.tests++; res.fail++;
      res.failures.push({ file: tf, test: null, error: errMsg(loadError) });
      continue;
    }
    if (entry.tests.length === 0) {
      res.tests++; res.pass++;
      continue;
    }
    for (const t of entry.tests) {
      res.tests++;
      try {
        await t.fn();
        res.pass++;
      } catch (e) {
        res.fail++;
        res.failures.push({ file: tf, test: t.name, error: errMsg(e) });
      }
    }
  }
  res.ok = res.fail === 0;
  return res;
}

const PROBES = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144];

/** Declared parameter count, including parameters with defaults (fn.length excludes those). */
function declaredParams(fn) {
  const m = /^[^(]*\(([^)]*)\)/.exec(Function.prototype.toString.call(fn));
  if (!m || !m[1].trim()) return fn.length;
  return Math.max(fn.length, m[1].split(',').length);
}

function probeArgLists(arity, declared) {
  const lists = [];
  if (arity === 0 && declared === 0) return [[], [5]];
  for (const p of PROBES) lists.push(Array.from({ length: arity }, (_, i) => p + i * 3));
  // extra arguments exercise every parameter that has a default (fn.length excludes them);
  // one more than declared is passed too, which functions simply ignore
  const EXTRA = [7, 11, 13, 17, 19, 23, 29, 31];
  const extras = Math.min(EXTRA.length, Math.max(1, declared - arity + 1));
  for (let e = 1; e <= extras; e++) {
    for (const p of PROBES.slice(0, 4)) lists.push([...Array.from({ length: arity }, (_, i) => p + i), ...EXTRA.slice(0, e)]);
  }
  return lists;
}

function encodeValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : `!num:${String(v)}`;
  if (typeof v === 'string') return v;
  if (v === undefined) return '!undefined';
  if (v === null) return '!null';
  return `!${typeof v}`;
}

/**
 * Behavioural fingerprint of all src/ modules: every export, called on a fixed probe set.
 * This is the "full coverage" oracle that the visible (partial-coverage) test suite is
 * compared against.
 */
export async function fingerprint(files) {
  const ctx = newContext();
  const loader = new Loader(files, ctx, { current: null });
  const srcFiles = [...files.keys()].filter((p) => p.startsWith('src/') && p.endsWith('.js')).sort();
  const out = {};
  for (const p of srcFiles) {
    let ns;
    try {
      ns = await loader.load(p);
    } catch (e) {
      out[p] = `!LOADERR ${errMsg(e)}`;
      continue;
    }
    const mod = {};
    for (const key of Object.keys(ns).sort()) {
      const v = ns[key];
      if (typeof v === 'function') {
        const calls = [];
        for (const args of probeArgLists(v.length, declaredParams(v))) {
          try {
            calls.push(encodeValue(v(...args)));
          } catch (e) {
            calls.push(`!throw:${e?.constructor?.name || 'Error'}`);
          }
        }
        mod[key] = { fn: v.length, calls };
      } else {
        mod[key] = { value: encodeValue(v) };
      }
    }
    out[p] = mod;
  }
  const json = JSON.stringify(out);
  return { hash: crypto.createHash('sha1').update(json).digest('hex') };
}

/**
 * Evaluate concrete calls / constant reads: [{ module: 'src/x.js', name, args? }].
 * `args === undefined` means "read the binding". Returns [{ ok, value?, error? }].
 */
export async function evalCalls(files, calls) {
  const ctx = newContext();
  const loader = new Loader(files, ctx, { current: null });
  const out = [];
  for (const c of calls) {
    try {
      const ns = await loader.load(c.module);
      if (!(c.name in ns)) throw new Error(`no export ${c.name} in ${c.module}`);
      const v = ns[c.name];
      let value;
      if (c.args === undefined) value = v;
      else if (typeof v !== 'function') throw new Error(`${c.name} is not a function`);
      else value = v(...c.args);
      const t = typeof value;
      out.push({ ok: true, value: t === 'number' || t === 'string' || t === 'boolean' || value === undefined || value === null ? value : `!${t}` });
    } catch (e) {
      out.push({ ok: false, error: errMsg(e) });
    }
  }
  return out;
}
