// Load the scenario: seed tree, intents, recipe variants, agents, expected outcomes.
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SCENARIO_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split(sep).join("/")] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

/** The seed repo: { "src/money.js": "...", "test/money.test.js": "...", "README.md": "..." } */
export function loadSeed() {
  return loadDir(join(SCENARIO_DIR, "seed"));
}

/** All intents keyed by id, in file order (sorted by their `order` field). */
export function loadIntents() {
  const dir = join(SCENARIO_DIR, "intents");
  const list = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
  list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return Object.fromEntries(list.map((i) => [i.id, i]));
}

export function recipePaths(intentId, variant) {
  const base = join(SCENARIO_DIR, "recipes", intentId, variant);
  const recipePath = `${base}.mjs`;
  const postPath = `${base}.post.test.js`;
  return { recipePath, postPath: existsSync(postPath) ? postPath : null };
}

/** { source, postSource, recipePath, postPath } for recipes/<intentId>/<variant>.mjs */
export function loadRecipe(intentId, variant) {
  const { recipePath, postPath } = recipePaths(intentId, variant);
  if (!existsSync(recipePath)) throw new Error(`no recipe ${relative(SCENARIO_DIR, recipePath)}`);
  return { source: readFileSync(recipePath, "utf8"), postSource: postPath ? readFileSync(postPath, "utf8") : null, recipePath, postPath };
}

export function loadAgents() {
  return JSON.parse(readFileSync(join(SCENARIO_DIR, "agents.json"), "utf8"));
}

export function loadExpected() {
  return JSON.parse(readFileSync(join(SCENARIO_DIR, "expected.json"), "utf8"));
}

// ---------------------------------------------------------------- tree helpers

export const isTestPath = (p) => p.startsWith("test/") && /\.test\.m?js$/.test(p);
export const INTEGRATION_TEST = "test/integration.test.js";

/** Split a tree the way the evaluator wants it: code files vs the repo's own tests. */
export function splitTree(tree) {
  const files = {};
  const tests = {};
  for (const [p, s] of Object.entries(tree)) {
    if (p === ".holdout" || p.startsWith(".holdout/")) continue;
    if (isTestPath(p)) tests[p] = s;
    else files[p] = s;
  }
  return { files, tests };
}

/**
 * Scoped repo tests for a change (stage 1): test/<m>.test.js for every changed src/<m>.js, plus
 * changed test files, never test/integration.test.js. Only files that exist in `tree`.
 */
export function scopedTests(tree, changedPaths) {
  const out = {};
  for (const p of changedPaths) {
    let t = null;
    const m = /^src\/(.+)\.js$/.exec(p);
    if (m) t = `test/${m[1]}.test.js`;
    else if (isTestPath(p)) t = p;
    if (t && t !== INTEGRATION_TEST && tree[t] !== undefined) out[t] = tree[t];
  }
  return out;
}

export function applyChange(tree, result) {
  const out = { ...tree, ...result.changed };
  for (const p of result.deleted ?? []) delete out[p];
  return out;
}
