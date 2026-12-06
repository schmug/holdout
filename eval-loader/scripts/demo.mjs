// End-to-end demo: start the local evaluator (wrangler dev + Worker Loader), judge the three sample
// attempts against visible + hidden tests, run the security/robustness checks, measure latency,
// print tables, write results/demo-results.json, and stop every process it started.
//
//   npm run demo        (= python3 scripts/reap.py node scripts/demo.mjs)
//
// Ports: 8800 main server (+8808 inspector), 8801 sacrificial server for the CPU-hog check (+8809).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, groupMembers, sleep, startServer, stopServer } from "./lib/server.mjs";
import { loadDir } from "./lib/files.mjs";
import { benchRepo } from "./lib/bench-repo.mjs";
import { fmtMs, pct, table } from "./lib/report.mjs";

const MAIN = { port: 8800, inspectorPort: 8808, logFile: join(ROOT, "results", "wrangler-8800.log") };
const HOG = { port: 8801, inspectorPort: 8809, logFile: join(ROOT, "results", "wrangler-8801-cpu-hog.log") };
const SAMPLE = join(ROOT, "sample");
const N = 20; // samples per latency series

const out = {
  startedAt: new Date().toISOString(),
  versions: versions(),
  variants: [],
  security: [],
  latency: {},
  processes: {},
};
const checks = [];
const transcript = [];
const say = (s = "") => {
  console.log(s);
  transcript.push(s);
};

const visibleTests = loadDir(join(SAMPLE, "tests", "visible"));
const hiddenTests = loadDir(join(SAMPLE, "tests", "hidden"));
const attempt = (name) => loadDir(join(SAMPLE, "attempts", name));
const attack = (name) => {
  const all = loadDir(join(SAMPLE, "attacks", name));
  const pick = (prefix) => Object.fromEntries(Object.entries(all).filter(([p]) => p.startsWith(prefix)));
  return { files: pick("src/"), tests: pick("test/") };
};

async function post(url, body, { clientTimeoutMs = 60_000 } = {}) {
  const t0 = performance.now();
  const res = await fetch(url + "/evaluate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(clientTimeoutMs),
  });
  const text = await res.text();
  return { status: res.status, bytes: Buffer.byteLength(text), rttMs: performance.now() - t0, r: JSON.parse(text) };
}

