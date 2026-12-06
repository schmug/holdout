// Copied from holdout-spike/eval-loader/src/evaluator.ts (2026-10-03) — the evaluator spike. Upstream:
// ../../../../eval-loader/src/evaluator.ts. Keep in sync by hand.
//
// Hardening changes (docs/hardening.md), not upstream: `sealed` inputs (holdout runs) return counts
// only. The harness already omits names and messages; summarize()/failed() drop every remaining
// free-text field (errors, warnings, diagnostics, samples) as a second layer.

// Reusable evaluator: judge an attempt by running its JS + test files (visible and hidden) inside a
// Dynamic Worker created through a Worker Loader binding. No network, no bindings, bounded output.
//
//   import { evaluate } from "./evaluator";
//   const result = await evaluate(env.LOADER, { files, tests, hiddenTests, timeoutMs: 5000 });
//
// Module resolution: Worker Loader resolves relative/absolute specifiers against module NAMES as
// paths ("test/a.test.js" importing "../src/math.js" -> "src/math.js"), so repo paths are used as
// module names verbatim and no import rewriting is needed.

import { HARNESS_MAIN_MODULE, HARNESS_VERSION, TEST_API_MODULE, harnessModules, type HarnessConfig } from "./harness";

export interface EvaluateInput {
  /** The attempt's repo files (path -> source). .js/.mjs (ESM), .cjs and .json become modules; other files are skipped. */
  files: Record<string, string>;
  /** Visible test files to run (path -> source). Trusted: they override any same-path file from the attempt. */
  tests: Record<string, string>;
  /** Hidden test files (never shown to the agent). Same semantics as `tests`; counted separately. */
  hiddenTests?: Record<string, string>;
  /** Wall-clock budget for the whole evaluation, in ms (default 10000). */
  timeoutMs?: number;
  /** Budget per async test and per test-file import inside the isolate (default min(2000, timeoutMs)).
   *  The whole-evaluation `timeoutMs` deadline still applies on top. */
  testTimeoutMs?: number;
  /** CPU-time limit per invocation (getEntrypoint limits.cpuMs). Enforced in production only (default 2000). */
  cpuMs?: number;
  /** Isolate reuse: false/absent = fresh isolate (LOADER.load); true = LOADER.get(<content hash>); string = LOADER.get(<that id>). */
  cache?: boolean | string;
  /** Expected test ids ("file::name"), e.g. recorded from a reference run. Tests that did not run count as failed. */
  expect?: string[];
  /** Replace hidden-test names/messages with placeholders (use for agent-facing feedback). */
  redactHidden?: boolean;
  /** Include the per-test list with timings. */
  includeTests?: boolean;
  /** Holdout runs: the result carries counts only (no names, messages, errors or warnings). */
  sealed?: boolean;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  maxFailures?: number;
  maxMessageChars?: number;
  maxTests?: number;
}

export interface Failure {
  file: string;
  name: string;
  message: string;
  hidden: boolean;
  ms?: number;
}

export interface Counts {
  total: number;
  passed: number;
  failed: number;
}

export interface EvaluateResult extends Counts {
  /** true iff the evaluation completed, at least one test ran, nothing failed, and integrity checks passed. */
  ok: boolean;
  failures: Failure[];
  durationMs: number;
  loadMs: number;
  runMs: number;
  error?: string;
  phase?: "input" | "load" | "run" | "timeout" | "integrity";
  visible: Counts;
  hidden: Counts;
  files?: Record<string, Counts & { importError?: string; assertions?: number }>;
  failuresOmitted?: number;
  missing?: number;
  diagnostics?: { file: string; name: string; message: string }[];
  tests?: { file: string; name: string; ok: boolean; ms: number }[];
  integrity?: {
    rejectedRegistrations: number;
    rejectedSamples: { caller: string; name: string }[];
    overflow: number;
    canaryFailures: string[];
    tamperSignals: string[];
  };
  suspicious?: boolean;
  cache: { mode: "load" | "get"; id?: string };
  harness: string;
  warnings?: string[];
}

export class InputError extends Error {
  override name = "InputError";
}

const DEFAULTS = {
  timeoutMs: 10_000,
  testTimeoutMs: 2_000,
  cpuMs: 2_000,
  compatibilityDate: "2026-09-30",
  maxFailures: 50,
  maxMessageChars: 500,
  maxTests: 2_000,
  maxDiagnostics: 50,
  maxOutputBytes: 1 << 20, // harness JSON larger than this is rejected
  maxSourceBytes: 8 << 20, // total module source accepted per evaluation
  maxFiles: 2_000,
};

