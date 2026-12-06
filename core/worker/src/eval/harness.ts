// Copied from holdout-spike/eval-loader/src/harness.ts (2026-10-03) — the evaluator spike. Upstream:
// ../../../../eval-loader/src/harness.ts. Keep in sync by hand.
//
// Hardening changes (docs/hardening.md), not upstream:
//   - `sealed` mode for holdout runs: the report carries per-file counts only (no test names, no
//     failure or import-error messages, no diagnostics, no samples of rejected registrations), so
//     nothing textual about hidden tests ever leaves the isolate.
//   - per-file `assertions`: assertion calls made directly by trusted test files while a test runs
//     (calls from attempt code are not counted), so the platform can compare how much a test file
//     checks before and after an attempt edited it (REVIEW #5).

// The test harness that runs INSIDE the Dynamic Worker, as injected modules:
//
//   "__holdout/test.js"  the test API: { test, assert }. It is evaluated first (before any attempt
//                     code), captures the builtins it relies on, freezes its API, and hands the
//                     test registry to the main module exactly once (__claim).
//   "<dir>/holdout:test" one re-export shim per test directory. Test files write
//                     `import { test, assert } from "holdout:test"`, and Worker Loader resolves that
//                     specifier RELATIVE to the importing module ("test/a.test.js" -> "test/holdout:test"),
//                     so a shim per directory makes the bare-looking specifier work without
//                     rewriting test sources.
//   "__holdout/main.js"  the Dynamic Worker's main module. Claims the registry, then on each request
//                     dynamically imports every test file (which import the attempt's code), runs all
//                     registered tests and returns JSON from its fetch handler.
//
// The sources are plain strings (String.raw, no backticks or dollar-brace inside) so the evaluator can
// ship them in WorkerCode.modules without a build step.
//
// Tamper resistance is best-effort (same-isolate code can always try to interfere):
//   - API objects frozen; registry handed out once; builtins captured before attempt code runs
//   - Error.prepareStackTrace / Error.stackTraceLimit locked so stack-based caller checks can't be
//     forged (side effect: code under test can no longer assign either property)
//   - test() only accepts registrations whose direct caller is a trusted test file (not attempt code)
//   - canaries re-check that assertions still fail when they must; watched globals are diffed

export const HARNESS_VERSION = "holdout-harness/0.2.0";
export const TEST_API_MODULE = "__holdout/test.js";
export const TEST_API_SPECIFIER = "holdout:test";
export const HARNESS_MAIN_MODULE = "__holdout/main.js";

export interface HarnessConfig {
  /** Module names of test files to import, in order. */
  testFiles: string[];
  /** Module names allowed to call test() (test files and their trusted helpers). */
  trustedFiles: string[];
  testTimeoutMs: number;
  importTimeoutMs: number;
  maxTests: number;
  maxFailures: number;
  maxMessageChars: number;
  maxDiagnostics: number;
  includeTests: boolean;
  /** holdout runs: report counts only (no names, messages, diagnostics or samples) */
  sealed?: boolean;
}

