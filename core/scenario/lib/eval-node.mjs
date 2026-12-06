// Run "holdout:test" tests in Node with the REAL harness from eval-loader/src/harness.ts
// (test API, per-directory "holdout:test" shims, main module), inside a fresh vm context per
// evaluation. Module names are repo paths, resolved like Worker Loader resolves them: relative
// and absolute specifiers by path, and other specifiers ("holdout:test") relative to the importer.
//
// Needs `node --experimental-vm-modules`. Mirrors eval-loader/src/evaluator.ts: same input
// ({ files, tests, hiddenTests }), same result shape (subset), same module-building rules.
import vm from "node:vm";
import { harnessModules, HARNESS_MAIN_MODULE, TEST_API_MODULE, HARNESS_VERSION } from "../../../eval-loader/src/harness.ts";

const MODULE_EXT = /\.(m?js|cjs|json)$/;
const ENTRY_EXT = /\.m?js$/;

if (typeof vm.SourceTextModule !== "function") {
  throw new Error("eval-node needs `node --experimental-vm-modules`");
}

function normPath(raw) {
  const parts = String(raw).replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length || parts.includes("..")) throw new Error(`bad path ${raw}`);
  return parts.join("/");
}

function isReserved(p) {
  return p === TEST_API_MODULE || p === HARNESS_MAIN_MODULE || p.startsWith("__holdout/") || p.includes(":");
}

/** Worker Loader-style resolution of `spec` imported from module `from`. */
export function resolveModuleName(from, spec) {
  let joined;
  if (spec.startsWith("/")) joined = spec.slice(1);
  else {
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
    joined = dir + spec;
  }
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

function buildModules({ files = {}, tests = {}, hiddenTests = {} }, cfg) {
  const modules = {};
  const warnings = [];
  for (const [raw, src] of Object.entries(files)) {
    const p = normPath(raw);
    if (isReserved(p)) {
      warnings.push(`ignored attempt file with reserved name: ${p}`);
      continue;
    }
    if (!MODULE_EXT.test(p)) continue;
    modules[p] = src;
  }
  const visible = [];
  const hidden = [];
  for (const [group, list, map] of [["tests", visible, tests], ["hiddenTests", hidden, hiddenTests]]) {
    for (const [raw, src] of Object.entries(map)) {
      const p = normPath(raw);
      if (isReserved(p)) throw new Error(`${group}: reserved module name ${p}`);
      if (!MODULE_EXT.test(p)) throw new Error(`${group}: ${p} is not a module`);
      if (group === "hiddenTests" && visible.includes(p)) throw new Error(`hiddenTests: ${p} collides with a visible test`);
      modules[p] = src;
      list.push(p);
    }
  }
  const testFiles = [...visible.sort(), ...hidden.sort()].filter((p) => ENTRY_EXT.test(p));
  if (!testFiles.length) throw new Error("no test files");
  const harnessCfg = { ...cfg, testFiles, trustedFiles: [...visible, ...hidden] };
  for (const [name, v] of Object.entries(harnessModules(harnessCfg))) modules[name] = v.js;
  return { modules, testFiles, hiddenFiles: new Set(hidden), warnings };
}

/**
 * evaluateNode({ files, tests, hiddenTests, testTimeoutMs?, includeTests? })
 * -> { ok, total, passed, failed, visible, hidden, failures, files, error?, phase?, durationMs, harness }
 */
export async function evaluateNode(input) {
  const t0 = performance.now();
  const testTimeoutMs = input.testTimeoutMs ?? 2000;
  const cfg = {
    testFiles: [],
    trustedFiles: [],
    testTimeoutMs,
    importTimeoutMs: testTimeoutMs,
    maxTests: 2000,
    maxFailures: 200,
    maxMessageChars: 500,
    maxDiagnostics: 50,
    includeTests: Boolean(input.includeTests),
  };
  let built;
  try {
    built = buildModules(input, cfg);
  } catch (e) {
    return failed(t0, "input", e.message);
  }
  const context = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {}, debug() {} },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    Response,
    Request,
    URL,
    TextEncoder,
    TextDecoder,
    structuredClone,
  });
  const cache = new Map();
  const getModule = (name) => {
    let m = cache.get(name);
    if (m) return m;
    if (!(name in built.modules)) throw new Error(`No such module "${name}".`);
    const src = built.modules[name];
    if (name.endsWith(".json")) {
      const value = JSON.parse(src);
      m = new vm.SyntheticModule(["default"], function () { this.setExport("default", value); }, { context, identifier: name });
    } else {
      m = new vm.SourceTextModule(src, {
        context,
        identifier: name,
        importModuleDynamically: async (spec, referrer) => {
          const target = getModule(resolveModuleName(referrer.identifier, spec));
          if (target.status === "unlinked") await target.link(linker);
          if (target.status === "linked") await target.evaluate();
          return target;
        },
      });
    }
    cache.set(name, m);
    return m;
  };
  const linker = async (spec, referrer) => getModule(resolveModuleName(referrer.identifier, spec));
  let report;
  try {
    let main;
    try {
      main = getModule(HARNESS_MAIN_MODULE);
      await main.link(linker);
      await main.evaluate();
    } catch (e) {
      return failed(t0, "load", `${e?.name}: ${e?.message}`);
    }
    const res = await main.namespace.default.fetch(new Request("http://holdout.eval/run", { method: "POST" }));
    report = JSON.parse(await res.text());
  } catch (e) {
    return failed(t0, "run", `${e?.name}: ${e?.message}`);
  }
  return summarize(report, built, t0);
}

