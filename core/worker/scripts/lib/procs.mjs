// Start/stop the local stack: the Artifacts emulator and `wrangler dev --local` for the holdout Worker.
// Every child runs in its own process group so it (and only it) can be signalled; nothing here uses
// pattern-based kills. Run the calling script under scripts/reap.py so orphaned workerd processes
// are reaped (wrangler leaves zombies behind otherwise).
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SPIKE = path.resolve(ROOT, '..', '..');
export const EMULATOR = path.join(SPIKE, 'emulator', 'server.mjs');
export const WRANGLER = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
export const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
export const API_TOKEN = 'local-dev-token';
export const PORTS = { emulator: 8820, worker: 8788, inspector: 8829 };

/** Keeps wrangler/miniflare offline (no metrics, no cf.json download). */
export const OFFLINE_ENV = {
  WRANGLER_SEND_METRICS: 'false',
  CF_SEND_TELEMETRY: 'false',
  DO_NOT_TRACK: '1',
  CLOUDFLARE_CF_FETCH_ENABLED: 'false',
  NO_COLOR: '1',
  FORCE_COLOR: '0',
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Host env minus the sandbox's injected git config; loopback bypasses the proxy. */
export function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(k)) continue;
    env[k] = v;
  }
  const np = new Set(String(env.NO_PROXY || env.no_proxy || '').split(',').filter(Boolean));
  np.add('127.0.0.1');
  np.add('localhost');
  env.NO_PROXY = env.no_proxy = [...np].join(',');
  return { ...env, ...extra };
}

const live = new Map(); // pgid -> name
let hooked = false;
function hookCleanup() {
  if (hooked) return;
  hooked = true;
  const killAll = () => {
    for (const pgid of live.keys()) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {}
    }
  };
  process.on('exit', killAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      killAll();
      process.exit(130);
    });
  }
}

export function groupMembers(pgid) {
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,pgid=,stat=,args='], { encoding: 'utf8' });
    return out
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length >= 3 && Number(p[1]) === pgid && !p[2].startsWith('Z'))
      .map((p) => `${p[0]} ${p.slice(3).join(' ').slice(0, 100)}`);
  } catch {
    return [];
  }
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
    return fs.readFileSync(file, 'utf8').split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}

async function portFree(port) {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

/** `webhook: null` starts the emulator without event delivery (receipts + polling only). */
export async function startEmulator({ port = PORTS.emulator, webhook = `http://127.0.0.1:${PORTS.worker}/events`, logFile, dataDir, extraArgs = [] } = {}) {
  hookCleanup();
  if (!(await portFree(port))) throw new Error(`port ${port} is busy (another emulator running?)`);
  const ownsData = !dataDir;
  dataDir ||= await fsp.mkdtemp(path.join(os.tmpdir(), 'holdout-emu-'));
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  // The Worker subscribes to push events only (like an Artifacts event subscription filtered by
  // type); deliveries run 8 at a time, in order per repo.
  const hook = webhook ? ['--webhook', webhook, '--webhook-backoff-ms', '200', '--webhook-concurrency', '8', '--webhook-events', 'pushed'] : [];
  const args = [EMULATOR, '--port', String(port), '--data', dataDir, '--account', ACCOUNT_ID, '--api-token', API_TOKEN, ...hook, ...extraArgs];
  // EMULATOR_CPU_PROF=<dir>: V8 CPU profile of the emulator's main thread, written when it exits
  const nodeArgs = process.env.EMULATOR_CPU_PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.EMULATOR_CPU_PROF}`] : [];
  const child = spawn(process.execPath, [...nodeArgs, ...args], { env: cleanEnv(), detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  live.set(child.pid, 'emulator');
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  const banner = `listening on http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    if (exited) throw new Error(`emulator exited early ${JSON.stringify(exited)}:\n${tail(logFile)}`);
    if (tail(logFile, 200).includes(banner)) {
      return { name: 'emulator', pid: child.pid, port, baseUrl: `http://127.0.0.1:${port}`, dataDir, logFile, startMs: Date.now() - t0, cleanup: ownsData ? [dataDir] : [] };
    }
    await sleep(50);
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
  throw new Error(`emulator not ready in 15s:\n${tail(logFile)}`);
}

/**
 * `wrangler dev` for the holdout Worker.
 *   vars      extra plain-text vars (--var KEY:VALUE; values are not secrets)
 *   config    wrangler config file (default wrangler.jsonc = emulator mode)
 *   local     true (default): `--local`, everything simulated. false: local runtime WITH remote
 *             bindings: `--local` would disable them (wrangler sets dev.remote=false), and the
 *             Artifacts binding has no local simulator. Needed for wrangler.real.jsonc.
 *   extraEnv  e.g. CLOUDFLARE_CF_AUTH=true (remote bindings use your `cf auth login` session),
 *             CLOUDFLARE_ACCOUNT_ID
 */
export async function startWorker({ port = PORTS.worker, inspectorPort = PORTS.inspector, logFile, timeoutMs = 120_000, persistTo, vars = {}, config, local = true, extraEnv = {} } = {}) {
  hookCleanup();
  if (!(await portFree(port))) throw new Error(`port ${port} is busy (another worker running?)`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  // Durable Object storage must start empty whenever the emulator does (fresh data dir per run).
  const ownsPersist = !persistTo;
  persistTo ||= await fsp.mkdtemp(path.join(os.tmpdir(), 'holdout-do-'));
  const fd = fs.openSync(logFile, 'w');
  const args = [
    WRANGLER, 'dev', ...(local ? ['--local'] : []), ...(config ? ['--config', config] : []),
    '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspectorPort),
    '--show-interactive-dev-session=false', '--log-level', 'log', '--persist-to', persistTo,
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ];
  const child = spawn(process.execPath, args, { cwd: ROOT, env: cleanEnv({ ...OFFLINE_ENV, ...extraEnv }), detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  live.set(child.pid, 'wrangler');
  let exited = null;
  child.on('exit', (code, signal) => (exited = { code, signal }));
  const url = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (exited) throw new Error(`wrangler dev exited early ${JSON.stringify(exited)}:\n${tail(logFile)}`);
    try {
      const r = await fetch(url + '/health', { signal: AbortSignal.timeout(1000) });
      if (r.ok) return { name: 'wrangler', pid: child.pid, port, url, logFile, persistTo, startMs: Date.now() - t0, cleanup: ownsPersist ? [persistTo] : [] };
    } catch {}
    await sleep(200);
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {}
  throw new Error(`wrangler dev not healthy in ${timeoutMs}ms:\n${tail(logFile)}`);
}

/** Graceful stop: SIGINT (wrangler) / SIGTERM (emulator) to the leader, then SIGKILL the group. */
export async function stop(proc, { graceMs = 8000 } = {}) {
  if (!proc) return { graceful: true, leftover: [] };
  const pgid = proc.pid;
  try {
    process.kill(pgid, proc.name === 'wrangler' ? 'SIGINT' : 'SIGTERM');
  } catch {}
  let graceful = await waitGroupGone(pgid, graceMs);
  if (!graceful) {
    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {}
    await waitGroupGone(pgid, 5000);
  }
  live.delete(pgid);
  const leftover = groupMembers(pgid);
  if (!leftover.length) for (const d of proc.cleanup ?? []) await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  return { graceful, leftover };
}

export function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