const MODULE_EXT = /\.(m?js|cjs|json)$/;
const ENTRY_EXT = /\.m?js$/;
const HIDDEN_PLACEHOLDER = "<hidden>";

type ModuleValue = string | { js: string } | { cjs: string } | { json: unknown };

interface Built {
  modules: Record<string, ModuleValue>;
  testFiles: string[];
  hiddenFiles: Set<string>;
  warnings: string[];
}

interface HarnessReport extends Counts {
  harness: string;
  failures: { file: string; name: string; message: string; ms: number }[];
  failuresOmitted: number;
  files: Record<string, Counts & { importError?: string; assertions?: number }>;
  diagnostics: { file: string; name: string; message: string }[];
  rejectedRegistrations: number;
  rejectedSamples: { caller: string; name: string }[];
  overflow: number;
  canaryFailures: string[];
  tamperSignals: string[];
  internalRunMs: number;
  tests?: { file: string; name: string; ok: boolean; ms: number }[];
}

// ---------------------------------------------------------------------------------------------

export async function evaluate(loader: WorkerLoader, input: EvaluateInput): Promise<EvaluateResult> {
  const r = await evaluateRaw(loader, input);
  return input && typeof input === "object" && input.sealed ? sealResult(r) : r;
}

/** Counts only: drop every free-text field of a holdout result (second layer behind the harness). */
export function sealResult(r: EvaluateResult): EvaluateResult {
  const files: EvaluateResult["files"] = {};
  for (const [f, c] of Object.entries(r.files ?? {})) {
    files[f] = { total: c.total, passed: c.passed, failed: c.failed, ...(c.assertions !== undefined ? { assertions: c.assertions } : {}), ...(c.importError ? { importError: "import failed" } : {}) };
  }
  const out: EvaluateResult = {
    ok: r.ok, total: r.total, passed: r.passed, failed: r.failed,
    failures: r.failures.map((f) => ({ file: f.file, name: "", message: "", hidden: f.hidden })),
    durationMs: r.durationMs, loadMs: r.loadMs, runMs: r.runMs,
    visible: r.visible, hidden: r.hidden, files, cache: r.cache, harness: r.harness,
  };
  if (r.phase) {
    out.phase = r.phase;
    out.error = `sealed: ${r.phase} failed`;
  }
  if (r.integrity) {
    out.integrity = {
      rejectedRegistrations: r.integrity.rejectedRegistrations, rejectedSamples: [], overflow: r.integrity.overflow,
      canaryFailures: r.integrity.canaryFailures.length ? ["canary"] : [], tamperSignals: r.integrity.tamperSignals.length ? ["tamper"] : [],
    };
  }
  if (r.suspicious) out.suspicious = true;
  if (r.missing) out.missing = r.missing;
  return out;
}

