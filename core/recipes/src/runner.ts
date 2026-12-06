// Run a recipe inside a Dynamic Worker (platform side: re-derive on a moving trunk).
//
//   import { runRecipeInWorker } from "../../recipes/src/runner.ts";
//   const r = await runRecipeInWorker(env.LOADER, {
//     recipeSource,                      // .holdout/recipe.mjs of the attempt
//     files,                             // text snapshot of the live tip (no .holdout/)
//     symbols: { "src/money.js#formatCurrency": "src/money.js#formatMoney" }, // ledger renames since base
//     intent, base,
//   });
//   // { ok, changed, deleted, renames, alreadyApplied, ops, needsReplan?, error?, phase?, ms, cacheId }
//
// Isolation: globalOutbound: null (fetch()/connect() throw), env: {} (no bindings), limits.cpuMs
// (enforced in production only), a wall-clock deadline on the parent side, Math.random() throws.
//
// Caching: the isolate id is a content hash of the CODE only (runner version, holdout:edit bundle,
// recipe source, compatibility settings). Worker Loader's get(id) caches by id alone, so the id
// must change whenever any shipped code changes; it does, because the code is hashed. Files,
// symbols, intent and base travel in the request body, so one warm isolate serves the same recipe
// on any tree. Warm isolates are not hermetic: a recipe that keeps module-level state could see it
// across runs (recipes must be pure functions of (files, ctx)).

import { EDIT_LIB_SHA256, EDIT_LIB_SOURCE } from "../dist/edit-lib.source.mjs";

export const RUNNER_VERSION = "holdout-recipe-runner/0.1.0";

export interface RecipeRunInput {
  /** The recipe module source (imports "holdout:edit"). */
  recipeSource: string;
  /** Text snapshot of the tree to apply it to (path -> content), without .holdout/. */
  files: Record<string, string>;
  /** Rename map from the ledger, from -> to (null = deleted); chains are followed. */
  symbols?: Record<string, string | null>;
  intent?: unknown;
  base?: string | null;
  /** Parent-side wall-clock budget (default 10000 ms). */
  timeoutMs?: number;
  /** limits.cpuMs for the Dynamic Worker (default 2000; enforced in production, not by local workerd). */
  cpuMs?: number;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
}

export interface RecipeRunResult {
  ok: boolean;
  changed: Record<string, string>;
  deleted: string[];
  renames: { from: string; to: string | null }[];
  alreadyApplied?: boolean;
  ops?: unknown[];
  /** Set when the recipe threw NeedsReplan (target missing, old value mismatch, concurrent rename...). */
  needsReplan?: string;
  /** Set when the recipe failed for another reason, or the run itself failed. */
  error?: string;
  phase?: "input" | "load" | "run" | "timeout";
  ms: number;
  cacheId: string;
}

