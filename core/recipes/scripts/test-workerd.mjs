// npm run test:workerd — the Dynamic Worker recipe runner inside workerd (wrangler dev, offline).
//
// Starts test/workerd (POST /run -> runRecipeInWorker(env.LOADER, ...)) on 127.0.0.1:8815
// (inspector 8816), checks parity with runRecipeNode, isolation (fetch throws, Math.random
// throws), NeedsReplan, load errors, timeouts and isolate caching, prints a table, stops the
// server. Run under scripts/reap.py (npm script does) so no workerd zombies are left.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startWrangler, stopWrangler } from "./lib/server.mjs";
import { runRecipeNode } from "../src/run-node.mjs";
import { fixtureRepo } from "../test/fixtures/repo.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.RECIPES_WORKERD_PORT || 8815);
const INSPECTOR = Number(process.env.RECIPES_WORKERD_INSPECTOR || 8816);
const rows = [];
let failures = 0;
const check = (name, pass, evidence) => {
  rows.push({ check: name, result: pass ? "PASS" : "FAIL", evidence });
  if (!pass) failures++;
  console.log(`  [${pass ? "PASS" : "FAIL"}] ${name}: ${evidence}`);
};

const R = {
  rename: `import { edit } from "holdout:edit";
export const meta = { kind: "codemod" };
export default (files, ctx) => edit(files, ctx).renameExport("src/money.js#formatCurrency", "formatMoney").addToModule("src/money.js", "export const ZERO = 0;").result();`,
  setConst: `import { edit } from "holdout:edit";
export default (files, ctx) => edit(files, ctx).setConst("src/money.js#DEFAULT_RATE", 0.07, { expectOld: 0.05 }).addParam("src/money.js#formatCurrency", 'currency = "USD"').insertImport("src/alias.js", ["add"], "src/money.js").result();`,
  symbols: `import { edit } from "holdout:edit";
export default (files, ctx) => {
  const e = edit(files, ctx);
  const fmt = e.nameOf("src/money.js#formatCurrency");
  e.createFile("src/receipt.js", "import { " + fmt + " } from \\"./money.js\\";\\nexport const line = (c) => " + fmt + "(c);\\n");
  return e.result();
};`,
  replan: `import { edit } from "holdout:edit";
export default (files, ctx) => edit(files, ctx).setConst("src/money.js#DEFAULT_RATE", 0.09, { expectOld: 0.07 }).result();`,
  runtimeError: `export default () => { throw new RangeError("recipe bug"); };`,
  fetch: `export default async () => { await fetch("http://127.0.0.1:${PORT}/health"); return { changed: {}, deleted: [], renames: [] }; };`,
  random: `export default () => ({ changed: { "r.txt": String(Math.random()) }, deleted: [], renames: [] });`,
  syntax: `export default function (files { }`,
  hang: `export default () => new Promise(() => { setTimeout(() => {}, 60000); });`,
};

async function run(body) {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  const json = await res.json();
  json.rttMs = Math.round(performance.now() - t0);
  return json;
}
const strip = ({ ms, cacheId, rttMs, ...rest }) => rest;

