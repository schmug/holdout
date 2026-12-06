// Start/stop `wrangler dev` as a child process group, with no calls to Cloudflare.
import { spawn, execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WRANGLER = join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");

/** Environment that keeps wrangler/miniflare fully offline. */
export const OFFLINE_ENV = {
  WRANGLER_SEND_METRICS: "false", // no metrics to sparrow.cloudflare.com
  CF_SEND_TELEMETRY: "false",
  DO_NOT_TRACK: "1",
  CLOUDFLARE_CF_FETCH_ENABLED: "false", // miniflare would otherwise fetch workers.cloudflare.com/cf.json
  NO_COLOR: "1",
  FORCE_COLOR: "0",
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

/** Spawn `wrangler dev` in its own process group and wait until GET /health answers. */
export async function startServer({ port, inspectorPort, logFile, timeoutMs = 90_000 }) {
  hookCleanup();
  mkdirSync(dirname(logFile), { recursive: true });
  const fd = openSync(logFile, "w");
  const args = [
    WRANGLER, "dev", "--local",
    "--ip", "127.0.0.1", "--port", String(port),
    "--inspector-port", String(inspectorPort),
    "--show-interactive-dev-session=false",
    "--log-level", "log", // "log" includes console.log output from the parent and the Dynamic Workers
  ];
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...OFFLINE_ENV },
    detached: true, // new process group = child.pid, so the whole tree can be signalled
    stdio: ["ignore", fd, fd],
  });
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
      if (r.ok) return { url, pid: child.pid, port, logFile, startMs: Date.now() - t0 };
    } catch {}
    await sleep(150);
  }
  signalGroup(child.pid, "SIGKILL");
  throw new Error(`wrangler dev did not become healthy within ${timeoutMs}ms:\n${tail(logFile)}`);
}

/** Stop a server. Graceful: SIGINT only the wrangler process, so it disposes and reaps its workerd
 *  children itself (signalling the whole group leaves workerd zombies once wrangler exits first).
 *  Forced or on timeout: SIGKILL the whole group. Returns how it ended. */
export async function stopServer(server, { force = false, graceMs = 8000 } = {}) {
  const pgid = server.pid;
  if (force) signalGroup(pgid, "SIGKILL");
  else {
    try {
      process.kill(pgid, "SIGINT");
    } catch {}
  }
  let graceful = !force && (await waitGroupGone(pgid, graceMs));
  if (!graceful) {
    signalGroup(pgid, "SIGKILL");
    await waitGroupGone(pgid, 5000);
  }
  live.delete(pgid);
  return { graceful, leftover: groupMembers(pgid) };
}

/** Live (non-zombie) processes in a process group. */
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

function tail(file, n = 40) {
  try {
    return readFileSync(file, "utf8").split("\n").slice(-n).join("\n");
  } catch {
    return "";
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