/** The subset of the Worker Loader binding this module uses (structural, so it type-checks anywhere). */
export interface LoaderLike {
  get(id: string, getCode: () => Promise<WorkerCodeLike>): {
    getEntrypoint(name?: string, options?: { limits?: { cpuMs?: number } }): {
      fetch(input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response>;
    };
  };
}

export interface WorkerCodeLike {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string | { js: string }>;
  globalOutbound: null;
  env: Record<string, never>;
}

const DEFAULTS = { timeoutMs: 10_000, cpuMs: 2_000, compatibilityDate: "2026-09-30", maxOutputBytes: 32 << 20 };

const MAIN_MODULE = "__holdout/main.js";
const LIB_MODULE = "__holdout/edit.js";
const RECIPE_MODULE = "recipe.js";
const EDIT_SPECIFIER = "holdout:edit";

// Plain string module: no backticks or dollar-brace, so it can sit in a template-free literal.
const MAIN_SOURCE = [
  `import * as lib from "./edit.js";`,
  `const guard = (what) => () => { throw new Error(what + " is not available to recipes (recipes must be deterministic)"); };`,
  `Math.random = guard("Math.random()");`,
  `let recipe = null;`,
  `function errText(e) {`,
  `  if (e && typeof e === "object") {`,
  `    const name = typeof e.name === "string" ? e.name : "Error";`,
  `    const msg = typeof e.message === "string" ? e.message : String(e);`,
  `    return (name + ": " + msg).slice(0, 2000);`,
  `  }`,
  `  return ("thrown non-error value: " + String(e)).slice(0, 2000);`,
  `}`,
  `const reply = (v) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });`,
  `export default {`,
  `  async fetch(request) {`,
  `    const url = new URL(request.url);`,
  `    if (url.pathname === "/__ping") return new Response("pong");`,
  `    let input;`,
  `    try { input = await request.json(); } catch (e) { return reply({ ok: false, phase: "input", error: "input: body must be JSON" }); }`,
  `    let mod;`,
  `    try { recipe ??= import("/${RECIPE_MODULE}"); mod = await recipe; } catch (e) { recipe = null; return reply({ ok: false, phase: "load", error: "load: " + errText(e) }); }`,
  `    const files = input.files;`,
  `    if (!files || typeof files !== "object" || Array.isArray(files)) return reply({ ok: false, error: "TypeError: files must be a Record<path, string>" });`,
  `    const ctx = lib.makeContext({ symbols: input.symbols, intent: input.intent ?? null, base: input.base ?? null });`,
  `    try {`,
  `      const apply = mod.default;`,
  `      if (typeof apply !== "function") throw new TypeError("recipe must export a default function apply(files, ctx)");`,
  `      const out = await apply({ ...files }, ctx);`,
  `      return reply({ ok: true, ...lib.normalizeResult(out, files) });`,
  `    } catch (e) {`,
  `      if (lib.isNeedsReplan(e)) return reply({ ok: false, needsReplan: String(e.reason ?? e.message) });`,
  `      return reply({ ok: false, phase: "run", error: errText(e) });`,
  `    }`,
  `  },`,
  `};`,
  ``,
].join("\n");

const SHIM_SOURCE = `export * from "/${LIB_MODULE}";\nexport { default } from "/${LIB_MODULE}";\n`;

/** Content id for LOADER.get(): covers every byte of code that goes into the isolate. */
export async function recipeCacheId(recipeSource: string, compatibilityDate = DEFAULTS.compatibilityDate, compatibilityFlags: string[] = []): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([RUNNER_VERSION, EDIT_LIB_SHA256, MAIN_SOURCE, SHIM_SOURCE, compatibilityDate, compatibilityFlags, recipeSource]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "holdout-recipe-" + Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The WorkerCode for a recipe (exported for inspection and tests). */
export function recipeWorkerCode(recipeSource: string, compatibilityDate = DEFAULTS.compatibilityDate, compatibilityFlags: string[] = []): WorkerCodeLike {
  return {
    compatibilityDate,
    compatibilityFlags,
    mainModule: MAIN_MODULE,
    modules: {
      [MAIN_MODULE]: MAIN_SOURCE,
      [LIB_MODULE]: EDIT_LIB_SOURCE,
      // "holdout:edit" resolves relative to the importing module, so a root-level module with that
      // name serves recipe.js (same trick as eval-loader's per-directory "holdout:test" shims).
      [EDIT_SPECIFIER]: { js: SHIM_SOURCE },
      [RECIPE_MODULE]: recipeSource,
    },
    globalOutbound: null,
    env: {},
  };
}

export async function runRecipeInWorker(loader: LoaderLike, input: RecipeRunInput): Promise<RecipeRunResult> {
  const t0 = Date.now();
  const empty = { changed: {}, deleted: [], renames: [] as { from: string; to: string | null }[] };
  const fail = (phase: RecipeRunResult["phase"], error: string, cacheId = ""): RecipeRunResult => ({ ok: false, ...empty, error, phase, ms: Date.now() - t0, cacheId });

  if (!input || typeof input !== "object") return fail("input", "input: expected an object");
  const { recipeSource, files } = input;
  if (typeof recipeSource !== "string" || !recipeSource.trim()) return fail("input", "input: recipeSource must be a non-empty string");
  if (!files || typeof files !== "object" || Array.isArray(files)) return fail("input", "input: files must be a Record<path, string>");
  for (const [p, v] of Object.entries(files)) if (typeof v !== "string") return fail("input", `input: files[${JSON.stringify(p)}] must be a string`);
  const timeoutMs = clampInt(input.timeoutMs, 100, 120_000, DEFAULTS.timeoutMs);
  const cpuMs = clampInt(input.cpuMs, 1, 300_000, DEFAULTS.cpuMs);
  const compatibilityDate = input.compatibilityDate ?? DEFAULTS.compatibilityDate;
  const compatibilityFlags = input.compatibilityFlags ?? [];

  const cacheId = await recipeCacheId(recipeSource, compatibilityDate, compatibilityFlags);
  const deadline = t0 + timeoutMs;
  const abort = new AbortController();
  try {
    const stub = loader.get(cacheId, async () => recipeWorkerCode(recipeSource, compatibilityDate, compatibilityFlags));
    const entry = stub.getEntrypoint(undefined, { limits: { cpuMs } });
    const body = JSON.stringify({ files, symbols: input.symbols ?? null, intent: input.intent ?? null, base: input.base ?? null });
    const res = await withDeadline(
      entry.fetch("http://holdout.recipe/run", { method: "POST", headers: { "content-type": "application/json" }, body, signal: abort.signal }),
      deadline,
      abort,
    );
    const text = await withDeadline(readCapped(res, DEFAULTS.maxOutputBytes), deadline, abort);
    if (res.status !== 200) return fail("run", `runner returned HTTP ${res.status}: ${text.slice(0, 300)}`, cacheId);
    let out: Record<string, unknown>;
    try {
      out = JSON.parse(text);
    } catch {
      return fail("run", `malformed runner output: ${text.slice(0, 200)}`, cacheId);
    }
    const result: RecipeRunResult = {
      ok: out.ok === true,
      changed: isStringRecord(out.changed) ? out.changed : {},
      deleted: Array.isArray(out.deleted) ? (out.deleted as string[]) : [],
      renames: Array.isArray(out.renames) ? (out.renames as RecipeRunResult["renames"]) : [],
      ms: Date.now() - t0,
      cacheId,
    };
    if (out.ok === true) {
      result.alreadyApplied = out.alreadyApplied === true;
      result.ops = Array.isArray(out.ops) ? out.ops : [];
    }
    if (typeof out.needsReplan === "string") result.needsReplan = out.needsReplan;
    if (typeof out.error === "string") result.error = out.error;
    if (out.phase === "input" || out.phase === "load" || out.phase === "run") result.phase = out.phase;
    return result;
  } catch (e) {
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    if (e instanceof DeadlineError) return fail("timeout", `recipe run exceeded ${timeoutMs}ms wall-clock budget`, cacheId);
    // The isolate failed to start (e.g. a syntax error in the recipe: every module is parsed up front).
    return fail("load", `load: ${msg.slice(0, 2000)}`, cacheId);
  }
}

// ---------------------------------------------------------------------------------------------

function isStringRecord(v: unknown): v is Record<string, string> {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v as object).every((x) => typeof x === "string");
}

class DeadlineError extends Error {
  override name = "DeadlineError";
}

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
      throw new Error(`runner output exceeded ${maxBytes} bytes`);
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

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : dflt;
  return Math.min(hi, Math.max(lo, n));
}