async function evaluateRaw(loader: WorkerLoader, input: EvaluateInput): Promise<EvaluateResult> {
  const t0 = Date.now();
  if (!input || typeof input !== "object" || Array.isArray(input)) return failed(t0, "input", "body must be an object", { mode: "load" });
  const timeoutMs = clampInt(input.timeoutMs, 100, 120_000, DEFAULTS.timeoutMs);
  const testTimeoutMs = clampInt(input.testTimeoutMs, 10, 120_000, Math.min(DEFAULTS.testTimeoutMs, timeoutMs));
  const cpuMs = clampInt(input.cpuMs, 1, 300_000, DEFAULTS.cpuMs);
  const compatibilityDate = input.compatibilityDate ?? DEFAULTS.compatibilityDate;
  const compatibilityFlags = input.compatibilityFlags ?? [];

  let built: Built;
  try {
    built = buildModules(input, {
      testFiles: [],
      trustedFiles: [],
      testTimeoutMs,
      importTimeoutMs: testTimeoutMs,
      maxTests: clampInt(input.maxTests, 1, 100_000, DEFAULTS.maxTests),
      maxFailures: clampInt(input.maxFailures, 0, 10_000, DEFAULTS.maxFailures),
      maxMessageChars: clampInt(input.maxMessageChars, 40, 100_000, DEFAULTS.maxMessageChars),
      maxDiagnostics: DEFAULTS.maxDiagnostics,
      includeTests: Boolean(input.includeTests || input.expect),
      sealed: Boolean(input.sealed),
    });
  } catch (e) {
    return failed(t0, "input", e instanceof Error ? e.message : String(e), { mode: "load" });
  }

  let id: string | undefined;
  if (input.cache === true) id = await contentId(built.modules, compatibilityDate, compatibilityFlags);
  else if (typeof input.cache === "string" && input.cache) id = input.cache;
  const cache = id ? { mode: "get" as const, id } : { mode: "load" as const };

  const code: WorkerLoaderWorkerCode = {
    compatibilityDate,
    compatibilityFlags,
    mainModule: HARNESS_MAIN_MODULE,
    modules: built.modules,
    globalOutbound: null, // fetch()/connect() throw inside the attempt
    env: {}, // the attempt sees no bindings and none of the parent's env
  };

  const deadline = t0 + timeoutMs;
  const abort = new AbortController();
  let loadMs = 0;
  let runMs = 0;
  let phase: "load" | "run" = "load";
  try {
    const stub = id ? loader.get(id, async () => code) : loader.load(code);
    const entry = stub.getEntrypoint(undefined, { limits: { cpuMs } });

    // 1) ping: forces isolate creation + module compile + harness main evaluation
    const tl = Date.now();
    const ping = await withDeadline(entry.fetch("http://holdout.eval/__ping", { signal: abort.signal }), deadline, abort);
    await withDeadline(ping.text(), deadline, abort);
    loadMs = Date.now() - tl;

    // 2) run: imports test files (and through them the attempt), runs every test
    phase = "run";
    const tr = Date.now();
    const res = await withDeadline(entry.fetch("http://holdout.eval/run", { method: "POST", signal: abort.signal }), deadline, abort);
    const text = await withDeadline(readCapped(res, DEFAULTS.maxOutputBytes), deadline, abort);
    runMs = Date.now() - tr;
    if (res.status !== 200) throw new Error(`harness returned HTTP ${res.status}: ${text.slice(0, 300)}`);
    const report = parseReport(text);
    return summarize(report, built, input, { t0, loadMs, runMs, cache });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const isTimeout = e instanceof DeadlineError;
    const res = failed(t0, isTimeout ? "timeout" : phase, isTimeout ? `evaluation exceeded ${timeoutMs}ms wall-clock budget (${phase} phase)` : clip(msg, 2_000), cache);
    res.loadMs = loadMs;
    res.runMs = phase === "run" ? Date.now() - t0 - loadMs : 0;
    if (built.warnings.length) res.warnings = built.warnings;
    return res;
  }
}

/** Evaluate many inputs with bounded concurrency. Production allows only 4 Dynamic Workers in flight per
 *  Worker request (10 per Durable Object), so the default concurrency is 4. */
export async function evaluateMany(loader: WorkerLoader, inputs: EvaluateInput[], opts: { concurrency?: number } = {}): Promise<EvaluateResult[]> {
  const concurrency = clampInt(opts.concurrency, 1, 64, 4);
  const results: EvaluateResult[] = new Array(inputs.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
    while (next < inputs.length) {
      const i = next++;
      results[i] = await evaluate(loader, inputs[i]);
    }
  });
  await Promise.all(lanes);
  return results;
}

/** Test ids as used by `expect`. */
export function testId(file: string, name: string): string {
  return `${file}::${name}`;
}

// ---------------------------------------------------------------------------------------------

function buildModules(input: EvaluateInput, cfg: HarnessConfig): Built {
  const files = asSourceMap(input.files ?? {}, "files");
  const tests = asSourceMap(input.tests ?? {}, "tests");
  const hiddenTests = asSourceMap(input.hiddenTests ?? {}, "hiddenTests");
  const total = Object.keys(files).length + Object.keys(tests).length + Object.keys(hiddenTests).length;
  if (total > DEFAULTS.maxFiles) throw new InputError(`too many files (${total} > ${DEFAULTS.maxFiles})`);

  const modules: Record<string, ModuleValue> = {};
  const warnings: string[] = [];
  let bytes = 0;
  let skipped = 0;

  for (const [raw, src] of Object.entries(files)) {
    const path = normPath(raw);
    if (isReserved(path)) {
      warnings.push(`ignored attempt file with reserved name: ${path}`);
      continue;
    }
    if (!MODULE_EXT.test(path)) {
      skipped++;
      continue;
    }
    bytes += src.length;
    try {
      modules[path] = toModule(path, src);
    } catch (e) {
      // the attempt's fault, not the caller's: leave it out (an import of it then fails as a test failure)
      warnings.push(`skipped attempt file ${path}: ${e instanceof Error ? e.message : e}`);
    }
  }

  const visible: string[] = [];
  const hidden: string[] = [];
  for (const [group, list, map] of [["tests", visible, tests], ["hiddenTests", hidden, hiddenTests]] as const) {
    for (const [raw, src] of Object.entries(map)) {
      const path = normPath(raw);
      if (isReserved(path)) throw new InputError(`${group}: reserved module name ${path}`);
      if (!MODULE_EXT.test(path)) throw new InputError(`${group}: ${path} is not a .js/.mjs/.cjs/.json module`);
      if (group === "hiddenTests" && visible.includes(path)) throw new InputError(`hiddenTests: ${path} collides with a visible test`);
      if (path in modules && !visible.includes(path)) warnings.push(`trusted test file overrides attempt file: ${path}`);
      bytes += src.length;
      modules[path] = toModule(path, src);
      list.push(path);
    }
  }
  if (bytes > DEFAULTS.maxSourceBytes) throw new InputError(`sources too large (${bytes} > ${DEFAULTS.maxSourceBytes} bytes)`);
  const testFiles = [...visible.sort(), ...hidden.sort()].filter((p) => ENTRY_EXT.test(p));
  if (testFiles.length === 0) throw new InputError("no test files (.js/.mjs) in tests/hiddenTests");
  if (skipped) warnings.push(`skipped ${skipped} non-module file(s)`);

  const harnessCfg: HarnessConfig = { ...cfg, testFiles, trustedFiles: [...visible, ...hidden] };
  Object.assign(modules, harnessModules(harnessCfg));
  return { modules, testFiles, hiddenFiles: new Set(hidden), warnings };
}

