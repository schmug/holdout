// workerd smoke + perf driver (`npm run smoke:workerd`, which runs this under reap.py).
//
// 1. Starts the Artifacts emulator (harness, ports 8790-8799) and seeds: trunk `app` (live,
//    verified), a fork `app--att_1` with an agent's attempt (incl. .holdout/), and a trunk commit
//    made after the fork; plus the generated perf repo (bench/gen.ts).
// 2. Starts `wrangler dev` (4.147.0) on 127.0.0.1:8810 (inspector 8811) as its own process group.
// 3. POST /smoke: the Worker fetches, reads, merges, commits with trailers, pushes with CAS
//    (a stale push must be rejected), adds an evidence note and pushes it.
//    Everything is verified here with the real git CLI.
// 4. POST /perf x N in workerd (heap via the inspector protocol) and the same workload in Node.
// 5. Stops wrangler and the emulator; exits non-zero on any failure.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
// @ts-ignore: ws ships no types here; it is wrangler's own WebSocket client (devDependency)
import WebSocket from "ws";
import { generatePerfRepo } from "../bench/gen.ts";
import { nodePerf } from "../bench/perf-node.ts";
import { median, type PerfResult } from "../bench/perf-core.ts";
import { type Ctx, createRepo, setup, teardown, WorkTree } from "../test/helpers.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const PORT = 8810;
const INSPECTOR = 8811;
const BASE = `http://127.0.0.1:${PORT}`;
const RUNS = Number(process.env.PERF_RUNS ?? 5);
const LOG_DIR = path.join(HERE, ".logs");

const checks: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string) {
  checks.push({ name, ok, detail });
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

// ---------------------------------------------------------------------------------------------
// wrangler dev as a process group
// ---------------------------------------------------------------------------------------------

interface Server {
  pid: number;
  logFile: string;
  startMs: number;
}

/** wrangler needs no network here: drop proxy settings so nothing can leave the machine. */
function noProxyEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (/^(https?|all|global_agent_https?)_proxy$/i.test(k)) delete env[k];
  env.NO_PROXY = env.no_proxy = "127.0.0.1,localhost";
  return env;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startWrangler(): Promise<Server> {
  for (const p of [PORT, INSPECTOR]) if (!(await portFree(p))) throw new Error(`port ${p} is busy`);
  await fsp.mkdir(LOG_DIR, { recursive: true });
  const logFile = path.join(LOG_DIR, "wrangler.log");
  const fd = fs.openSync(logFile, "w");
  const t0 = Date.now();
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"), "dev", "--local", "--ip", "127.0.0.1", "--port", String(PORT), "--inspector-port", String(INSPECTOR), "--show-interactive-dev-session=false", "--log-level", "log"],
    {
      cwd: HERE,
      detached: true, // own process group: pgid = child.pid
      stdio: ["ignore", fd, fd],
      env: {
        ...noProxyEnv(),
        WRANGLER_SEND_METRICS: "false",
        CF_SEND_TELEMETRY: "false",
        DO_NOT_TRACK: "1",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
        NO_COLOR: "1",
        FORCE_COLOR: "0",
      },
    },
  );
  fs.closeSync(fd);
  const pid = child.pid!;
  let exited = false;
  child.on("exit", () => (exited = true));
  const kill = () => {
    if (groupAlive(pid)) process.kill(-pid, "SIGKILL");
  };
  process.on("exit", kill);
  onSignal = kill;
  while (Date.now() - t0 < 120_000) {
    if (exited) throw new Error(`wrangler exited early:\n${fs.readFileSync(logFile, "utf8").slice(-3000)}`);
    try {
      const r = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return { pid, logFile, startMs: Date.now() - t0 };
    } catch {
      /* not yet */
    }
    await sleep(200);
  }
  kill();
  throw new Error(`wrangler did not become ready:\n${fs.readFileSync(logFile, "utf8").slice(-3000)}`);
}

async function stopWrangler(s: Server): Promise<{ graceful: boolean }> {
  try {
    process.kill(s.pid, "SIGINT"); // wrangler disposes its workerd children itself
  } catch {
    /* gone */
  }
  const t0 = Date.now();
  while (groupAlive(s.pid) && Date.now() - t0 < 10_000) await sleep(100);
  const graceful = !groupAlive(s.pid);
  if (!graceful) {
    process.kill(-s.pid, "SIGKILL");
    while (groupAlive(s.pid) && Date.now() - t0 < 15_000) await sleep(100);
  }
  return { graceful };
}

// ---------------------------------------------------------------------------------------------
// inspector (heap usage of the workerd isolate)
// ---------------------------------------------------------------------------------------------

