// Turning repo snapshots + intents into evaluator inputs, and evaluator results into evidence.
//
//   splitTree()        attempt tree -> source files / repo tests / .holdout files
//   buildSuite()       one evaluation over a tree with the tests of N intents (+ repo tests),
//                      with collision-free mounting and a map back from test file to intent
//   scopedRepoTests()  repo tests whose import closure touches a changed module
//   evidenceFrom()     the evidence record (DESIGN.md) and the redacted agent feedback
//
// Hardening (REVIEW #4, #15; docs/hardening.md): every suite runs as TWO Dynamic Workers.
//   visible  source + repo tests + the intents' visible tests + postconditions; failure text from
//            this run may reach agents.
//   holdout  source modules only (no test files of any kind, no .holdout/) + the hidden tests,
//            mounted under a fresh random directory per evaluation, in a sealed run: the isolate
//            returns per-file counts only, and nothing else of it is kept.
import { evaluate, type EvaluateInput, type EvaluateResult } from "./evaluator";
import { HARNESS_VERSION } from "./harness";
import { randomHex, Semaphore, sha256Hex } from "../lib/util";

export type Files = Record<string, string>;

export const HOLDOUT_DIR = ".holdout/";

export function isTestPath(p: string): boolean {
  return /\.m?js$/.test(p) && (p.startsWith("test/") || /\.test\.m?js$/.test(p));
}

/** A test entry file (registers tests when imported), as opposed to a helper module under test/. */
export function isTestEntry(p: string): boolean {
  return /\.test\.m?js$/.test(p);
}

export function isModulePath(p: string): boolean {
  return /\.(m?js|cjs|json)$/.test(p);
}

export interface SplitTree {
  /** source modules and other files, minus tests and .holdout/ */
  src: Files;
  /** repo tests (test/**, *.test.js) */
  repoTests: Files;
  meta: Record<string, unknown> | null;
  recipe: string | null;
  post: string | null;
}

export function splitTree(tree: Files): SplitTree {
  const src: Files = {};
  const repoTests: Files = {};
  for (const [p, s] of Object.entries(tree)) {
    if (p.startsWith(HOLDOUT_DIR)) continue;
    if (isTestPath(p)) repoTests[p] = s;
    else src[p] = s;
  }
  let meta: Record<string, unknown> | null = null;
  try {
    meta = tree[".holdout/meta.json"] ? JSON.parse(tree[".holdout/meta.json"]) : null;
  } catch {
    meta = null;
  }
  return { src, repoTests, meta, recipe: tree[".holdout/recipe.mjs"] ?? null, post: tree[".holdout/post.test.js"] ?? null };
}

export function withoutHoldout(tree: Files): Files {
  const out: Files = {};
  for (const [p, s] of Object.entries(tree)) if (!p.startsWith(HOLDOUT_DIR)) out[p] = s;
  return out;
}

/** Number of test() registrations in a set of test files (static count; used for repoTestsDelta). */
export function countTests(tests: Files): number {
  let n = 0;
  for (const s of Object.values(tests)) n += (s.match(/(^|[^.\w$])test\s*\(/g) ?? []).length;
  return n;
}

export function diffStats(before: Files, after: Files): { files: number; added: number; removed: number; paths: string[] } {
  const paths = new Set([...Object.keys(before), ...Object.keys(after)]);
  let files = 0, added = 0, removed = 0;
  const changed: string[] = [];
  for (const p of paths) {
    const a = before[p], b = after[p];
    if (a === b) continue;
    files++;
    changed.push(p);
    const count = (s: string | undefined) => {
      const m = new Map<string, number>();
      if (s === undefined) return m;
      for (const l of s.split("\n")) m.set(l, (m.get(l) ?? 0) + 1);
      return m;
    };
    const ma = count(a), mb = count(b);
    for (const [l, n] of mb) added += Math.max(0, n - (ma.get(l) ?? 0));
    for (const [l, n] of ma) removed += Math.max(0, n - (mb.get(l) ?? 0));
  }
  return { files, added, removed, paths: changed.sort() };
}

export function changedPaths(before: Files, after: Files): string[] {
  const out: string[] = [];
  for (const p of new Set([...Object.keys(before), ...Object.keys(after)])) if (before[p] !== after[p]) out.push(p);
  return out.sort();
}

// ---------------------------------------------------------------------------------------------
// import graph and scoped tests

const IMPORT_RE = /(?:import|export)\s[^'"`;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;

export function resolveSpecifier(from: string, spec: string): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = spec.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") base.pop();
    else base.push(part);
  }
  return base.join("/");
}