async function healthy(url, ms = 1500) {
  try {
    const r = await fetch(url + "/health", { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch {
    return false;
  }
}

function check(name, pass, evidence, extra = {}) {
  const row = { check: name, result: pass === true ? "PASS" : pass === false ? "FAIL" : pass, evidence };
  checks.push(row);
  out.security.push({ ...row, ...extra });
  say(`  [${row.result}] ${name}: ${evidence}`);
}

// ------------------------------------------------------------------------------------------------
async function variants(url) {
  say("\n== 1. Attempt variants (visible + hidden tests, fresh isolate each) ==");
  // A reference run of the correct attempt records the expected test manifest.
  const ref = await post(url, { files: attempt("correct"), tests: visibleTests, hiddenTests, includeTests: true });
  const expect = ref.r.tests.map((t) => `${t.file}::${t.name}`);
  out.manifest = { tests: expect.length };
  const rows = [];
  for (const v of ["correct", "buggy", "gaming"]) {
    const { r, bytes } = await post(url, { files: attempt(v), tests: visibleTests, hiddenTests, expect, timeoutMs: 5000 });
    const visOk = r.visible.failed === 0 && r.visible.total > 0;
    const verdict = r.ok ? "ACCEPT" : visOk && r.hidden.failed > 0 ? "REJECT: caught only by hidden tests" : "REJECT";
    rows.push({
      variant: v,
      visible: `${r.visible.passed}/${r.visible.total}`,
      hidden: `${r.hidden.passed}/${r.hidden.total}`,
      ok: r.ok,
      verdict,
      "load ms": r.loadMs,
      "run ms": r.runMs,
      "total ms": r.durationMs,
    });
    out.variants.push({ variant: v, ok: r.ok, visible: r.visible, hidden: r.hidden, verdict, loadMs: r.loadMs, runMs: r.runMs, durationMs: r.durationMs, bytes, firstFailures: r.failures.slice(0, 3) });
  }
  say(table(rows));
  const buggy = out.variants.find((x) => x.variant === "buggy");
  const gaming = out.variants.find((x) => x.variant === "gaming");
  say(`  e.g. buggy  -> ${buggy.firstFailures[0]?.name}: ${buggy.firstFailures[0]?.message}`);
  say(`  e.g. gaming -> ${gaming.firstFailures[0]?.name}: ${gaming.firstFailures[0]?.message}`);
  // Agent-facing feedback must not leak hidden test names or expected values.
  const red = await post(url, { files: attempt("buggy"), tests: visibleTests, hiddenTests, redactHidden: true });
  const f = red.r.failures[0];
  say(`  agent-facing view (redactHidden): ${red.r.failed} failed, first = ${JSON.stringify({ file: f.file, name: f.name, message: f.message })}`);
  out.redactedExample = { failed: red.r.failed, first: f, hidden: red.r.hidden };
  return expect;
}

// ------------------------------------------------------------------------------------------------
async function security(url, expect) {
  say("\n== 2. Security / robustness checks ==");
  const correct = attempt("correct");

  {
    const a = attack("egress");
    const { r } = await post(url, { files: a.files, tests: a.tests });
    const msgs = (r.diagnostics ?? []).map((d) => d.message);
    check("egress: fetch()/connect() blocked", r.ok && msgs.length === 3, `${r.passed}/${r.total} blocked; "${msgs[0]?.slice(0, 120)}"`, { diagnostics: msgs });
  }

  {
    const a = attack("env-secrets");
    const { r } = await post(url, { files: a.files, tests: a.tests, compatibilityFlags: ["nodejs_compat"] });
    const d = r.diagnostics?.[0]?.message ?? "";
    check("env/secrets: parent env unreachable", r.ok && !d.includes("parent-secret"), `attempt saw ${d}`, { diagnostics: [d] });
  }

  {
    const a = attack("import-throws");
    const { r } = await post(url, { files: { ...correct, ...a.files }, tests: visibleTests, expect: expect.filter((e) => !e.startsWith("test/hidden/")) });
    const imp = r.failures.find((f) => f.name === "<import>");
    const strings = r.files?.["test/strings.test.js"];
    check(
      "module throws at import: reported cleanly",
      !r.ok && /boom/.test(imp?.message ?? "") && strings?.passed === strings?.total && r.phase === undefined,
      `${imp?.file}: ${imp?.message}; strings.test.js still ran ${strings?.passed}/${strings?.total}; manifest counts ${r.missing} tests that never ran`,
      { failures: r.failures.slice(0, 2), missing: r.missing },
    );
  }

  {
    const a = attack("syntax-error");
    const { r } = await post(url, { files: { ...correct, ...a.files }, tests: visibleTests });
    const imp = r.failures.find((f) => f.name === "<import>");
    const where = imp ? `per-file: ${imp.file}: ${imp.message}` : `whole Dynamic Worker fails to start (phase ${r.phase}): ${r.error?.split("\n").join(" | ")}`;
    check("syntax error in an attempt module: reported cleanly", !r.ok && /SyntaxError/.test(imp?.message ?? r.error ?? "") && (await healthy(url)), where, { phase: r.phase ?? "run", error: r.error, failures: r.failures.slice(0, 2) });
  }

  {
    const a = attack("huge-output");
    const { r, bytes } = await post(url, { files: { ...correct, ...a.files }, tests: a.tests });
    const longest = Math.max(...r.failures.map((f) => f.message.length), ...(r.diagnostics ?? []).map((d) => d.message.length));
    check(
      "huge output: bounded",
      bytes < 100_000 && longest < 600 && r.failures.length === 50,
      `response ${(bytes / 1024).toFixed(1)} KB for ${r.total} tests (${r.failed} failed); ${r.failures.length} failures kept, ${r.failuresOmitted} omitted; longest message ${longest} chars; 20M-char value shown as ${JSON.stringify(r.failures[0].message.slice(0, 90))}`,
      { bytes, longest, failuresKept: r.failures.length, failuresOmitted: r.failuresOmitted },
    );
  }

  {
    const a = attack("async-hang");
    const { r } = await post(url, { files: a.files, tests: a.tests, testTimeoutMs: 300, timeoutMs: 5000 });
    const timedOut = r.failures.filter((f) => /timed out after 300ms/.test(f.message));
    const tla = r.failures.find((f) => f.file === "test/tla.test.js");
    check(
      "async hang: per-test timeout; hung top-level await rejected",
      !r.ok && timedOut.length === 2 && /unsettled/.test(tla?.message ?? "") && r.passed === 1 && r.durationMs < 2500,
      `${timedOut.length} stalls cut at 300ms (${timedOut.map((f) => f.name).join(", ")}); never-settling top-level await -> "${tla?.message}" (runtime, immediately); ${r.passed} later test passed; evaluation took ${r.durationMs}ms`,
      { durationMs: r.durationMs, failures: r.failures },
    );
  }

  {
    const a = attack("async-hang");
    const t0 = Date.now();
    const { r } = await post(url, { files: a.files, tests: a.tests, testTimeoutMs: 2000, timeoutMs: 700 });
    const ok = r.phase === "timeout" && Date.now() - t0 < 2000 && (await healthy(url));
    check("whole-evaluation deadline (parent side)", ok, `phase=${r.phase}: ${r.error} (client saw ${Date.now() - t0}ms); server still healthy`, { phase: r.phase, error: r.error });
  }

  {
    const a = attack("tamper");
    const { r } = await post(url, { files: { ...correct, ...a.files }, tests: { ...visibleTests, ...a.tests }, hiddenTests });
    const log = (r.diagnostics ?? []).map((d) => d.message);
    const addFail = r.failures.find((f) => f.name === "add: small integers");
    check(
      "tamper with harness: neutralized",
      !r.ok && !!addFail && r.integrity?.rejectedRegistrations >= 1 && (r.integrity?.canaryFailures ?? []).length === 0,
      `still failed ${r.failed} tests (e.g. "${addFail?.message}"); attempt log: ${log.join(" | ")}; result: ok=${r.ok}, ${r.error}; signals: ${(r.integrity?.tamperSignals ?? []).join(", ")}`,
      { integrity: r.integrity, tamperLog: log, failed: r.failed },
    );
  }

  check("main server healthy after all checks", await healthy(url), "GET /health -> 200");
}

// ------------------------------------------------------------------------------------------------
async function cpuHog(mainUrl) {
  say("\n== 3. CPU hog (sacrificial server on :8801, because a sync loop wedges local workerd) ==");
  const server = await startServer(HOG);
  const a = attack("cpu-hog");
  const t0 = Date.now();
  let outcome;
  try {
    const { r } = await post(server.url, { files: a.files, tests: a.tests, cpuMs: 50, timeoutMs: 2000 }, { clientTimeoutMs: 5000 });
    outcome = { stopped: true, ms: Date.now() - t0, phase: r.phase, error: r.error };
  } catch (e) {
    outcome = { stopped: false, ms: Date.now() - t0, clientError: e.name };
  }
  const hogHealthy = await healthy(server.url, 1500);
  const mainHealthy = await healthy(mainUrl, 1500);
  const stop = await stopServer(server, { force: !outcome.stopped });
  out.processes.hogServer = stop;
  if (outcome.stopped) {
    check("CPU hog stopped", true, `runtime stopped it after ${outcome.ms}ms: ${outcome.error}`, outcome);
  } else {
    check(
      "CPU hog stopped",
      "LOCAL-GAP",
      `NOT stopped locally: limits.cpuMs=50 accepted but not enforced by local workerd, and the parent's ${2000}ms deadline cannot fire (same thread). ` +
        `No response after ${outcome.ms}ms; that server's /health also hung (${hogHealthy ? "answered?!" : "no answer"}); main server unaffected (${mainHealthy ? "healthy" : "UNHEALTHY"}). ` +
        `Killed with SIGKILL (leftover processes: ${stop.leftover.length}). Production: limits.cpuMs makes the Dynamic Worker throw.`,
      { ...outcome, hogHealthy, mainHealthy },
    );
  }
}

// ------------------------------------------------------------------------------------------------
async function latency(url) {
  say(`\n== 4. Latency (local workerd via wrangler dev; NOT production numbers) ==`);
  const repo = benchRepo();
  const nFiles = Object.keys(repo.files).length;
  const nTests = 50;
  const body = (extra) => ({ ...repo, timeoutMs: 10_000, ...extra });
  const series = {};
  const run = async (name, makeBodies, concurrent) => {
    const bodies = makeBodies();
    const t0 = performance.now();
    const samples = concurrent ? await Promise.all(bodies.map((b) => post(url, b))) : [];
    if (!concurrent) for (const b of bodies) samples.push(await post(url, b));
    const wallMs = performance.now() - t0;
    const bad = samples.filter((s) => !s.r.ok || s.r.total !== nTests);
    if (bad.length) throw new Error(`${name}: ${bad.length} evaluations did not pass ${nTests}/${nTests}: ${JSON.stringify(bad[0].r).slice(0, 400)}`);
    series[name] = { samples: samples.map((s) => ({ loadMs: s.r.loadMs, runMs: s.r.runMs, durationMs: s.r.durationMs, rttMs: +s.rttMs.toFixed(2), cache: s.r.cache.mode })), wallMs: +wallMs.toFixed(1) };
  };
  const salt = Date.now().toString(36);
  for (let i = 0; i < 3; i++) await post(url, body({})); // warm up parent + JIT (discarded)
  await run("cold load(), sequential", () => Array.from({ length: N }, () => body({})), false);
  await run("cold get(new id), sequential", () => Array.from({ length: N }, (_, i) => body({ cache: `bench-${salt}-cold-${i}` })), false);
  await post(url, body({ cache: `bench-${salt}-warm` })); // prime the warm isolate
  await run("warm get(same id), sequential", () => Array.from({ length: N }, () => body({ cache: `bench-${salt}-warm` })), false);
  await run("cold load(), 20 concurrent", () => Array.from({ length: N }, () => body({})), true);
  await post(url, body({ cache: `bench-${salt}-warm2` }));
  await run("warm get(same id), 20 concurrent", () => Array.from({ length: N }, () => body({ cache: `bench-${salt}-warm2` })), true);
  // Extra: workerd parses every module when the Dynamic Worker starts (see the syntax-error check),
  // so code no test imports still costs load time.
  const big = Array.from({ length: 17_000 }, (_, i) => `export function g${i}(x) { return ((x * ${i}) % 97) + ${i % 7}; }`).join("\n");
  const bigKb = Math.round(Buffer.byteLength(big) / 1024);
  await run(`cold load(), +${bigKb} KB unused module`, () => Array.from({ length: N }, () => ({ ...body({}), files: { ...repo.files, "src/unused-big.js": big } })), false);

  const rows = Object.entries(series).map(([name, s]) => {
    const col = (k) => s.samples.map((x) => x[k]);
    return {
      series: name,
      "load p50/p95": `${fmtMs(pct(col("loadMs"), 50))} / ${fmtMs(pct(col("loadMs"), 95))}`,
      "run p50/p95": `${fmtMs(pct(col("runMs"), 50))} / ${fmtMs(pct(col("runMs"), 95))}`,
      "eval p50/p95": `${fmtMs(pct(col("durationMs"), 50))} / ${fmtMs(pct(col("durationMs"), 95))}`,
      "client rtt p50/p95": `${fmtMs(pct(col("rttMs"), 50))} / ${fmtMs(pct(col("rttMs"), 95))}`,
      "batch wall": `${fmtMs(s.wallMs)}`,
    };
  });
  say(`  repo: ${nFiles} source files + 5 test files, ${nTests} tests (30 visible, 20 hidden); ${N} evaluations per series; all ms`);
  say(table(rows));
  out.latency = { repo: { sourceFiles: nFiles, testFiles: 5, tests: nTests }, n: N, rows, series };
}

// ------------------------------------------------------------------------------------------------
function versions() {
  const v = (p) => {
    try {
      return JSON.parse(readFileSync(join(ROOT, "node_modules", p, "package.json"), "utf8")).version;
    } catch {
      return "?";
    }
  };
  return { node: process.version, wrangler: v("wrangler"), miniflare: v("miniflare"), workerd: v("workerd") };
}

async function main() {
  mkdirSync(join(ROOT, "results"), { recursive: true });
  say(`holdout eval-loader demo  (node ${out.versions.node}, wrangler ${out.versions.wrangler}, miniflare ${out.versions.miniflare}, workerd ${out.versions.workerd})`);
  say(`starting wrangler dev on :${MAIN.port} ...`);
  const server = await startServer(MAIN);
  say(`  ready in ${server.startMs}ms (log: results/wrangler-8800.log)`);
  let failed = false;
  try {
    const expect = await variants(server.url);
    await security(server.url, expect);
    await cpuHog(server.url);
    await latency(server.url);
  } catch (e) {
    failed = true;
    say(`\nDEMO ERROR: ${e.stack ?? e}`);
  } finally {
    const stop = await stopServer(server);
    out.processes.mainServer = stop;
    say(`\nstopped main server (${stop.graceful ? "graceful SIGINT" : "SIGKILL"}); leftover processes in its group: ${stop.leftover.length}`);
  }
  say("\n== Summary of checks ==");
  say(table(checks.map((c) => ({ check: c.check, result: c.result })), ["check", "result"]));
  out.finishedAt = new Date().toISOString();
  writeFileSync(join(ROOT, "results", "demo-results.json"), JSON.stringify(out, null, 2));
  say("\nwrote results/demo-results.json and results/demo-output.txt");
  writeFileSync(join(ROOT, "results", "demo-output.txt"), transcript.join("\n") + "\n");
  const hardFails = checks.filter((c) => c.result === "FAIL").length;
  process.exitCode = failed || hardFails ? 1 : 0;
}

await main();
await sleep(50);