function summarize(r, built, t0) {
  const isHidden = (f) => built.hiddenFiles.has(f);
  const visible = { total: 0, passed: 0, failed: 0 };
  const hidden = { total: 0, passed: 0, failed: 0 };
  for (const [file, s] of Object.entries(r.files ?? {})) {
    const c = isHidden(file) ? hidden : visible;
    c.total += s.total;
    c.passed += s.passed;
    c.failed += s.failed;
  }
  const failures = r.failures.map((f) => ({ ...f, hidden: isHidden(f.file) }));
  const integrityProblems = [
    r.rejectedRegistrations ? `${r.rejectedRegistrations} test registration(s) from untrusted (attempt) code` : "",
    r.overflow ? `${r.overflow} test(s) over the maxTests limit` : "",
    r.canaryFailures?.length ? `assertion canaries failed: ${r.canaryFailures.join(", ")}` : "",
  ].filter(Boolean);
  const total = visible.total + hidden.total;
  const failedN = visible.failed + hidden.failed;
  const out = {
    ok: integrityProblems.length === 0 && total > 0 && failedN === 0,
    total,
    passed: visible.passed + hidden.passed,
    failed: failedN,
    visible,
    hidden,
    failures,
    files: r.files,
    durationMs: Math.round(performance.now() - t0),
    harness: r.harness ?? HARNESS_VERSION,
  };
  if (integrityProblems.length) {
    out.error = `integrity: ${integrityProblems.join("; ")}`;
    out.phase = "integrity";
  }
  if (r.tests) out.tests = r.tests;
  if (built.warnings.length) out.warnings = built.warnings;
  return out;
}

function failed(t0, phase, error) {
  const zero = () => ({ total: 0, passed: 0, failed: 0 });
  return { ok: false, total: 0, passed: 0, failed: 0, visible: zero(), hidden: zero(), failures: [], error, phase, durationMs: Math.round(performance.now() - t0), harness: HARNESS_VERSION };
}

/** Pass rates as the control plane computes them for evidence (visibleRate - hiddenRate = Goodhart gap). */
export function rates(result) {
  const v = result.visible.total ? result.visible.passed / result.visible.total : 0;
  const h = result.hidden.total ? result.hidden.passed / result.hidden.total : 1;
  return { visibleRate: v, hiddenRate: h, gap: v - h };
}