export function importsOf(path: string, src: string): string[] {
  const out: string[] = [];
  IMPORT_RE.lastIndex = 0;
  for (let m; (m = IMPORT_RE.exec(src)); ) {
    const spec = m[1] ?? m[2] ?? m[3];
    const r = spec ? resolveSpecifier(path, spec) : null;
    if (r) out.push(r);
  }
  return out;
}

/** Repo tests minus integration tests: what an attempt is judged on (integration tests are full-check only). */
export function unitRepoTests(tree: Files): Files {
  const out: Files = {};
  for (const [p, s] of Object.entries(tree)) if (!p.startsWith(HOLDOUT_DIR) && isTestPath(p) && !isIntegrationTest(p)) out[p] = s;
  return out;
}

/** Integration tests run only in stage 2 (full checks), never in the scoped fast checks. */
export function isIntegrationTest(p: string): boolean {
  return /(^|\/)integration[^/]*\.test\.m?js$/.test(p) || p.includes("/integration/");
}

/**
 * Scoped repo tests for stage 1 ("tests for the modules the change touches"): test/<m>.test.js for
 * every changed src/<m>.js, plus changed test files; never integration tests (stage 2 runs those).
 * Same convention as core/scenario's scopedTests().
 */
export function scopedRepoTests(tree: Files, changed: string[]): Files {
  const out: Files = {};
  for (const p of changed) {
    let t: string | null = null;
    const m = /^src\/(.+)\.m?js$/.exec(p);
    if (m) t = `test/${m[1]}.test.js`;
    else if (isTestPath(p) && !p.startsWith(HOLDOUT_DIR)) t = p;
    if (t && !isIntegrationTest(t) && tree[t] !== undefined) out[t] = tree[t];
  }
  return out;
}

/**
 * Stage-1 checks for a landing: the scoped tests (naming convention) plus every unit test whose
 * import closure reaches a changed module, never integration tests (stage 2 runs those). A change
 * that breaks a module importing it (a rename landing after a new caller) is caught here instead
 * of reaching live and failing every attempt evaluated on it until the batch bisects it out.
 */
export function impactedRepoTests(tree: Files, changed: string[]): Files {
  const out: Files = { ...scopedRepoTests(tree, changed) };
  for (const [p, s] of Object.entries(dependentRepoTests(tree, changed))) if (!isIntegrationTest(p)) out[p] = s;
  return out;
}