function toModule(path: string, src: string): ModuleValue {
  if (path.endsWith(".js")) return src; // a plain string with a .js name is an ES module
  if (path.endsWith(".mjs")) return { js: src }; // non-.js names need an explicit type
  if (path.endsWith(".cjs")) return { cjs: src };
  try {
    return { json: JSON.parse(src) };
  } catch {
    throw new InputError(`invalid JSON in ${path}`);
  }
}

function normPath(raw: string): string {
  const parts = raw.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (parts.length === 0) throw new InputError(`empty path: ${JSON.stringify(raw)}`);
  if (parts.includes("..")) throw new InputError(`path escapes the repo root: ${raw}`);
  return parts.join("/");
}

function isReserved(path: string): boolean {
  return path === TEST_API_MODULE || path === HARNESS_MAIN_MODULE || path.startsWith("__holdout/") || path.includes(":");
}

function asSourceMap(v: unknown, name: string): Record<string, string> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new InputError(`${name} must be an object of path -> source`);
  for (const [k, s] of Object.entries(v)) {
    if (typeof s !== "string") throw new InputError(`${name}[${JSON.stringify(k)}] must be a string`);
  }
  return v as Record<string, string>;
}

function parseReport(text: string): HarnessReport {
  let r: HarnessReport;
  try {
    r = JSON.parse(text);
  } catch {
    throw new Error(`malformed harness output: ${clip(text, 200)}`);
  }
  const nums = [r?.total, r?.passed, r?.failed, r?.rejectedRegistrations, r?.overflow];
  if (!nums.every((n) => Number.isInteger(n) && n >= 0) || r.total !== r.passed + r.failed || !Array.isArray(r.failures)) {
    throw new Error("harness output failed validation");
  }
  return r;
}

