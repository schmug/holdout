// Run a recipe in Node (agent side): the recipe's "holdout:edit" import is rewritten to the
// bundled helper (dist/edit-lib.bundle.mjs, the same code the Dynamic Worker runner ships),
// and the module is loaded from a data: URL (no temp files).
//
//   const r = await runRecipeNode({ recipeSource, files, ctx: { symbols: { "src/a.js#f": "src/a.js#g" } } });
//   // { ok: true, changed, deleted, renames, alreadyApplied, ops, ms }
//   // { ok: false, needsReplan: "reason", ms } | { ok: false, error: "TypeError: ...", ms }
//
// Node gives no sandbox: network and clocks are reachable from the recipe here. The platform
// replays recipes only in Dynamic Workers (runner.ts), where fetch() throws.
import { parse } from "acorn";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync } from "node:fs";

export const EDIT_SPECIFIER = "holdout:edit";
export const BUNDLE_PATH = fileURLToPath(new URL("../dist/edit-lib.bundle.mjs", import.meta.url));
const BUNDLE_URL = pathToFileURL(BUNDLE_PATH).href;

let libPromise = null;
/** The bundled holdout:edit module (the same instance recipes get). */
export function loadEditLib() {
  if (!existsSync(BUNDLE_PATH)) throw new Error(`missing ${BUNDLE_PATH}: run "npm run build" in core/recipes`);
  libPromise ??= import(BUNDLE_URL);
  return libPromise;
}

/** Replace "holdout:edit" in import/export-from declarations and import() calls with `target`. */
export function rewriteEditImport(source, target) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  const hits = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source && node.source.value === EDIT_SPECIFIER) {
      hits.push(node.source);
    }
    if (node.type === "ImportExpression" && node.source.type === "Literal" && node.source.value === EDIT_SPECIFIER) hits.push(node.source);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === "string") visit(v);
    }
  };
  visit(ast);
  let out = source;
  for (const lit of hits.sort((a, b) => b.start - a.start)) out = out.slice(0, lit.start) + JSON.stringify(target) + out.slice(lit.end);
  return out;
}

/** Import a recipe module from source (cached by content, like a warm isolate). */
export async function loadRecipe(recipeSource) {
  if (typeof recipeSource !== "string" || !recipeSource.trim()) throw new TypeError("recipeSource must be a non-empty string");
  await loadEditLib();
  const code = rewriteEditImport(recipeSource, BUNDLE_URL);
  return import(`data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`);
}

function errText(e) {
  if (e && typeof e === "object") {
    const name = typeof e.name === "string" ? e.name : "Error";
    const msg = typeof e.message === "string" ? e.message : String(e);
    return `${name}: ${msg}`.slice(0, 2000);
  }
  return `thrown non-error value: ${String(e)}`.slice(0, 2000);
}

/**
 * Run a recipe on a text snapshot. ctx: { symbols?, intent?, base? } where symbols is a rename
 * map { from: to | null } or an object with resolve(id). Never throws for recipe failures.
 */
export async function runRecipeNode({ recipeSource, files, ctx = {} } = {}) {
  const t0 = performance.now();
  const ms = () => Math.round((performance.now() - t0) * 100) / 100;
  // Same envelope as runRecipeInWorker (runner.ts), minus cacheId.
  const fail = (extra) => ({ ok: false, changed: {}, deleted: [], renames: [], ...extra, ms: ms() });
  const lib = await loadEditLib();
  let mod;
  try {
    mod = await loadRecipe(recipeSource);
  } catch (e) {
    return fail({ error: `load: ${errText(e)}`, phase: "load" });
  }
  if (!files || typeof files !== "object" || Array.isArray(files)) return fail({ error: "TypeError: files must be a Record<path, string>" });
  const input = { ...files };
  const context = lib.makeContext({ symbols: ctx.symbols, intent: ctx.intent ?? null, base: ctx.base ?? null });
  try {
    const apply = mod.default;
    if (typeof apply !== "function") throw new TypeError("recipe must export a default function apply(files, ctx)");
    const out = await apply({ ...input }, context);
    const res = lib.normalizeResult(out, input);
    return { ok: true, ...res, ms: ms() };
  } catch (e) {
    if (lib.isNeedsReplan(e)) return fail({ needsReplan: String(e.reason ?? e.message) });
    return fail({ error: errText(e), phase: "run" });
  }
}

/** Read the recipe's `meta` export ({ kind, targets }) without running it. */
export async function recipeMeta(recipeSource) {
  const mod = await loadRecipe(recipeSource);
  return mod.meta ?? null;
}