async function main() {
  console.log(`starting wrangler dev on 127.0.0.1:${PORT} (inspector ${INSPECTOR})`);
  const server = await startWrangler({
    wranglerBin: join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"),
    cwd: join(ROOT, "test", "workerd"),
    port: PORT,
    inspectorPort: INSPECTOR,
    logFile: join(ROOT, "results", `wrangler-${PORT}.log`),
  });
  console.log(`ready in ${server.startMs} ms`);
  try {
    const files = fixtureRepo();
    const renamedTree = { ...files, ...(await runRecipeNode({ recipeSource: R.rename, files })).changed };
    const symbols = { "src/money.js#formatCurrency": "src/money.js#formatMoney" };

    console.log("\n== parity with runRecipeNode ==");
    const parity = [
      ["rename + addToModule", { recipeSource: R.rename, files }],
      ["already applied", { recipeSource: R.rename, files: renamedTree }],
      ["setConst + addParam + insertImport", { recipeSource: R.setConst, files }],
      ["symbol tracking (symbols map)", { recipeSource: R.symbols, files: renamedTree, symbols }],
      ["no symbols -> NeedsReplan", { recipeSource: R.symbols, files: renamedTree }],
      ["precondition -> NeedsReplan", { recipeSource: R.replan, files }],
      ["recipe throws", { recipeSource: R.runtimeError, files }],
    ];
    for (const [name, input] of parity) {
      const w = await run(input);
      const n = await runRecipeNode({ recipeSource: input.recipeSource, files: input.files, ctx: { symbols: input.symbols } });
      const same = JSON.stringify(strip(w)) === JSON.stringify(strip(n));
      const what = w.ok ? `ok, ${Object.keys(w.changed).length} changed${w.alreadyApplied ? ", alreadyApplied" : ""}` : w.needsReplan ? `needsReplan: ${w.needsReplan}` : `error: ${w.error}`;
      check(`parity: ${name}`, same, `${what} (worker ${w.ms} ms)`);
      if (!same) console.log("   worker:", JSON.stringify(strip(w)).slice(0, 400), "\n   node:  ", JSON.stringify(strip(n)).slice(0, 400));
    }
    const sym = await run({ recipeSource: R.symbols, files: renamedTree, symbols });
    check("symbol tracking imports the new name", sym.ok && /import \{ formatMoney \}/.test(sym.changed["src/receipt.js"] || ""), sym.changed?.["src/receipt.js"]?.split("\n")[0] ?? sym.error);
    const rp = await run({ recipeSource: R.replan, files });
    check("NeedsReplan surfaces as needsReplan", rp.ok === false && rp.needsReplan === "setConst: precondition failed: DEFAULT_RATE is 0.05, expected 0.07" && !rp.error, `needsReplan=${JSON.stringify(rp.needsReplan)}`);

    console.log("\n== isolation ==");
    const f = await run({ recipeSource: R.fetch, files });
    check("fetch() inside the recipe throws", f.ok === false && /not permitted|internet|outbound/i.test(f.error || ""), String(f.error).slice(0, 140));
    const rnd = await run({ recipeSource: R.random, files });
    check("Math.random() inside the recipe throws", rnd.ok === false && /Math\.random\(\) is not available/.test(rnd.error || ""), String(rnd.error).slice(0, 140));
    const syn = await run({ recipeSource: R.syntax, files });
    check("syntax error -> ok:false, phase load", syn.ok === false && syn.phase === "load", `${syn.phase}: ${String(syn.error).slice(0, 120)}`);
    const hang = await run({ recipeSource: R.hang, files, timeoutMs: 600 });
    check("hung recipe stops (deadline or hang detection)", hang.ok === false && (hang.phase === "timeout" || /hung|cancel/i.test(hang.error || "")), `${hang.phase}: ${String(hang.error).slice(0, 120)} after ${hang.ms} ms`);
    const bad = await run({ recipeSource: "", files });
    check("bad input -> phase input", bad.ok === false && bad.phase === "input", bad.error);

    console.log("\n== caching (LOADER.get keyed by code hash; files in the body) ==");
    const recipe = R.setConst.replace("0.07", "0.071");
    const a = await run({ recipeSource: recipe, files });
    const b = await run({ recipeSource: recipe, files });
    const other = { ...files, "src/money.js": files["src/money.js"].replace("DEFAULT_RATE = 0.05", "DEFAULT_RATE = 0.05 ") };
    const c = await run({ recipeSource: recipe, files: other });
    const d = await run({ recipeSource: R.rename, files });
    check("same recipe -> same cacheId", a.cacheId === b.cacheId && /^holdout-recipe-[0-9a-f]{32}$/.test(a.cacheId), a.cacheId);
    check("same recipe, different files -> same isolate id, own output", c.cacheId === a.cacheId && c.changed["src/money.js"] !== a.changed["src/money.js"] && c.ok, `${c.cacheId.slice(0, 20)}..., outputs differ`);
    check("different recipe -> different cacheId", d.cacheId !== a.cacheId, d.cacheId);
    check("warm run is not slower than cold", b.ms <= a.ms + 5, `cold ${a.ms} ms, warm ${b.ms} ms`);
    const lat = [];
    for (let i = 0; i < 10; i++) lat.push((await run({ recipeSource: recipe, files })).ms);
    lat.sort((x, y) => x - y);
    check("warm latency (10 runs)", true, `p50 ${lat[4]} ms, max ${lat[9]} ms`);
  } finally {
    const stop = await stopWrangler(server);
    check("server stopped, no leftover processes", stop.leftover.length === 0, stop.graceful ? "graceful SIGINT" : "SIGKILL after grace period");
  }
  const table = ["CHECK | RESULT | EVIDENCE", "--- | --- | ---", ...rows.map((r) => `${r.check} | ${r.result} | ${String(r.evidence).replace(/\|/g, "/")}`)].join("\n");
  mkdirSync(join(ROOT, "results"), { recursive: true });
  writeFileSync(join(ROOT, "results", "workerd-output.md"), `# test:workerd (${new Date().toISOString()})\n\n${table}\n`);
  console.log(`\n${rows.length - failures}/${rows.length} checks passed`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