function summarize(
  r: HarnessReport,
  built: Built,
  input: EvaluateInput,
  t: { t0: number; loadMs: number; runMs: number; cache: EvaluateResult["cache"] },
): EvaluateResult {
  const isHidden = (f: string) => built.hiddenFiles.has(f);
  const visible: Counts = { total: 0, passed: 0, failed: 0 };
  const hidden: Counts = { total: 0, passed: 0, failed: 0 };
  for (const [file, s] of Object.entries(r.files ?? {})) {
    const c = isHidden(file) ? hidden : visible;
    c.total += s.total;
    c.passed += s.passed;
    c.failed += s.failed;
  }
  let failures: Failure[] = r.failures.map((f) => ({ ...f, hidden: isHidden(f.file) }));

  // Manifest: expected tests that never ran (e.g. their file failed to import) count as failures.
  // With a manifest, a file's "<import>" pseudo-failure stays in `failures` for its message but is not
  // counted, because the tests it would have registered are counted individually as missing.
  let missing = 0;
  if (input.expect?.length && r.tests) {
    for (const [file, s] of Object.entries(r.files ?? {})) {
      if (!s.importError) continue;
      const c = isHidden(file) ? hidden : visible;
      c.total--;
      c.failed--;
    }
    const seen = new Set(r.tests.map((x) => testId(x.file, x.name)));
    for (const id of input.expect) {
      if (seen.has(id)) continue;
      missing++;
      const file = id.slice(0, id.indexOf("::"));
      const c = isHidden(file) ? hidden : visible;
      c.total++;
      c.failed++;
      failures.push({ file, name: id.slice(id.indexOf("::") + 2), message: "expected test did not run", hidden: isHidden(file) });
    }
  }
  const total = visible.total + hidden.total;
  const failedN = visible.failed + hidden.failed;
  const passed = visible.passed + hidden.passed;

  const integrity = {
    rejectedRegistrations: r.rejectedRegistrations,
    rejectedSamples: r.rejectedSamples ?? [],
    overflow: r.overflow,
    canaryFailures: r.canaryFailures ?? [],
    tamperSignals: r.tamperSignals ?? [],
  };
  const integrityProblems = [
    integrity.rejectedRegistrations ? `${integrity.rejectedRegistrations} test registration(s) from untrusted (attempt) code` : "",
    integrity.overflow ? `${integrity.overflow} test(s) over the maxTests limit` : "",
    integrity.canaryFailures.length ? `assertion canaries failed: ${integrity.canaryFailures.join(", ")}` : "",
  ].filter(Boolean);

  let files: EvaluateResult["files"] = r.files;
  let diagnostics = r.diagnostics;
  let tests = r.tests;
  if (input.redactHidden) {
    let k = 0;
    failures = failures.map((f) => (f.hidden ? { file: HIDDEN_PLACEHOLDER, name: `${HIDDEN_PLACEHOLDER} #${++k}`, message: "<redacted>", hidden: true } : f));
    files = Object.fromEntries(Object.entries(r.files ?? {}).filter(([f]) => !isHidden(f)));
    diagnostics = diagnostics?.filter((d) => !isHidden(d.file));
    tests = tests?.filter((x) => !isHidden(x.file));
  }

  const result: EvaluateResult = {
    ok: integrityProblems.length === 0 && total > 0 && failedN === 0,
    total,
    passed,
    failed: failedN,
    failures,
    durationMs: Date.now() - t.t0,
    loadMs: t.loadMs,
    runMs: t.runMs,
    visible,
    hidden,
    files,
    cache: t.cache,
    harness: r.harness ?? HARNESS_VERSION,
  };
  if (integrityProblems.length) {
    result.error = `integrity: ${integrityProblems.join("; ")}`;
    result.phase = "integrity";
  }
  if (r.failuresOmitted) result.failuresOmitted = r.failuresOmitted;
  if (missing) result.missing = missing;
  if (diagnostics?.length) result.diagnostics = diagnostics;
  if (input.includeTests && tests) result.tests = tests;
  if (integrityProblems.length || integrity.tamperSignals.length) result.integrity = integrity;
  if (integrity.tamperSignals.length) result.suspicious = true;
  if (built.warnings.length) result.warnings = built.warnings;
  return result;
}

function failed(t0: number, phase: NonNullable<EvaluateResult["phase"]>, error: string, cache: EvaluateResult["cache"]): EvaluateResult {
  const zero = () => ({ total: 0, passed: 0, failed: 0 });
  return {
    ok: false,
    total: 0,
    passed: 0,
    failed: 0,
    failures: [],
    durationMs: Date.now() - t0,
    loadMs: 0,
    runMs: 0,
    error,
    phase,
    visible: zero(),
    hidden: zero(),
    cache,
    harness: HARNESS_VERSION,
  };
}

class DeadlineError extends Error {
  override name = "DeadlineError";
}

/** Race a promise against an absolute deadline; on expiry abort the in-flight call into the isolate.
 *  (Works for async stalls. A synchronous CPU hog blocks the thread, so locally even this timer
 *  cannot fire; in production limits.cpuMs terminates the hog instead.) */
async function withDeadline<T>(p: Promise<T>, deadline: number, abort: AbortController): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) {
    abort.abort();
    throw new DeadlineError("deadline passed");
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new DeadlineError("deadline passed"));
    }, left);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** Read a response body with a hard byte cap (defense in depth against huge harness output). */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) {
      await reader.cancel();
      throw new Error(`harness output exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function contentId(modules: Record<string, ModuleValue>, date: string, flags: string[]): Promise<string> {
  const entries = Object.keys(modules)
    .sort()
    .map((k) => [k, modules[k]]);
  const bytes = new TextEncoder().encode(JSON.stringify([HARNESS_VERSION, date, flags, entries]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "holdout-eval-" + Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : dflt;
  return Math.min(hi, Math.max(lo, n));
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}... [+${s.length - n} chars]`;
}
