// Probe driver: start `cf dev` (cloudflare.config.ts + Vite plugin) on :8802, run the evaluator on
// the sample attempts through it, then stop it.   Run: python3 ../../scripts/reap.py node probe.mjs
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDir } from "../../scripts/lib/files.mjs";
import { OFFLINE_ENV, groupMembers, sleep } from "../../scripts/lib/server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE = join(HERE, "..", "..", "sample");
const LOG = join(HERE, "cf-dev.log");
const URL_ = "http://127.0.0.1:8802";

const fd = openSync(LOG, "w");
const child = spawn(join(HERE, "node_modules", ".bin", "cf"), ["dev"], {
  cwd: HERE,
  env: { ...process.env, ...OFFLINE_ENV },
  detached: true,
  stdio: ["ignore", fd, fd],
});
closeSync(fd);
const stop = async () => {
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 50 && groupMembers(child.pid).length; i++) await sleep(100);
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
};
process.on("SIGINT", async () => { await stop(); process.exit(130); });

try {
  const t0 = Date.now();
  let up = false;
  while (Date.now() - t0 < 90_000) {
    try { if ((await fetch(URL_ + "/health", { signal: AbortSignal.timeout(1000) })).ok) { up = true; break; } } catch {}
    await sleep(250);
  }
  if (!up) throw new Error("cf dev did not answer on :8802\n" + readFileSync(LOG, "utf8").slice(-3000));
  console.log(`cf dev healthy after ${Date.now() - t0}ms`);
  const tests = loadDir(join(SAMPLE, "tests", "visible"));
  const hiddenTests = loadDir(join(SAMPLE, "tests", "hidden"));
  for (const v of ["correct", "buggy", "gaming"]) {
    const files = loadDir(join(SAMPLE, "attempts", v));
    const r = await (await fetch(URL_ + "/evaluate", { method: "POST", body: JSON.stringify({ files, tests, hiddenTests }) })).json();
    console.log(v.padEnd(8), JSON.stringify({ ok: r.ok, visible: r.visible, hidden: r.hidden, loadMs: r.loadMs, runMs: r.runMs, error: r.error }));
  }
  const egress = await (await fetch(URL_ + "/evaluate", { method: "POST", body: JSON.stringify({
    files: { "src/x.js": "export const f = () => fetch('http://127.0.0.1:8802/health').then(() => 'reached', (e) => e.message);" },
    tests: { "test/x.test.js": "import { test, assert } from 'holdout:test'; import { f } from '../src/x.js'; test('egress', async (t) => { const m = await f(); t.diagnostic(m); assert.match(m, /not permitted/); });" },
  }) })).json();
  console.log("egress  ", JSON.stringify({ ok: egress.ok, diagnostic: egress.diagnostics?.[0]?.message?.slice(0, 90) }));
} finally {
  await stop();
  console.log("leftover processes:", groupMembers(child.pid).length);
}
