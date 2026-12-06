// Unit tests for holdout:edit, run against the source module AND the shipped bundle.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as srcLib from "../src/edit-lib.mjs";
import { fixtureRepo } from "./fixtures/repo.mjs";

const bundleLib = await import("../dist/edit-lib.bundle.mjs");

for (const [label, lib] of [["src", srcLib], ["bundle", bundleLib]]) {
  const { edit, NeedsReplan, isNeedsReplan, makeContext, makeResolver, normalizeResult } = lib;
  const replan = (fn, re) =>
    assert.throws(fn, (e) => {
      assert.ok(isNeedsReplan(e), `expected NeedsReplan, got ${e}`);
      assert.ok(e instanceof NeedsReplan);
      if (re) assert.match(e.reason, re);
      return true;
    });

  describe(`edit-lib (${label})`, () => {
    test("renameExport: definition, references, importers, aliases, namespaces, barrels", () => {
      const files = fixtureRepo();
      const r = edit(files).renameExport("src/money.js#formatCurrency", "formatMoney").result();
      const m = r.changed["src/money.js"];
      assert.match(m, /export function formatMoney\(cents\)/);
      assert.match(m, /list\.map\(\(c\) => formatMoney\(c\)\)/);
      assert.doesNotMatch(m, /formatCurrency/);
      const rep = r.changed["src/report.js"];
      assert.match(rep, /^import \{ formatMoney, CURRENCY \} from "\.\/money\.js";/);
      assert.match(rep, /"Total: " \+ formatMoney\(total\)/);
      assert.match(rep, /export function shadow\(formatCurrency\) \{\n  return formatCurrency;/, "shadowed parameter untouched");
      assert.match(rep, /money\.formatMoney\(c\) \+ money\["formatMoney"\]\(c\)/);
      assert.match(rep, /\{ formatCurrency: formatMoney, label: "fmt" \}/, "shorthand property keeps its key");
      assert.equal(r.changed["src/alias.js"], `import { formatMoney as fmt } from "./money.js";\nexport const show = (c) => fmt(c);\n`);
      assert.equal(r.changed["src/barrel2.js"], `export { formatMoney } from "./money.js";\nexport { formatMoney as fc } from "./money.js";\n`);
      assert.match(r.changed["test/money.test.js"], /import \{ formatMoney \} from "\.\.\/src\/money\.js";[\s\S]*formatMoney\(1234\)/);
      const idx = r.changed["test/index.test.js"];
      assert.match(idx, /import \{ formatMoney, header \} from "\.\.\/src\/index\.js";/, "importer of an export-* barrel");
      assert.match(idx, /import \{ formatMoney as f2 \} from "\/src\/barrel2\.js";/, "absolute specifier, aliased");
      assert.match(idx, /formatMoney\(5\) \+ header\(5\) \+ f2\(1\)/);
      assert.equal(r.changed["src/index.js"], undefined, "export * needs no edit");
      assert.equal(r.changed["README.md"], undefined, "prose untouched");
      assert.deepEqual(r.renames, [
        { from: "src/money.js#formatCurrency", to: "src/money.js#formatMoney" },
        { from: "src/barrel2.js#formatCurrency", to: "src/barrel2.js#formatMoney" },
        { from: "src/index.js#formatCurrency", to: "src/index.js#formatMoney" },
      ]);
      assert.equal(r.alreadyApplied, false);
      assert.deepEqual(r.deleted, []);
    });

    test("renameExport: already applied, concurrent renames, taken names", () => {
      const files = fixtureRepo();
      const renamed = { ...files, ...edit(files).renameExport("src/money.js#formatCurrency", "formatMoney").result().changed };
      const again = edit(renamed).renameExport("src/money.js#formatCurrency", "formatMoney").result();
      assert.equal(again.alreadyApplied, true);
      assert.deepEqual(again.changed, {});
      // the ledger says the same rename landed: no-op
      const ctx = makeContext({ symbols: { "src/money.js#formatCurrency": "src/money.js#formatMoney" } });
      assert.equal(edit(renamed, ctx).renameExport("src/money.js#formatCurrency", "formatMoney").result().alreadyApplied, true);
      // a different concurrent rename is a real disagreement
      const ctx2 = makeContext({ symbols: { "src/money.js#formatCurrency": "src/money.js#fmtMoney" } });
      replan(() => edit(files, ctx2).renameExport("src/money.js#formatCurrency", "formatMoney"), /renamed concurrently to src\/money\.js#fmtMoney/);
      replan(() => edit(files).renameExport("src/money.js#formatCurrency", "add"), /already exports add/);
      replan(() => edit(files).renameExport("src/money.js#nope", "x"), /export nope not found/);
      replan(() => edit(files).renameExport("src/missing.js#x", "y"), /missing/);
      assert.throws(() => edit(files).renameExport("src/money.js#formatCurrency", "class"), TypeError);
    });

    test("setConst: applied, already applied, precondition, follows renames", () => {
      const files = fixtureRepo();
      const r = edit(files).setConst("src/money.js#DEFAULT_RATE", 0.07, { expectOld: 0.05 }).result();
      assert.match(r.changed["src/money.js"], /export const DEFAULT_RATE = 0\.07;/);
      const next = { ...files, ...r.changed };
      assert.equal(edit(next).setConst("src/money.js#DEFAULT_RATE", 0.07, { expectOld: 0.05 }).result().alreadyApplied, true);
      replan(() => edit(next).setConst("src/money.js#DEFAULT_RATE", 0.08, { expectOld: 0.05 }), /precondition failed: DEFAULT_RATE is 0\.07, expected 0\.05/);
      try {
        edit(next).setConst("src/money.js#DEFAULT_RATE", 0.08, { expectOld: 0.05 });
      } catch (e) {
        assert.deepEqual(e.details, { symbol: "src/money.js#DEFAULT_RATE", current: 0.07, expectOld: 0.05, value: 0.08 });
      }
      const s = edit(files).setConst("src/money.js#CURRENCY", "EUR").result();
      assert.match(s.changed["src/money.js"], /export const CURRENCY = "EUR";/);
      const o = edit(files).setConst("src/money.js#DEFAULT_RATE", { a: [1, -2], "b c": null }).result();
      assert.match(o.changed["src/money.js"], /DEFAULT_RATE = \{ a: \[1, -2\], "b c": null \};/);
      replan(() => edit(files).setConst("src/money.js#add", 1), /not a literal/);
      replan(() => edit(files).setConst("src/money.js#formatCurrency", 1), /constant formatCurrency not found/);
      const moved = { ...files, "src/money.js": files["src/money.js"].replace("DEFAULT_RATE", "BASE_RATE") };
      const ctx = makeContext({ symbols: { "src/money.js#DEFAULT_RATE": "src/money.js#BASE_RATE" } });
      assert.match(edit(moved, ctx).setConst("src/money.js#DEFAULT_RATE", 0.06, { expectOld: 0.05 }).result().changed["src/money.js"], /BASE_RATE = 0\.06/);
      replan(() => edit(files, makeContext({ symbols: { "src/money.js#DEFAULT_RATE": null } })).setConst("src/money.js#DEFAULT_RATE", 1), /no longer exists/);
    });

    test("addToModule: append, anchor, imports, already applied, conflicts", () => {
      const files = fixtureRepo();
      const src = `import { add } from "./money.js";\n\nexport function triple(x) {\n  return add(add(x, x), x);\n}`;
      const r = edit(files).addToModule("src/report.js", src).result();
      const rep = r.changed["src/report.js"];
      assert.match(rep, /^import \{ formatCurrency, CURRENCY, add \} from "\.\/money\.js";/, "import merged");
      assert.ok(rep.endsWith(`export const table = { formatCurrency, label: "fmt" };\n\nexport function triple(x) {\n  return add(add(x, x), x);\n}\n`));
      const next = { ...files, ...r.changed };
      const again = edit(next).addToModule("src/report.js", src).result();
      assert.equal(again.alreadyApplied, true);
      assert.deepEqual(again.changed, {});
      replan(() => edit(files).addToModule("src/report.js", "export function header() {}"), /header is already declared/);
      replan(() => edit(files).addToModule("src/nope.js", "export const x = 1;"), /missing/);
      const anchored = edit(files).addToModule("src/money.js", "export const ZERO = 0;", { after: "src/money.js#DEFAULT_RATE" }).result();
      assert.match(anchored.changed["src/money.js"], /DEFAULT_RATE = 0\.05;\n\nexport const ZERO = 0;\n\nexport function formatCurrency/);
      replan(() => edit(files).addToModule("src/money.js", "export const ZERO = 0;", { after: "nope" }), /anchor nope not found/);
      const t = edit(files).addToModule("test/money.test.js", `test("zero", () => assert.equal(formatCurrency(0), "$0.00"));`).result();
      assert.ok(t.changed["test/money.test.js"].endsWith(`"$12.34"));\n\ntest("zero", () => assert.equal(formatCurrency(0), "$0.00"));\n`));
      assert.throws(() => edit(files).addToModule("src/money.js", "export function ("), TypeError);
    });

    test("replaceInFunction and replaceText", () => {
      const files = fixtureRepo();
      const r = edit(files).replaceInFunction("src/money.js#formatCurrency", "toFixed(2)", "toFixed(3)", { expectCount: 1 }).result();
      assert.match(r.changed["src/money.js"], /toFixed\(3\)/);
      assert.equal(edit({ ...files, ...r.changed }).replaceInFunction("src/money.js#formatCurrency", "toFixed(2)", "toFixed(3)").result().alreadyApplied, true);
      replan(() => edit(files).replaceInFunction("src/money.js#formatCurrency", "cents", "amountInCents", { expectCount: 1 }), /expected 1 occurrence\(s\) of "cents" in src\/money\.js#formatCurrency, found 3/);
      replan(() => edit(files).replaceInFunction("src/money.js#formatCurrency", "nothing here", "somethingElse()"), /not found in src\/money\.js#formatCurrency/);
      replan(() => edit(files).replaceInFunction("src/money.js#CURRENCY", "U", "X"), /is not a function/);
      const a = edit(files).replaceInFunction("src/money.js#add", "a + b", "a + b + 0").result();
      assert.match(a.changed["src/money.js"], /export const add = \(a, b\) => a \+ b \+ 0;/);
      const t = edit(files).replaceText("README.md", "prose", "docs", { expectCount: 1 }).result();
      assert.equal(t.changed["README.md"], "# fixture\n\nformatCurrency is mentioned in docs.\n");
      replan(() => edit(files).replaceText("README.md", "absent", "presentNow"), /not found in README\.md/);
    });

    test("addParam", () => {
      const files = fixtureRepo();
      const r = edit(files).addParam("src/money.js#formatCurrency", 'currency = "USD"').result();
      assert.match(r.changed["src/money.js"], /export function formatCurrency\(cents, currency = "USD"\)/);
      assert.equal(edit({ ...files, ...r.changed }).addParam("src/money.js#formatCurrency", 'currency = "USD"').result().alreadyApplied, true);
      replan(() => edit({ ...files, ...r.changed }).addParam("src/money.js#formatCurrency", 'currency = "EUR"'), /different parameter currency/);
      const f2 = { "src/a.js": "export function f() { return 1; }\nexport const g = x => x;\nexport const h = () => 2;\n" };
      const r2 = edit(f2).addParam("src/a.js#f", "y = 0").addParam("src/a.js#g", "z").addParam("src/a.js#h", "k = 1").result();
      assert.equal(r2.changed["src/a.js"], "export function f(y = 0) { return 1; }\nexport const g = (x, z) => x;\nexport const h = (k = 1) => 2;\n");
    });

    test("insertImport", () => {
      const files = fixtureRepo();
      const r = edit(files).insertImport("src/alias.js", ["add", "CURRENCY as CUR"], "src/money.js").result();
      assert.equal(r.changed["src/alias.js"], `import { formatCurrency as fmt, add, CURRENCY as CUR } from "./money.js";\nexport const show = (c) => fmt(c);\n`);
      const n = edit(files).insertImport("test/money.test.js", ["header"], "src/report.js").result();
      assert.match(n.changed["test/money.test.js"], /import \{ formatCurrency \} from "\.\.\/src\/money\.js";\nimport \{ header \} from "\.\.\/src\/report\.js";/);
      assert.equal(edit(files).insertImport("src/report.js", ["formatCurrency"], "./money.js").result().alreadyApplied, true);
      replan(() => edit(files).insertImport("src/report.js", ["header"], "src/index.js"), /header is already bound/);
      // symbol ids follow renames: a recipe written before formatCurrency became formatMoney
      const renamed = { ...files, ...edit(files).renameExport("src/money.js#formatCurrency", "formatMoney").result().changed };
      const ctx = makeContext({ symbols: { "src/money.js#formatCurrency": "src/money.js#formatMoney" } });
      const s = edit({ ...renamed, "src/new.js": "export const x = 1;\n" }, ctx).insertImport("src/new.js", ["src/money.js#formatCurrency"]).result();
      assert.equal(s.changed["src/new.js"], `import { formatMoney } from "./money.js";\n\nexport const x = 1;\n`);
      replan(() => edit({ ...renamed, "src/new.js": "" }).insertImport("src/new.js", ["src/money.js#formatCurrency"]), /formatCurrency not found/);
    });

    test("nameOf/has/resolve follow ctx.symbols", () => {
      const files = fixtureRepo();
      const renamed = { ...files, ...edit(files).renameExport("src/money.js#formatCurrency", "formatMoney").result().changed };
      const ctx = makeContext({ symbols: { "src/money.js#formatCurrency": "src/money.js#formatMoney" } });
      const e = edit(renamed, ctx);
      assert.equal(e.nameOf("src/money.js#formatCurrency"), "formatMoney");
      assert.equal(e.has("src/money.js#formatCurrency"), true);
      assert.equal(e.resolve("src/money.js#formatCurrency"), "src/money.js#formatMoney");
      replan(() => edit(renamed).nameOf("src/money.js#formatCurrency"), /export formatCurrency not found in src\/money\.js/);
      assert.equal(edit(renamed).has("src/money.js#formatCurrency"), false);
    });

    test("createFile, deleteFile, result() bookkeeping", () => {
      const files = fixtureRepo();
      const r = edit(files).createFile("src/new.js", "export const n = 1;\n").deleteFile("README.md").deleteFile("nope.txt").result();
      assert.deepEqual(Object.keys(r.changed), ["src/new.js"]);
      assert.deepEqual(r.deleted, ["README.md"]);
      assert.equal(r.alreadyApplied, false);
      assert.deepEqual(r.ops.map((o) => o.status), ["applied", "applied", "already-applied"]);
      const next = { ...files, "src/new.js": "export const n = 1;\n" };
      delete next["README.md"];
      const again = edit(next).createFile("src/new.js", "export const n = 1;\n").deleteFile("README.md").result();
      assert.equal(again.alreadyApplied, true);
      replan(() => edit(next).createFile("src/new.js", "different"), /already exists/);
      assert.equal(edit(next).createFile("src/new.js", "different", { overwrite: true }).result().changed["src/new.js"], "different");
      assert.throws(() => edit(files).createFile(".holdout/recipe.mjs", "x"), TypeError);
      assert.throws(() => edit(files).createFile("../escape.js", "x"), TypeError);
      assert.equal(edit(files).result().alreadyApplied, false, "no ops is not already-applied");
    });

    test("makeResolver and normalizeResult", () => {
      const r = makeResolver({ "a#x": "a#y", "a#y": "b#z", "c#d": null, "e#1": "e#2", "e#2": "e#1" });
      assert.equal(r("a#x"), "b#z");
      assert.equal(r("c#d"), null);
      assert.equal(r("q#q"), "q#q");
      assert.ok(["e#1", "e#2"].includes(r("e#1")), "cycles terminate");
      assert.equal(makeResolver(undefined)("a#b"), "a#b");
      assert.equal(makeResolver({ resolve: () => "z#z" })("a#b"), "z#z");
      const n = normalizeResult({ changed: { "b.js": "B", "a.js": "same" }, deleted: ["c.js", "c.js", "zz.js"], renames: [], alreadyApplied: true }, { "a.js": "same", "c.js": "C" });
      assert.deepEqual(n, { changed: { "b.js": "B" }, deleted: ["c.js"], renames: [], alreadyApplied: false, ops: [] });
      assert.throws(() => normalizeResult({ changed: { ".holdout/meta.json": "{}" } }, {}), TypeError);
      assert.throws(() => normalizeResult({ changed: { "a.js": 1 } }, {}), TypeError);
      assert.throws(() => normalizeResult(null, {}), TypeError);
      const e = edit({ "a.js": "export const A = 1;\n" });
      e.setConst("a.js#A", 2);
      assert.deepEqual(normalizeResult(e, { "a.js": "export const A = 1;\n" }).changed, { "a.js": "export const A = 2;\n" }, "an editor is accepted");
    });
  });
}