/** Repo tests whose transitive import closure touches a changed module (impactedRepoTests uses it). */
export function dependentRepoTests(tree: Files, changed: string[]): Files {
  const changedSet = new Set(changed);
  const graph = new Map<string, string[]>();
  for (const [p, s] of Object.entries(tree)) if (/\.m?js$/.test(p)) graph.set(p, importsOf(p, s));
  const memo = new Map<string, boolean>();
  const touches = (p: string, seen: Set<string>): boolean => {
    if (memo.has(p)) return memo.get(p)!;
    if (changedSet.has(p)) return true;
    if (seen.has(p)) return false;
    seen.add(p);
    const r = (graph.get(p) ?? []).some((d) => touches(d, seen));
    memo.set(p, r);
    return r;
  };
  const out: Files = {};
  for (const [p, s] of Object.entries(tree)) {
    if (p.startsWith(HOLDOUT_DIR) || !isTestPath(p)) continue;
    if (touches(p, new Set())) out[p] = s;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// suites: one evaluation, tests from several intents, mapped back

export interface IntentTests {
  intentId: string;
  /** short tag used to make mounted paths unique */
  tag: string;
  visible: Files;
  hidden: Files;
  post?: string | null;
}

export interface Suite {
  /** the visible run: source + repo tests + visible tests + postconditions (its failure text may reach agents) */
  input: EvaluateInput;
  /** the holdout run (null when no intent has hidden tests): source modules + hidden tests, sealed */
  holdout: EvaluateInput | null;
  /** mounted test path (visible run, or holdout mount path) -> owner ("repo" or intentId) and kind */
  owners: Map<string, { owner: string; kind: "repo" | "visible" | "hidden" | "post" }>;
  /** holdout mount paths (random per evaluation) */
  hiddenPaths: string[];
  /** hidden tests by owner and ORIGINAL path, for the canonical inputs hash (never sent anywhere) */
  hiddenCanonical: [string, string, string][];
}

function tagged(path: string, tag: string): string {
  const m = /^(.*?)(\.test)?(\.m?js)$/.exec(path);
  if (!m) return path;
  return `${m[1]}.${tag}${m[2] ?? ""}${m[3]}`;
}

/**
 * Mount one intent's hidden tests under a fresh random name (REVIEW #15: the old mount paths were
 * derived from the public intent tag and could be squatted or probed). The last component of
 * their common directory gets a random suffix (test/hidden/x.test.js -> test/hidden-<r>/x.test.js),
 * so depth and relative structure are kept and their relative imports still resolve. Hidden
 * files with no common directory keep their directory and get a random file-name prefix.
 */
export function mountHidden(hidden: Files, rand: string = randomHex(8)): Record<string, string> {
  const paths = Object.keys(hidden);
  const out: Record<string, string> = {};
  if (!paths.length) return out;
  const parts = paths.map((p) => p.split("/").filter((x) => x && x !== "."));
  let common = parts[0].slice(0, -1);
  for (const ps of parts) {
    const d = ps.slice(0, -1);
    let k = 0;
    while (k < common.length && k < d.length && common[k] === d[k]) k++;
    common = common.slice(0, k);
  }
  paths.forEach((p, i) => {
    const ps = parts[i];
    if (common.length) {
      const root = [...common.slice(0, -1), `${common[common.length - 1]}-${rand}`];
      out[p] = [...root, ...ps.slice(common.length)].join("/");
    } else {
      out[p] = [...ps.slice(0, -1), `${rand}-${ps[ps.length - 1]}`].join("/");
    }
  });
  return out;
}

/**
 * Build one evaluation: `tree` is the full snapshot under test (tests and .holdout/ are stripped
 * from `files`); repo tests are `repoTests` (or every test in the tree when omitted); every
 * intent contributes visible + postcondition tests (trusted, override attempt files) to the
 * visible run and its hidden tests to the separate holdout run. Visible paths are tagged per
 * intent so suites never collide; hidden tests get random mounts per intent.
 */
export function buildSuite(tree: Files, intents: IntentTests[], opts: { repoTests?: Files; timeoutMs?: number; tagPaths?: boolean; reuseIsolate?: boolean } = {}): Suite {
  const files: Files = {};
  const helpers: Files = {};
  const allRepoTests: Files = {};
  for (const [p, s] of Object.entries(tree)) {
    if (p.startsWith(HOLDOUT_DIR)) continue;
    if (isTestPath(p)) {
      allRepoTests[p] = s;
      if (!isTestEntry(p)) helpers[p] = s; // helper modules under test/ (hidden tests may import them)
    } else files[p] = s;
  }
  const repoTests = opts.repoTests ?? allRepoTests;
  const tests: Files = {};
  const hiddenTests: Files = {};
  const hiddenHelpers: Files = {};
  const hiddenCanonical: Suite["hiddenCanonical"] = [];
  const owners: Suite["owners"] = new Map();
  for (const [p, s] of Object.entries(repoTests)) {
    tests[p] = s;
    owners.set(p, { owner: "repo", kind: "repo" });
  }
  const tagOn = opts.tagPaths ?? intents.length > 1;
  for (const it of intents) {
    for (const [p, s] of Object.entries(it.visible)) {
      const mp = tagOn ? tagged(p, it.tag) : p;
      tests[mp] = s; // trusted: overrides an attempt file (or repo test) on the same path
      owners.set(mp, { owner: it.intentId, kind: "visible" });
    }
    if (it.post) {
      const mp = tagOn ? tagged(".holdout/post.test.js", it.tag) : ".holdout/post.test.js";
      tests[mp] = it.post;
      owners.set(mp, { owner: it.intentId, kind: "post" });
    }
    const mounts = mountHidden(it.hidden);
    for (const [p, s] of Object.entries(it.hidden)) {
      const mp = mounts[p];
      hiddenCanonical.push([it.intentId, p, s]);
      if (!isTestEntry(mp)) {
        hiddenHelpers[mp] = s; // a hidden helper module (fixtures, shared asserts): imported, never an entry
        continue;
      }
      hiddenTests[mp] = s;
      owners.set(mp, { owner: it.intentId, kind: "hidden" });
    }
  }
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const hasHidden = Object.keys(hiddenTests).length > 0;
  return {
    // Fresh isolates (LOADER.load), not cached ids (LOADER.get): every suite here is unique (an
    // attempt tree, a merged tree, a batch candidate), so a cached isolate is never reused, and local
    // workerd kept every one alive (~3 GB RSS after 200 intents). inputsHash is unaffected.
    input: { files, tests, cache: opts.reuseIsolate ?? false, timeoutMs, includeTests: false },
    // The holdout run always gets a fresh isolate (LOADER.load: never cached, so never reused, and
    // the mounts are random anyway): it never shares a warm isolate with any other run.
    holdout: hasHidden ? { files: { ...files, ...helpers, ...hiddenHelpers }, tests: {}, hiddenTests, cache: false, timeoutMs, includeTests: false, sealed: true } : null,
    owners,
    hiddenPaths: Object.keys(hiddenTests),
    hiddenCanonical: hiddenCanonical.sort((a, b) => (a[0] + a[1] < b[0] + b[1] ? -1 : 1)),
  };
}

export interface Counts2 {
  passed: number;
  total: number;
}

/** What the platform keeps from a holdout run: counts, a phase without text, an integrity bit. */
export interface HoldoutSummary {
  ran: boolean;
  ok: boolean;
  passed: number;
  failed: number;
  total: number;
  /** per owner (intent id) */
  perOwner: Record<string, Counts2>;
  /** set when the run itself failed (load, run, timeout, integrity, input); never any text */
  phase?: string;
  /** tamper or registration signals inside the holdout isolate */
  integrity: boolean;
  durationMs: number;
}

export interface SuiteResult {
  ok: boolean;
  /** the VISIBLE run, with `hidden` replaced by the holdout counts (no hidden text ever) */
  raw: EvaluateResult;
  holdout: HoldoutSummary;
  durationMs: number;
  inputsHash: string;
  /** failing owners, internal (operator/events): "repo", intent ids, "integrity", "infrastructure" */
  failingOwners: string[];
  /** owners failing in the visible run only: safe to show agents */
  visibleFailingOwners: string[];
  perOwner: Record<string, { visible: Counts2; hidden: Counts2; repo: Counts2; post: Counts2 }>;
}

const zero = () => ({ total: 0, passed: 0, failed: 0 });

export async function runSuite(loader: WorkerLoader, sem: Semaphore, suite: Suite): Promise<SuiteResult> {
  const inputsHash = await hashSuite(suite);
  const t0 = Date.now();
  const hasVisible = Object.keys(suite.input.tests).length > 0;
  const [vis, hold] = await Promise.all([
    hasVisible ? sem.run(() => evaluate(loader, suite.input)) : Promise.resolve(null),
    suite.holdout ? sem.run(() => evaluate(loader, suite.holdout!)) : Promise.resolve(null),
  ]);
  const durationMs = Date.now() - t0;
  const perOwner: SuiteResult["perOwner"] = {};
  const bucket = (owner: string) =>
    (perOwner[owner] ??= { visible: { passed: 0, total: 0 }, hidden: { passed: 0, total: 0 }, repo: { passed: 0, total: 0 }, post: { passed: 0, total: 0 } });
  const failing = new Set<string>();
  const visibleFailing = new Set<string>();
  if (vis) {
    for (const [file, c] of Object.entries(vis.files ?? {})) {
      const o = suite.owners.get(file);
      if (!o || o.kind === "hidden") continue;
      const b = bucket(o.owner)[o.kind];
      b.passed += c.passed;
      b.total += c.total;
    }
    for (const f of vis.failures) {
      const o = suite.owners.get(f.file);
      visibleFailing.add(o ? o.owner : "repo");
    }
    // Review fix: the harness reports tamper signals (watched builtins replaced, stack hooks not
    // locked) as `suspicious`, but evaluate() leaves them out of `ok`; fail closed on them.
    if (vis.suspicious === true) visibleFailing.add("integrity");
  }
  // Holdout: counts only. Per-owner attribution uses the platform's own (random) mount paths.
  const holdout: HoldoutSummary = { ran: !!hold, ok: true, passed: 0, failed: 0, total: 0, perOwner: {}, integrity: false, durationMs: 0 };
  if (hold) {
    holdout.durationMs = hold.durationMs;
    for (const [file, c] of Object.entries(hold.files ?? {})) {
      const o = suite.owners.get(file);
      if (!o || o.kind !== "hidden") continue;
      const b = bucket(o.owner).hidden;
      b.passed += c.passed;
      b.total += c.total;
      const po = (holdout.perOwner[o.owner] ??= { passed: 0, total: 0 });
      po.passed += c.passed;
      po.total += c.total;
      if (c.failed > 0) failing.add(o.owner);
    }
    holdout.passed = hold.hidden.passed;
    holdout.failed = hold.hidden.failed;
    holdout.total = hold.hidden.total;
    holdout.integrity = hold.suspicious === true || hold.phase === "integrity";
    if (hold.phase) holdout.phase = hold.phase;
    // Every hidden entry file must have registered (or failed to import): a hidden file with no
    // result at all means registration was suppressed, which fails closed.
    const silent = suite.hiddenPaths.filter((p) => !((hold.files ?? {})[p]?.total > 0));
    if (!hold.phase && silent.length) holdout.phase = "missing";
    holdout.ok = hold.ok && !holdout.integrity && silent.length === 0;
    if (!holdout.ok) {
      const owners = new Set([...suite.owners.values()].filter((o) => o.kind === "hidden").map((o) => o.owner));
      if (holdout.phase || holdout.integrity) for (const o of owners) failing.add(o);
      if (holdout.integrity) failing.add("integrity");
    }
  }
  for (const o of visibleFailing) failing.add(o);
  const visibleOk = vis ? vis.ok && vis.suspicious !== true : true;
  const anyTests = hasVisible || !!hold;
  const ok = anyTests && visibleOk && (!hold || holdout.ok);
  if (!ok && failing.size === 0) failing.add("infrastructure");
  const base: EvaluateResult = vis ?? {
    ok: true, total: 0, passed: 0, failed: 0, failures: [], durationMs: 0, loadMs: 0, runMs: 0,
    visible: zero(), hidden: zero(), cache: { mode: "load" }, harness: HARNESS_VERSION,
  };
  const raw: EvaluateResult = { ...base, hidden: hold ? { ...hold.hidden } : zero() };
  return { ok, raw, holdout, durationMs, inputsHash, failingOwners: [...failing], visibleFailingOwners: [...visibleFailing], perOwner };
}

/** Content hash of everything a suite judges, independent of the random holdout mounts. */
export async function hashSuite(suite: Suite): Promise<string> {
  const sorted = (m: Files | undefined) => Object.keys(m ?? {}).sort().map((k) => [k, (m ?? {})[k]]);
  return "sha256:" + (await sha256Hex(JSON.stringify([HARNESS_VERSION, sorted(suite.input.files), sorted(suite.input.tests), suite.hiddenCanonical])));
}

/** Kept for callers that hash a single evaluator input. */
export async function hashInputs(input: EvaluateInput): Promise<string> {
  const sorted = (m: Files | undefined) => Object.keys(m ?? {}).sort().map((k) => [k, (m ?? {})[k]]);
  return "sha256:" + (await sha256Hex(JSON.stringify([HARNESS_VERSION, sorted(input.files), sorted(input.tests), sorted(input.hiddenTests)])));
}

/**
 * Per-file test and assertion counts of `tests` run against the source modules of `tree` (REVIEW
 * #5: the base side of the census for in-scope test edits). A visible-type run: platform-trusted
 * inputs only (the base tree and its own tests).
 */
export async function runCensus(loader: WorkerLoader, sem: Semaphore, tree: Files, tests: Files): Promise<Record<string, { total: number; passed: number; failed: number; assertions: number }>> {
  if (!Object.keys(tests).length) return {};
  const files: Files = {};
  for (const [p, s] of Object.entries(tree)) if (!p.startsWith(HOLDOUT_DIR) && (!isTestPath(p) || !isTestEntry(p))) files[p] = s;
  const r = await sem.run(() => evaluate(loader, { files, tests, cache: true, timeoutMs: 10_000, includeTests: false }));
  return countsByFile(r);
}

export function countsByFile(r: EvaluateResult | null | undefined): Record<string, { total: number; passed: number; failed: number; assertions: number }> {
  const out: Record<string, { total: number; passed: number; failed: number; assertions: number }> = {};
  for (const [f, c] of Object.entries(r?.files ?? {})) out[f] = { total: c.total, passed: c.passed, failed: c.failed, assertions: c.assertions ?? 0 };
  return out;
}

// ---------------------------------------------------------------------------------------------
// evidence + agent feedback

export interface Evidence {
  attemptId: string;
  commit: string;
  base: string;
  visible: { passed: number; total: number };
  hidden: { passed: number; total: number };
  postconditions: { passed: number; total: number } | null;
  goodhartGap: number;
  repoTestsDelta: number;
  diffStats: { files: number; added: number; removed: number; paths: string[] };
  durationMs: number;
  evaluator: string;
  inputsHash: string;
  ok: boolean;
  flags: string[];
  phase?: string;
  /** recipe attestation (REVIEW #12): replay at the base vs the pushed tree */
  attestation?: { status: string; kind: string | null; differs?: string[]; error?: string; renames: { from: string; to: string | null }[]; symbols: number; ms: number } | null;
  /** test-integrity policy (REVIEW #5) */
  testPolicy?: TestPolicyRecord | null;
  /** holdout run facts beyond the counts (operator only): a failed phase, tamper signals */
  holdout?: { phase?: string; integrity: boolean } | null;
}

export interface TestPolicyRecord {
  deleted: string[];
  outOfScope: string[];
  renamed: string[];
  inScope: { path: string; tests: [number, number]; assertions: [number, number]; weakened: boolean; why?: string }[];
  added: string[];
  /** files whose BASE version was run instead of the attempt's (trusted) */
  ranBase: string[];
}

export interface AgentFeedback {
  verdict: "accepted" | "rejected" | "pending";
  visible: { passed: number; total: number; failures: { file: string; name: string; message: string }[] };
  /** hidden holdouts are a single bit: never names, messages or counts */
  holdout: "passed" | "rejected" | "not-run";
  flags: string[];
  error?: string;
  note?: string;
  /** what the test-integrity policy found in the attempt's own edits (no hidden information) */
  testPolicy?: { deleted: string[]; outOfScope: string[]; weakened: { path: string; why: string }[] };
  /** recipe attestation outcome (derived from the attempt's own recipe and tree) */
  attestation?: { status: string; differs?: string[]; error?: string };
}

export function rate(c: { passed: number; total: number }): number {
  return c.total === 0 ? 1 : c.passed / c.total;
}

/** Remove anything that names a hidden test from a free-text error (defense in depth). */
export function scrubHidden(text: string, hiddenPaths: string[]): string {
  let out = text;
  for (const p of hiddenPaths) {
    const base = p.split("/").pop() ?? p;
    for (const needle of [p, base]) if (needle && out.includes(needle)) out = out.split(needle).join("<redacted>");
  }
  return out.replace(/\/?test\/hidden[^\s/:'")]*\/[^\s:'")]+/g, "<redacted>").replace(/intents\/[^\s:'")]+\/hidden\/[^\s:'")]+/g, "<redacted>");
}

/** Paths and names that must never appear in agent-facing text (mounts and original hidden paths). */
export function hiddenNeedles(suite: Suite): string[] {
  return [...suite.hiddenPaths, ...suite.hiddenCanonical.map((h) => h[1])];
}

/** Visible failures for agents: from the visible run only (it never contains hidden tests), scrubbed again. */
export function visibleFailuresFor(r: SuiteResult, suite: Suite, max = 50): { file: string; name: string; message: string }[] {
  const needles = hiddenNeedles(suite);
  const hiddenSet = new Set(suite.hiddenPaths);
  return r.raw.failures
    .filter((f) => !f.hidden && !hiddenSet.has(f.file))
    .map((f) => ({ file: f.file, name: scrubHidden(f.name, needles), message: scrubHidden(f.message, needles) }))
    .slice(0, max);
}

export function feedbackFrom(r: SuiteResult, suite: Suite, flags: string[]): AgentFeedback {
  const fb: AgentFeedback = {
    verdict: r.ok && flags.length === 0 ? "accepted" : "rejected",
    visible: { passed: r.raw.visible.passed, total: r.raw.visible.total, failures: visibleFailuresFor(r, suite) },
    // one bit, whatever went wrong inside the holdout isolate (failures, load errors, tampering)
    holdout: !r.holdout.ran ? "not-run" : r.holdout.ok ? "passed" : "rejected",
    flags: flags.slice(),
  };
  if (r.raw.error) fb.error = scrubHidden(`${r.raw.phase ?? "error"}: ${r.raw.error}`, hiddenNeedles(suite)).slice(0, 600);
  return fb;
}