class Inspector {
  private ws: any;
  private id = 0;
  private pending = new Map<number, (v: any) => void>();
  static async connect(): Promise<Inspector> {
    const i = new Inspector();
    i.ws = new WebSocket(`ws://127.0.0.1:${INSPECTOR}/ws`);
    await new Promise<void>((resolve, reject) => {
      i.ws.once("open", () => resolve());
      i.ws.once("error", reject);
    });
    i.ws.on("message", (d: Buffer) => {
      const m = JSON.parse(d.toString());
      if (m.id && i.pending.has(m.id)) {
        i.pending.get(m.id)!(m.result ?? m.error);
        i.pending.delete(m.id);
      }
    });
    return i;
  }
  call(method: string, params: object = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  /**
   * Isolate heap in use. workerd answers HeapProfiler.collectGarbage only when the isolate next
   * handles an event, so a GC request is followed by a GET /health to let it run.
   */
  async heap(gc = false): Promise<number> {
    if (gc) {
      const done = this.call("HeapProfiler.collectGarbage");
      await fetch(`${BASE}/health`);
      await Promise.race([done, sleep(5000)]);
    }
    const r = await this.call("Runtime.getHeapUsage");
    return r.usedSize as number;
  }
  close() {
    this.ws.close();
  }
}

const mb = (n: number) => Math.round((n / 1048576) * 10) / 10;

async function post(p: string, body: unknown): Promise<any> {
  const res = await fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await res.text();
  try {
    return { status: res.status, ...JSON.parse(text) };
  } catch {
    return { status: res.status, text };
  }
}

// ---------------------------------------------------------------------------------------------
// smoke scenario
// ---------------------------------------------------------------------------------------------

const MATH_V1 = [
  "// math helpers",
  "export function add(a, b) {",
  "  return a + b;",
  "}",
  "",
  "export function sub(a, b) {",
  "  return a - b;",
  "}",
  "",
  "export function mul(a, b) {",
  "  return a * b;",
  "}",
  "",
].join("\n");

async function seedSmoke(ctx: Ctx) {
  const trunk = await createRepo(ctx, "app");
  const wt = await WorkTree.init(ctx, "app-trunk");
  const base = await wt.commit(
    {
      "README.md": "# app\n",
      "src/math.js": MATH_V1,
      "src/pricing.js": "export const DEFAULT_RATE = 0.05;\n",
      "test/math.test.js": "import { test, assert } from 'holdout:test';\nimport { add } from '../src/math.js';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
    },
    "seed",
  );
  await wt.push(trunk, "live");
  await wt.push(trunk, "live:refs/heads/verified");

  // the attempt's fork (default branch only) and the agent's push to it
  const fr = await ctx.api("POST", "/repos/app/fork", { name: "app--att_1" });
  if (fr.status !== 200) throw new Error(`fork: ${fr.text}`);
  const fork = { url: fr.json.result.remote as string, token: fr.json.result.token as string };
  const forkAuth = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Bearer ${fork.token}` };
  const agent = await WorkTree.init(ctx, "agent");
  await agent.git(["fetch", "-q", fork.url, "live:refs/remotes/fork/live"], forkAuth);
  await agent.git(["checkout", "-q", "-b", "work", "refs/remotes/fork/live"]);
  const attemptTip = await agent.commit(
    {
      "src/math.js": MATH_V1.replace("export function add(a, b) {", "export function sum(a, b) {"),
      "test/math.test.js": "import { test, assert } from 'holdout:test';\nimport { sum } from '../src/math.js';\ntest('adds', () => assert.equal(sum(2, 3), 5));\n",
      ".holdout/recipe.mjs": 'import { edit } from "holdout:edit";\nexport const meta = { kind: "codemod", targets: ["src/math.js#add"] };\nexport default async function apply(files, ctx) {\n  const e = edit(files, ctx);\n  e.renameExport("src/math.js#add", "sum");\n  return e.result();\n}\n',
      ".holdout/meta.json": JSON.stringify({ intentId: "int_7f3a", attemptId: "att_19c2", agentId: "agent:alice", model: "model:trusted-1", keyId: "key:alice-2026", recipeKind: "codemod", summary: "Rename add to sum across the module and its tests" }) + "\n",
    },
    "Rename add to sum\n\nIntent-Id: int_7f3a\nAttempt-Id: att_19c2\nAgent-Id: agent:alice\nModel: model:trusted-1\nKey-Id: key:alice-2026",
  );
  await agent.git(["push", "-q", fork.url, "work:refs/heads/live"], forkAuth);

  // the trunk moves on after the fork: another file, and the bottom of math.js
  await wt.git(["checkout", "-q", "live"]);
  const liveTip = await wt.commit({ "src/pricing.js": "export const DEFAULT_RATE = 0.07;\n", "src/math.js": MATH_V1.replace("  return a * b;", "  return a * b; // product") }, "Raise default rate; comment mul");
  await wt.push(trunk, "live");
  return { trunk, fork, base, attemptTip, liveTip, wt };
}

async function verifySmoke(ctx: Ctx, s: Awaited<ReturnType<typeof seedSmoke>>, r: any) {
  check("POST /smoke ok", r.status === 200 && r.ok === true, r.error ? `${r.error}\n${r.stack ?? ""}` : undefined);
  if (r.status !== 200) return;
  check("stale expectedOld rejected by the server", r.stale.ok === false && /failed|lock/i.test(r.stale.results[0].reason ?? ""), `reason="${r.stale.results[0].reason}"; remote: ${r.stale.remoteMessages ?? "-"}`);
  check("CAS push of live succeeded", r.landed.ok === true);
  check("notes push succeeded", r.notes.push.ok === true);
  const clone = await WorkTree.clone(ctx, s.trunk, "verify-trunk");
  await clone.git(["fetch", "-q", "origin", "refs/notes/evidence:refs/notes/evidence"], s.trunk.authEnv);
  const live = (await clone.git(["rev-parse", "origin/live"])).trim();
  check("remote live == landed commit", live === r.commit, `${live} vs ${r.commit}`);
  check("landed commit's parent == previous live", (await clone.git(["rev-parse", `${r.commit}^`])).trim() === s.liveTip);
  const math = await clone.git(["show", `${r.commit}:src/math.js`]);
  check("merge kept both sides (sum rename + trunk comment)", math.includes("export function sum(a, b)") && math.includes("return a * b; // product"));
  check("trunk-only change kept", (await clone.git(["show", `${r.commit}:src/pricing.js`])).includes("0.07"));
  const tree = await clone.git(["ls-tree", "-r", "--name-only", r.commit]);
  check(".holdout/ not landed", !tree.includes(".holdout"), tree.trim().split("\n").join(", "));
  const body = await clone.git(["log", "-1", "--format=%B", r.commit]);
  const parsed = (await clone.git(["interpret-trailers", "--parse"], {}, body))
    .trim()
    .split("\n")
    .map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]);
  check("trailers parse with git interpret-trailers --parse", JSON.stringify(parsed) === JSON.stringify(r.trailers), parsed.map((p) => p.join(": ")).join(" | "));
  const note = await clone.git(["notes", "--ref=evidence", "show", r.commit]);
  check("evidence note readable with git notes --ref=evidence show", note === r.notes.body);
  const fsck = await clone.gitRaw(["fsck", "--strict", "--no-dangling"]);
  check("git fsck --strict clean", fsck.code === 0, fsck.stderr.trim() || undefined);
  const gitBlame = (await clone.git(["blame", "--first-parent", "--porcelain", r.commit, "--", "src/math.js"]))
    .split("\n")
    .map((l) => /^([0-9a-f]{40}) \d+ (\d+)/.exec(l))
    .filter(Boolean)
    .map((m) => ({ line: Number(m![2]), commit: m![1] }))
    .sort((a, b) => a.line - b.line);
  check("blame in workerd == git blame --first-parent", JSON.stringify(gitBlame) === JSON.stringify(r.blame));
  const gitLog = (await clone.git(["log", "--first-parent", "--format=%H", r.commit])).trim().split("\n");
  check("log firstParent in workerd == git log --first-parent", JSON.stringify(gitLog) === JSON.stringify(r.log));
  check("verified untouched", (await clone.git(["rev-parse", "origin/verified"])).trim() === s.base);
}

// ---------------------------------------------------------------------------------------------

let onSignal: (() => void) | null = null;
let signalCtx: Ctx | undefined;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    onSignal?.();
    void teardown(signalCtx).finally(() => process.exit(130));
  });
}

async function main() {
  const results: any = { date: new Date().toISOString(), nodeVersion: process.version, wrangler: "4.147.0", compatibility_date: "2026-09-30" };
  let ctx: Ctx | undefined;
  let server: Server | undefined;
  let inspector: Inspector | undefined;
  try {
    ctx = await setup("holdout");
    signalCtx = ctx;
    console.log(`emulator on ${ctx.emu.baseUrl}`);
    const s = await seedSmoke(ctx);
    const fx = await generatePerfRepo(ctx, "perf");
    console.log(`perf fixture: ${fx.files} files, ${fx.commits} commits, ${fx.bigFile} = ${fx.bigLines} lines`);
    results.fixture = { files: fx.files, commits: fx.commits, bigFile: fx.bigFile, bigLines: fx.bigLines };

    server = await startWrangler();
    console.log(`wrangler dev ready in ${server.startMs} ms (pgid ${server.pid})`);
    results.wranglerStartMs = server.startMs;

    console.log("\n== smoke (workerd) ==");
    const t0 = performance.now();
    const r = await post("/smoke", { trunk: s.trunk.remote, fork: s.fork, attemptBase: s.base, intent: { id: "int_7f3a", title: "Rename add to sum" } });
    results.smoke = { requestMs: Math.round(performance.now() - t0), steps: r.steps, stats: r.stats, stale: r.stale, commit: r.commit };
    console.log(`  first request ${results.smoke.requestMs} ms; steps: ${(r.steps ?? []).map((x: any) => `${x.name} ${x.ms}`).join(", ")}`);
    await verifySmoke(ctx, s, r);

    console.log(`\n== perf: workerd (${RUNS} runs, fresh engine per run) ==`);
    inspector = await Inspector.connect();
    const wd: PerfResult[] = [];
    let peak = 0;
    let retained = 0;
    let baseline = 0;
    for (let i = 0; i < RUNS; i++) {
      baseline = await inspector.heap(true);
      let sampling = true;
      let max = baseline;
      const sampler = (async () => {
        while (sampling) {
          max = Math.max(max, await inspector!.heap(false));
          await sleep(10);
        }
      })();
      const pr = await post("/perf", { trunk: fx.trunk.remote, fork: fx.fork.remote, base: fx.base, bigFile: fx.bigFile, runId: `wd-${Date.now()}-${i}` });
      sampling = false;
      await sampler;
      if (pr.status !== 200) throw new Error(`perf failed in workerd: ${pr.error}\n${pr.stack}`);
      const withEngine = await inspector.heap(true);
      await post("/release", {});
      const without = await inspector.heap(true);
      peak = Math.max(peak, max - baseline);
      retained = Math.max(retained, withEngine - without);
      wd.push(pr);
      console.log(`  run ${i + 1}: ${Object.entries(pr.ms).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    }
    const keys = Object.keys(wd[0].ms);
    results.workerd = {
      median: Object.fromEntries(keys.map((k) => [k, median(wd.map((x) => x.ms[k]))])),
      counts: wd[0].counts,
      stats: wd[0].stats,
      memory: { isolateHeapBaselineMB: mb(baseline), peakHeapDeltaMB: mb(peak), retainedHeapMB: mb(retained) },
      runs: wd.map((x) => x.ms),
    };
    check("perf in workerd: 5 workloads completed", wd.length === RUNS);

    console.log(`\n== perf: Node ${process.version} (${RUNS} runs) ==`);
    const np = await nodePerf(fx, RUNS);
    results.node = { median: np.median, counts: np.runs[0].counts, stats: np.runs[0].stats, memory: np.memory, runs: np.runs.map((x) => x.ms) };
    for (const [i, x] of np.runs.entries()) console.log(`  run ${i + 1}: ${Object.entries(x.ms).map(([k, v]) => `${k} ${v}`).join(", ")}`);

    console.log("\n== median ms (workerd vs node) ==");
    console.log(`  ${"step".padEnd(12)} ${"workerd".padStart(9)} ${"node".padStart(9)}`);
    for (const k of keys) console.log(`  ${k.padEnd(12)} ${String(results.workerd.median[k]).padStart(9)} ${String(results.node.median[k]).padStart(9)}`);
    console.log(`  memory workerd: ${JSON.stringify(results.workerd.memory)}`);
    console.log(`  memory node:    ${JSON.stringify(results.node.memory)}`);
  } catch (e) {
    check("driver completed", false, String((e as Error)?.stack ?? e));
  } finally {
    inspector?.close();
    if (server) {
      const st = await stopWrangler(server);
      results.wranglerStop = st;
      check("wrangler stopped, process group gone", !groupAlive(server.pid), st.graceful ? "graceful" : "killed");
    }
    await teardown(ctx);
    signalCtx = undefined;
    for (const p of [PORT, INSPECTOR]) check(`port ${p} released`, await portFree(p));
    if (ctx) check(`emulator port ${ctx.emu.port} released`, await portFree(ctx.emu.port));
    results.checks = checks;
    await fsp.writeFile(path.join(HERE, "results.json"), JSON.stringify(results, null, 2) + "\n");
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${failed.length ? `; FAILED: ${failed.map((f) => f.name).join("; ")}` : ""}`);
  process.exitCode = failed.length ? 1 : 0;
}

await main();