const TEST_API_SOURCE = String.raw`
// ---------- captured builtins (this module evaluates before any attempt code) ----------
const G = globalThis;
const RApply = Reflect.apply;
const OFreeze = Object.freeze;
const OKeys = Object.keys;
const OIs = Object.is;
const OGetProto = Object.getPrototypeOf;
const ODefine = Object.defineProperty;
const OHasOwn = Object.hasOwn;
const AIsArray = Array.isArray;
const APush = Array.prototype.push;
const AJoin = Array.prototype.join;
const SSlice = String.prototype.slice;
const SSplit = String.prototype.split;
const SEndsWith = String.prototype.endsWith;
const SLastIndexOf = String.prototype.lastIndexOf;
const RETest = RegExp.prototype.test;
const JStringify = JSON.stringify;
const PerfNow = performance.now;
const Perf = performance;
const PromiseCtor = Promise;
const PromiseResolve = Promise.resolve;
const PromiseThen = Promise.prototype.then;
const SetTimeout = setTimeout;
const ClearTimeout = clearTimeout;
const ErrorCtor = Error;
const TypeErrorCtor = TypeError;
const StringCtor = String;
const ResponseCtor = Response;
const DateCtor = Date;
const DateGetTime = Date.prototype.getTime;
const RegExpCtor = RegExp;
const MapCtor = Map;
const SetCtor = Set;
const MapHas = Map.prototype.has;
const MapGet = Map.prototype.get;
const MapForEach = Map.prototype.forEach;
const SetHas = Set.prototype.has;
const SetForEach = Set.prototype.forEach;

const push = (a, v) => { RApply(APush, a, [v]); };
const now = () => RApply(PerfNow, Perf, []);
const sliceStr = (s, a, b) => RApply(SSlice, s, [a, b]);

// Lock the stack-trace hooks so attempt code can't forge the caller check below.
const TAMPER_NOTES = [];
for (const [k, v] of [["prepareStackTrace", undefined], ["stackTraceLimit", 16]]) {
  try { ODefine(ErrorCtor, k, { value: v, writable: false, configurable: false, enumerable: false }); }
  catch (e) { push(TAMPER_NOTES, "could not lock Error." + k); }
}

// Globals whose identity we re-check after the run (reported as tamper signals).
const WATCH = [
  ["JSON.stringify", () => JSON.stringify], ["JSON.parse", () => JSON.parse],
  ["Object.is", () => Object.is], ["Object.keys", () => Object.keys],
  ["Object.freeze", () => Object.freeze], ["Reflect.apply", () => Reflect.apply],
  ["Function.prototype.call", () => Function.prototype.call],
  ["Function.prototype.apply", () => Function.prototype.apply],
  ["Array.prototype.push", () => Array.prototype.push],
  ["Promise", () => G.Promise], ["Promise.prototype.then", () => Promise.prototype.then],
  ["Response", () => G.Response], ["setTimeout", () => G.setTimeout],
];
const SNAPSHOT = [];
for (let i = 0; i < WATCH.length; i++) push(SNAPSHOT, WATCH[i][1]());

// ---------- bounded formatting ----------
let MAX_MSG = 500;
function clip(s, n) {
  s = StringCtor(s);
  return s.length <= n ? s : sliceStr(s, 0, n) + "... [+" + (s.length - n) + " chars]";
}
function fmt(v, budget, depth) {
  if (budget === undefined) budget = 120;
  if (depth === undefined) depth = 0;
  try {
    const t = typeof v;
    if (t === "string") {
      const head = v.length > budget ? sliceStr(v, 0, budget) : v;
      return JStringify(head) + (v.length > budget ? "... [+" + (v.length - budget) + " chars, length " + v.length + "]" : "");
    }
    if (t === "number" || t === "boolean" || t === "undefined" || t === "bigint") return StringCtor(v) + (t === "bigint" ? "n" : "");
    if (t === "symbol") return "Symbol()";
    if (t === "function") return "[Function " + (typeof v.name === "string" && v.name ? clip(v.name, 40) : "anonymous") + "]";
    if (v === null) return "null";
    if (depth > 2) return AIsArray(v) ? "[Array]" : "[Object]";
    if (v instanceof ErrorCtor) return "[" + clip(v.name, 40) + ": " + clip(v.message, budget) + "]";
    if (v instanceof DateCtor) return "Date(" + RApply(DateGetTime, v, []) + ")";
    if (v instanceof RegExpCtor) return "/" + clip(v.source, budget) + "/" + v.flags;
    if (v instanceof MapCtor) return "Map(" + v.size + ")";
    if (v instanceof SetCtor) return "Set(" + v.size + ")";
    const parts = [];
    let used = 0;
    if (AIsArray(v)) {
      const n = v.length;
      for (let i = 0; i < n && i < 10 && used < budget; i++) { const s = fmt(v[i], 40, depth + 1); used += s.length; push(parts, s); }
      let out = "[" + RApply(AJoin, parts, [", "]);
      if (parts.length < n) out += ", ... (" + n + " items)";
      return out + "]";
    }
    const ks = OKeys(v);
    for (let i = 0; i < ks.length && i < 10 && used < budget; i++) {
      const s = clip(ks[i], 40) + ": " + fmt(v[ks[i]], 40, depth + 1); used += s.length; push(parts, s);
    }
    let out = "{" + RApply(AJoin, parts, [", "]);
    if (parts.length < ks.length) out += ", ... (" + ks.length + " keys)";
    return out + "}";
  } catch (e) {
    return "[unformattable]";
  }
}
function errText(e) {
  try {
    if (e !== null && typeof e === "object") {
      const name = typeof e.name === "string" ? e.name : "Error";
      const msg = typeof e.message === "string" ? e.message : fmt(e);
      return clip(name + ": " + msg, MAX_MSG);
    }
    return clip("thrown non-error value: " + fmt(e), MAX_MSG);
  } catch (x) {
    return "unformattable thrown value";
  }
}

// ---------- assertions ----------
class AssertionError extends ErrorCtor {
  constructor(message) { super(message); this.name = "AssertionError"; }
}
function fail(message) { throw new AssertionError(message === undefined ? "failed" : clip(message, MAX_MSG)); }
function ok(value, message) { if (!value) fail(message || ("expected truthy value, got " + fmt(value))); }
function equal(actual, expected, message) {
  if (!OIs(actual, expected)) fail(message || ("expected " + fmt(expected) + ", got " + fmt(actual)));
}
function notEqual(actual, expected, message) {
  if (OIs(actual, expected)) fail(message || ("expected value other than " + fmt(expected)));
}
function deq(a, b, depth) {
  if (OIs(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (depth > 64) throw new AssertionError("deepEqual: structure too deep (or cyclic)");
  if (OGetProto(a) !== OGetProto(b)) return false;
  if (AIsArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deq(a[i], b[i], depth + 1)) return false;
    return true;
  }
  if (a instanceof DateCtor) return RApply(DateGetTime, a, []) === RApply(DateGetTime, b, []);
  if (a instanceof RegExpCtor) return a.source === b.source && a.flags === b.flags;
  if (a instanceof MapCtor) {
    if (a.size !== b.size) return false;
    let same = true;
    RApply(MapForEach, a, [(v, k) => { if (same && (!RApply(MapHas, b, [k]) || !deq(v, RApply(MapGet, b, [k]), depth + 1))) same = false; }]);
    return same;
  }
  if (a instanceof SetCtor) {
    if (a.size !== b.size) return false;
    let same = true;
    RApply(SetForEach, a, [(v) => { if (same && !RApply(SetHas, b, [v])) same = false; }]);
    return same;
  }
  const ka = OKeys(a), kb = OKeys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (!OHasOwn(b, k) || !deq(a[k], b[k], depth + 1)) return false;
  }
  return true;
}
function deepEqual(actual, expected, message) {
  if (!deq(actual, expected, 0)) fail(message || ("expected deep-equal to " + fmt(expected) + ", got " + fmt(actual)));
}
function notDeepEqual(actual, expected, message) {
  if (deq(actual, expected, 0)) fail(message || ("expected not deep-equal to " + fmt(expected)));
}
function checkThrown(err, expected, message) {
  if (expected === undefined) return;
  if (expected instanceof RegExpCtor) {
    const text = err !== null && typeof err === "object" && typeof err.message === "string" ? err.message : StringCtor(err);
    if (!RApply(RETest, expected, [text])) fail(message || ("thrown " + errText(err) + " does not match /" + expected.source + "/"));
    return;
  }
  if (typeof expected === "function") {
    if (expected.prototype !== undefined && (expected === ErrorCtor || expected.prototype instanceof ErrorCtor)) {
      if (!(err instanceof expected)) fail(message || ("expected thrown " + (expected.name || "error class") + ", got " + errText(err)));
      return;
    }
    if (expected(err) !== true) fail(message || ("thrown " + errText(err) + " failed validation"));
    return;
  }
  if (expected !== null && typeof expected === "object") {
    const ks = OKeys(expected);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i], want = expected[k], got = err === null || err === undefined ? undefined : err[k];
      const good = want instanceof RegExpCtor ? (typeof got === "string" && RApply(RETest, want, [got])) : OIs(got, want);
      if (!good) fail(message || ("thrown error ." + k + " = " + fmt(got) + ", expected " + fmt(want)));
    }
  }
}
function throws(fn, expected, message) {
  if (typeof expected === "string") { message = expected; expected = undefined; }
  let threw = false, err;
  try { fn(); } catch (e) { threw = true; err = e; }
  if (!threw) fail(message || "expected function to throw");
  checkThrown(err, expected, message);
}
async function rejects(promiseOrFn, expected, message) {
  if (typeof expected === "string") { message = expected; expected = undefined; }
  let threw = false, err;
  try { await (typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn); } catch (e) { threw = true; err = e; }
  if (!threw) fail(message || "expected promise to reject");
  checkThrown(err, expected, message);
}
function match(str, re, message) {
  if (typeof str !== "string" || !RApply(RETest, re, [str])) fail(message || ("expected " + fmt(str) + " to match /" + re.source + "/"));
}

// Assertion accounting: a call counts toward the running test's file only when the calling module
// is a trusted test file (assertions made by attempt code are not counted).
function tick() {
  const r = S.running;
  if (r === null) return;
  const caller = callerModule();
  if (caller !== null && RApply(MapHas, S.trusted, [caller])) r.asserts++;
}
function counted(fn) {
  return function () { tick(); return RApply(fn, undefined, arguments); };
}
const cOk = counted(ok), cEqual = counted(equal), cNotEqual = counted(notEqual), cDeepEqual = counted(deepEqual);
const cNotDeepEqual = counted(notDeepEqual), cThrows = counted(throws), cRejects = counted(rejects), cMatch = counted(match), cFail = counted(fail);

export const assert = OFreeze({
  ok: cOk, equal: cEqual, notEqual: cNotEqual, deepEqual: cDeepEqual, notDeepEqual: cNotDeepEqual, throws: cThrows, rejects: cRejects, match: cMatch, fail: cFail,
  strictEqual: cEqual, notStrictEqual: cNotEqual, deepStrictEqual: cDeepEqual, notDeepStrictEqual: cNotDeepEqual,
});
export default assert;

// ---------- registry ----------
const S = {
  claimed: false, cfg: null, tests: [], current: null, trusted: null,
  importErrors: [], rejected: 0, rejectedSamples: [], overflow: 0, running: null,
};

// Which module called test()? The first stack frame outside this module is the registering
// module. Stack hooks are locked above, so attempt code can't forge this.
function callerModule() {
  let stack;
  try { stack = new ErrorCtor().stack; } catch (e) { return null; }
  if (typeof stack !== "string") return null;
  const lines = RApply(SSplit, stack, ["\n"]);
  for (let i = 1; i < lines.length; i++) {
    let line = lines[i];
    if (RApply(SEndsWith, line, [")"])) line = sliceStr(line, RApply(SLastIndexOf, line, ["("]) + 1, line.length - 1);
    else { const at = RApply(SLastIndexOf, line, ["at "]); if (at < 0) continue; line = sliceStr(line, at + 3); }
    // strip ":line:col"
    let cut = RApply(SLastIndexOf, line, [":"]);
    if (cut > 0) { line = sliceStr(line, 0, cut); cut = RApply(SLastIndexOf, line, [":"]); if (cut > 0) line = sliceStr(line, 0, cut); }
    if (line === "` + TEST_API_MODULE + String.raw`") continue;
    return line;
  }
  return null;
}

export function test(name, fn) {
  if (typeof fn !== "function") throw new TypeErrorCtor("test(name, fn): fn must be a function");
  if (S.current === null) throw new ErrorCtor("test() may only be called while a test file is being loaded");
  const caller = callerModule();
  if (caller === null || !RApply(MapHas, S.trusted, [caller])) {
    S.rejected++;
    if (!S.cfg.sealed && S.rejectedSamples.length < 5) push(S.rejectedSamples, { caller: clip(caller === null ? "<unknown>" : caller, 120), name: clip(name, 120) });
    throw new ErrorCtor("test() registration rejected: caller is not a trusted test file");
  }
  if (S.tests.length >= S.cfg.maxTests) { S.overflow++; return; }
  push(S.tests, { file: S.current, name: clip(name, 200), fn });
}
OFreeze(test);

// ---------- runner ----------
// Only async work can be bounded from inside the isolate; a synchronous CPU hog never yields
// (production: WorkerCode limits.cpuMs; local workerd: not enforced).
function withTimeout(p, ms, what) {
  return new PromiseCtor((resolve, reject) => {
    const timer = RApply(SetTimeout, G, [() => reject(new ErrorCtor(what + " timed out after " + ms + "ms")), ms]);
    RApply(PromiseThen, RApply(PromiseResolve, PromiseCtor, [p]), [
      (v) => { RApply(ClearTimeout, G, [timer]); resolve(v); },
      (e) => { RApply(ClearTimeout, G, [timer]); reject(e); },
    ]);
  });
}

async function loadAll(importer) {
  const files = S.cfg.testFiles;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    S.current = f;
    try { await withTimeout(importer(f), S.cfg.importTimeoutMs, "import of " + f); }
    catch (e) { push(S.importErrors, { file: f, message: errText(e) }); }
    finally { S.current = null; }
  }
}

function canaries() {
  const bad = [];
  const mustThrow = [
    ["ok", () => ok(false)], ["equal", () => equal(1, 2)],
    ["deepEqual", () => deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })],
    ["throws", () => throws(() => {})], ["fail", () => fail("canary")],
  ];
  for (let i = 0; i < mustThrow.length; i++) {
    let threw = false;
    try { mustThrow[i][1](); } catch (e) { threw = e instanceof AssertionError; }
    if (!threw) push(bad, mustThrow[i][0] + " no longer fails");
  }
  const mustPass = [["deepEqual", () => deepEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })], ["equal", () => equal(NaN, NaN)]];
  for (let i = 0; i < mustPass.length; i++) {
    try { mustPass[i][1](); } catch (e) { push(bad, mustPass[i][0] + " no longer passes"); }
  }
  return bad;
}

function tamperSignals() {
  const out = [];
  for (let i = 0; i < WATCH.length; i++) {
    let cur;
    try { cur = WATCH[i][1](); } catch (e) { cur = undefined; }
    if (!OIs(cur, SNAPSHOT[i])) push(out, WATCH[i][0] + " was modified");
  }
  for (let i = 0; i < TAMPER_NOTES.length; i++) push(out, TAMPER_NOTES[i]);
  return out;
}

async function runAll() {
  const cfg = S.cfg;
  const t0 = now();
  const failures = [], diagnostics = [], perTest = [], files = {};
  let passed = 0, failed = 0, failuresOmitted = 0;
  const sealed = cfg.sealed === true;
  const fileStat = (f) => { if (!OHasOwn(files, f)) files[f] = { total: 0, passed: 0, failed: 0, assertions: 0 }; return files[f]; };
  for (let i = 0; i < cfg.testFiles.length; i++) fileStat(cfg.testFiles[i]);
  for (let i = 0; i < S.importErrors.length; i++) {
    const ie = S.importErrors[i];
    const st = fileStat(ie.file);
    if (sealed) st.importError = "import failed";
    else st.importError = ie.message;
    st.total++; st.failed++; failed++;
    if (sealed) continue;
    if (failures.length < cfg.maxFailures) push(failures, { file: ie.file, name: "<import>", message: ie.message, ms: 0 });
    else failuresOmitted++;
  }
  for (let i = 0; i < S.tests.length; i++) {
    const t = S.tests[i];
    const st = fileStat(t.file);
    const ctx = OFreeze({
      name: t.name,
      diagnostic: (m) => {
        if (!sealed && diagnostics.length < cfg.maxDiagnostics) push(diagnostics, { file: t.file, name: t.name, message: clip(m, MAX_MSG) });
      },
    });
    const start = now();
    let err = null, threw = false;
    const run = { asserts: 0 };
    S.running = run;
    try {
      const r = RApply(t.fn, undefined, [ctx]);
      if (r !== null && (typeof r === "object" || typeof r === "function") && typeof r.then === "function") {
        await withTimeout(r, cfg.testTimeoutMs, "test");
      }
    } catch (e) { threw = true; err = e; }
    S.running = null;
    st.assertions += run.asserts;
    const ms = +(now() - start).toFixed(3);
    st.total++;
    if (threw) {
      st.failed++; failed++;
      if (sealed) { /* counts only */ }
      else if (failures.length < cfg.maxFailures) push(failures, { file: t.file, name: t.name, message: errText(err), ms });
      else failuresOmitted++;
    } else { st.passed++; passed++; }
    if (cfg.includeTests && !sealed) push(perTest, { file: t.file, name: t.name, ok: !threw, ms });
  }
  const out = {
    harness: "` + HARNESS_VERSION + String.raw`",
    total: passed + failed, passed, failed, failures, failuresOmitted, files, diagnostics,
    rejectedRegistrations: S.rejected, rejectedSamples: S.rejectedSamples, overflow: S.overflow,
    canaryFailures: canaries(), tamperSignals: tamperSignals(),
    internalRunMs: +(now() - t0).toFixed(3),
  };
  if (cfg.includeTests) out.tests = perTest;
  return out;
}

let chain = RApply(PromiseResolve, PromiseCtor, [undefined]);
let loaded = null;

export function __claim(cfg, importer) {
  if (S.claimed) return null;
  S.claimed = true;
  S.cfg = cfg;
  MAX_MSG = cfg.maxMessageChars;
  S.trusted = new MapCtor();
  for (let i = 0; i < cfg.trustedFiles.length; i++) S.trusted.set(cfg.trustedFiles[i], true);
  return OFreeze({
    async handle(request) {
      if (RApply(SEndsWith, request.url, ["/__ping"])) return new ResponseCtor("pong");
      // Runs are serialized per isolate: LOADER.get() may route concurrent requests to one isolate.
      const prev = chain;
      let release;
      chain = new PromiseCtor((r) => { release = r; });
      try {
        await prev;
        if (loaded === null) loaded = loadAll(importer);
        await loaded;
        const out = await runAll();
        return new ResponseCtor(JStringify(out), { headers: { "content-type": "application/json" } });
      } finally {
        release();
      }
    },
  });
}
`;

function mainSource(cfg: HarnessConfig): string {
  // Config is embedded as a JSON literal so the isolate is self-contained (and the get() cache key covers it).
  return [
    `import { __claim } from "./test.js";`,
    `const R = __claim(${JSON.stringify(cfg)}, (f) => import("/" + f));`,
    `export default { fetch(request) { return R.handle(request); } };`,
    ``,
  ].join("\n");
}

export function harnessModules(cfg: HarnessConfig): Record<string, { js: string }> {
  const mods: Record<string, { js: string }> = {
    [TEST_API_MODULE]: { js: TEST_API_SOURCE },
    [HARNESS_MAIN_MODULE]: { js: mainSource(cfg) },
  };
  const shim = `export * from "/${TEST_API_MODULE}";\nexport { default } from "/${TEST_API_MODULE}";\n`;
  for (const f of cfg.trustedFiles) {
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/") + 1) : "";
    mods[dir + TEST_API_SPECIFIER] = { js: shim };
  }
  return mods;
}
