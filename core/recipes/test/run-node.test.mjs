import { test } from "node:test";
import assert from "node:assert/strict";
import { runRecipeNode, rewriteEditImport, recipeMeta, loadEditLib } from "../src/run-node.mjs";
import { fixtureRepo } from "./fixtures/repo.mjs";

const RENAME_AND_ADD = `
import { edit, NeedsReplan } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#formatCurrency"] };
export default async function apply(files, ctx) {
  const e = edit(files, ctx);
  e.renameExport("src/money.js#formatCurrency", "formatMoney");
  e.addToModule("src/money.js", "export const holdoutNote = \\"holdout:edit stays a string\\";");
  return e.result();
}
`;

test("runs a recipe through the bundled holdout:edit", async () => {
  const files = fixtureRepo();
  const r = await runRecipeNode({ recipeSource: RENAME_AND_ADD, files });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.changed["src/money.js"], /export function formatMoney/);
  assert.match(r.changed["src/money.js"], /holdout:edit stays a string/);
  assert.deepEqual(r.renames[0], { from: "src/money.js#formatCurrency", to: "src/money.js#formatMoney" });
  assert.equal(r.alreadyApplied, false);
  assert.ok(typeof r.ms === "number");
  // same result as calling the library directly
  const lib = await loadEditLib();
  const e = lib.edit(files);
  e.renameExport("src/money.js#formatCurrency", "formatMoney");
  e.addToModule("src/money.js", 'export const holdoutNote = "holdout:edit stays a string";');
  const direct = lib.normalizeResult(e.result(), files);
  const { ok, ms, ...rest } = r;
  assert.deepEqual(rest, direct);
  // running it again on its own output is a no-op
  const again = await runRecipeNode({ recipeSource: RENAME_AND_ADD, files: { ...files, ...r.changed } });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyApplied, true);
  assert.deepEqual(again.changed, {});
});

test("NeedsReplan, errors and bad recipes surface without throwing", async () => {
  const files = fixtureRepo();
  const pre = `import { edit } from "holdout:edit";
export default (files, ctx) => edit(files, ctx).setConst("src/money.js#DEFAULT_RATE", 0.08, { expectOld: 0.07 }).result();`;
  const none = { changed: {}, deleted: [], renames: [] };
  assert.deepEqual(await strip(runRecipeNode({ recipeSource: pre, files })), { ok: false, ...none, needsReplan: "setConst: precondition failed: DEFAULT_RATE is 0.05, expected 0.07" });
  const custom = `import { NeedsReplan } from "holdout:edit"; export default () => { throw new NeedsReplan("custom reason"); };`;
  assert.deepEqual(await strip(runRecipeNode({ recipeSource: custom, files })), { ok: false, ...none, needsReplan: "custom reason" });
  const boom = `export default () => { throw new RangeError("boom"); };`;
  assert.deepEqual(await strip(runRecipeNode({ recipeSource: boom, files })), { ok: false, ...none, error: "RangeError: boom", phase: "run" });
  const noDefault = `export const meta = {};`;
  assert.match((await runRecipeNode({ recipeSource: noDefault, files })).error, /must export a default function/);
  const syntax = `export default function (files { }`;
  assert.match((await runRecipeNode({ recipeSource: syntax, files })).error, /^load: SyntaxError/);
  const bad = `export default () => ({ changed: { ".holdout/meta.json": "{}" } });`;
  assert.match((await runRecipeNode({ recipeSource: bad, files })).error, /reserved path \.holdout\/meta\.json/);
  const editor = `import { edit } from "holdout:edit"; export default (f, c) => edit(f, c).deleteFile("README.md");`;
  assert.deepEqual((await runRecipeNode({ recipeSource: editor, files })).deleted, ["README.md"], "returning the editor is accepted");
});

test("ctx: symbol tracking, intent and base reach the recipe", async () => {
  const files = fixtureRepo();
  const renamed = (await runRecipeNode({ recipeSource: RENAME_AND_ADD, files })).changed;
  const tree = { ...files, ...renamed };
  const recipe = `import { edit } from "holdout:edit";
export default (files, ctx) => {
  const e = edit(files, ctx);
  const fmt = e.nameOf("src/money.js#formatCurrency");
  e.createFile("src/receipt.js", "import { " + fmt + " } from \\"./money.js\\";\\nexport const line = (c) => " + fmt + "(c) + \\" (" + ctx.intent.id + "@" + ctx.base + ")\\";\\n");
  return e.result();
};`;
  const noSym = await runRecipeNode({ recipeSource: recipe, files: tree, ctx: { intent: { id: "int_1" }, base: "abc" } });
  assert.equal(noSym.needsReplan, "nameOf: export formatCurrency not found in src/money.js");
  const withSym = await runRecipeNode({ recipeSource: recipe, files: tree, ctx: { symbols: { "src/money.js#formatCurrency": "src/money.js#formatMoney" }, intent: { id: "int_1" }, base: "abc" } });
  assert.equal(withSym.ok, true);
  assert.equal(withSym.changed["src/receipt.js"], 'import { formatMoney } from "./money.js";\nexport const line = (c) => formatMoney(c) + " (int_1@abc)";\n');
});

test("rewriteEditImport rewrites only module specifiers", () => {
  const src = `import { edit } from "holdout:edit";\nexport * from 'holdout:edit';\nconst s = "holdout:edit";\nconst m = import("holdout:edit");\n`;
  const out = rewriteEditImport(src, "file:///x/lib.mjs");
  assert.equal(out, `import { edit } from "file:///x/lib.mjs";\nexport * from "file:///x/lib.mjs";\nconst s = "holdout:edit";\nconst m = import("file:///x/lib.mjs");\n`);
});

test("recipeMeta", async () => {
  assert.deepEqual(await recipeMeta(RENAME_AND_ADD), { kind: "codemod", targets: ["src/money.js#formatCurrency"] });
});

async function strip(p) {
  const { ms, ...rest } = await p;
  return rest;
}
