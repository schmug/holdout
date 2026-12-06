// Start/stop `wrangler dev --local` as its own process group, fully offline.
// (Adapted from eval-loader/scripts/lib/server.mjs.) Kills only the process group it started.
import { spawn, execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const OFFLINE_ENV = {
  WRANGLER_SEND_METRICS: "false",
  CF_SEND_TELEMETRY: "false",
  DO_NOT_TRACK: "1",
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  NO_COLOR: "1",
  FORCE_COLOR: "0",
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};

const live = new Set();
let hooked = false;
function hookCleanup() {
  if (hooked) return;
  hooked = true;
  const killAll = () => {
    for (const pgid of live) signalGroup(pgid, "SIGKILL");
  };
  process.on("exit", killAll);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      killAll();
      process.exit(130);
    });
  }
}

/** wrangler dev in `cwd` (where wrangler.jsonc lives), waiting until GET /health answers. */
export async function startWrangler({ wranglerBin, cwd, port, inspectorPort, logFile, timeoutMs = 90_000 }) {
  hookCleanup();
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "w");
  const args = [wranglerBin, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspectorPort), "--show-interactive-dev-session=false", "--log-level", "log"];
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...OFFLINE_ENV }, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  live.add(child.pid);
  let exited = null;
  child.on("exit", (code, signal) => (exited = { code, signal }));
  const url = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (exited) throw new Error(`wrangler dev exited early (${JSON.stringify(exited)}):\n${tail(logFile)}`);
    try {
      const r = await fetch(url + "/health", { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        await r.text();
        return { url, pid: child.pid, port, logFile, startMs: Date.now() - t0 };
      }
    } catch {}
    await sleep(150);
  }
  signalGroup(child.pid, "SIGKILL");
  live.delete(child.pid);
  throw new Error(`wrangler dev did not become healthy within ${timeoutMs}ms:\n${tail(logFile)}`);
}

/** SIGINT the wrangler process (it disposes workerd), then SIGKILL the group if anything is left. */
export async function stopWrangler(server, { graceMs = 8000 } = {}) {
  const pgid = server.pid;
  try {
    process.kill(pgid, "SIGINT");
  } catch {}
  let graceful = await waitGroupGone(pgid, graceMs);
  if (!graceful) {
    signalGroup(pgid, "SIGKILL");
    await waitGroupGone(pgid, 5000);
  }
  live.delete(pgid);
  return { graceful, leftover: groupMembers(pgid) };
}

export function groupMembers(pgid) {
  try {
    const out = execFileSync("ps", ["-eo", "pid=,pgid=,stat=,args="], { encoding: "utf8" });
    return out
      .split("\n")
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length >= 3 && Number(p[1]) === pgid && !p[2].startsWith("Z"))
      .map((p) => `${p[0]} ${p.slice(3).join(" ").slice(0, 80)}`);
  } catch {
    return [];
  }
}

function signalGroup(pgid, sig) {
  try {
    process.kill(-pgid, sig);
  } catch {}
}

async function waitGroupGone(pgid, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (groupMembers(pgid).length === 0) return true;
    await sleep(100);
  }
  return groupMembers(pgid).length === 0;
}

export function tail(file, n = 40) {
  try {
    return readFileSync(file, "utf8").split("\n").slice(-n).join("\n");
  } catch {
    return "";
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export { join };
