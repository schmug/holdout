// harness.mjs: helpers for running the emulator from tests (used by ./test, reusable by
// holdout's own tests). Node-only.
//
//   const receiver = await startWebhookReceiver();
//   const emu = await startEmulatorProcess({ webhooks: [receiver.url] });
//   ... emu.baseUrl, emu.apiBase(ns), emu.output ...
//   await emu.stop(); await receiver.close();

import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_PATH = fileURLToPath(new URL('./server.mjs', import.meta.url));
export const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
export const API_TOKEN = 'local-dev-token';
export const PORT_RANGE = [8790, 8791, 8792, 8793, 8794, 8795, 8796, 8797, 8798, 8799];
export const ZERO_OID = '0'.repeat(40);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeoutMs = 10_000, intervalMs = 25, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${message}`);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (e) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function isPortFree(port, host = '127.0.0.1') {
  const s = net.createServer();
  try {
    await listen(s, port, host);
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}

/** Binds `server` to the first free port in `ports` (binding is the probe, so no race). */
export async function listenOnFreePort(server, ports = PORT_RANGE, host = '127.0.0.1') {
  for (const p of ports) {
    try {
      await listen(server, p, host);
      return p;
    } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
    }
  }
  throw new Error(`no free port in ${ports[0]}-${ports[ports.length - 1]}`);
}

/** Environment for child processes: host env minus injected git config, no proxy for loopback. */
export function sanitizedEnv(extra = {}) {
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

/**
 * Starts `node server.mjs` as a child process on the first free port in `ports`.
 * Readiness is the "listening on" banner from *this* child (so a port race with another
 * process can never be mistaken for success).
 */
export async function startEmulatorProcess({
  ports = PORT_RANGE,
  dataDir,
  webhooks = [],
  account = ACCOUNT_ID,
  apiToken = API_TOKEN,
  extraArgs = [],
  env,
  readyTimeoutMs = 15_000,
} = {}) {
  const ownsData = !dataDir;
  dataDir ||= await fsp.mkdtemp(path.join(os.tmpdir(), 'artifacts-emu-data-'));
  for (const port of ports) {
    if (!(await isPortFree(port))) continue;
    const args = [
      SERVER_PATH,
      '--port', String(port),
      '--data', dataDir,
      '--account', account,
      '--api-token', apiToken,
      ...webhooks.flatMap((w) => ['--webhook', w]),
      ...extraArgs,
    ];
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? sanitizedEnv() });
    let output = '';
    let exited = null;
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const exitPromise = new Promise((resolve) => child.on('exit', (code, signal) => resolve((exited = { code, signal }))));
    const banner = `listening on http://127.0.0.1:${port}`;
    const deadline = Date.now() + readyTimeoutMs;
    while (!exited && !output.includes(banner) && Date.now() < deadline) await sleep(20);
    if (exited) {
      if (/EADDRINUSE/.test(output)) continue;
      throw new Error(`emulator exited during startup (${JSON.stringify(exited)}):\n${output}`);
    }
    if (!output.includes(banner)) {
      child.kill('SIGKILL');
      throw new Error(`emulator did not become ready in ${readyTimeoutMs}ms:\n${output}`);
    }
    const baseUrl = `http://127.0.0.1:${port}`;
    return {
      port,
      baseUrl,
      dataDir,
      account,
      apiToken,
      child,
      get output() {
        return output;
      },
      get exited() {
        return exited;
      },
      apiBase(ns) {
        return `${baseUrl}/client/v4/accounts/${account}/artifacts/namespaces/${ns}`;
      },
      gitUrl(ns, repo) {
        return `${baseUrl}/git/${ns}/${repo}.git`;
      },
      async stop({ timeoutMs = 8000, removeData = ownsData } = {}) {
        if (!exited) {
          child.kill('SIGTERM');
          const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
          await exitPromise;
          clearTimeout(t);
          // EMULATOR_LOG_DIR=/some/dir keeps each emulator's log after the run.
          if (process.env.EMULATOR_LOG_DIR) {
            await fsp.mkdir(process.env.EMULATOR_LOG_DIR, { recursive: true });
            await fsp.writeFile(path.join(process.env.EMULATOR_LOG_DIR, `emulator-${port}-${Date.now()}.log`), output);
          }
        }
        if (removeData) await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => {});
        return exited;
      },
    };
  }
  throw new Error(`no free port for the emulator in ${ports[0]}-${ports[ports.length - 1]}`);
}

/**
 * Dummy event receiver. Records every delivery attempt; `failNext(match, times, status)`
 * makes matching deliveries fail so retries can be observed.
 */
export async function startWebhookReceiver({ ports = PORT_RANGE, pathname = '/events' } = {}) {
  const attempts = [];
  const rules = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let event = null;
      try {
        event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        /* keep null */
      }
      const rule = rules.find((r) => r.remaining > 0 && r.match(event, req));
      const status = rule ? rule.status : 200;
      if (rule) rule.remaining--;
      attempts.push({ at: Date.now(), url: req.url, headers: req.headers, event, status });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: status < 300 }));
    });
  });
  const port = await listenOnFreePort(server, ports);
  const sockets = new Set();
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  return {
    port,
    url: `http://127.0.0.1:${port}${pathname}`,
    attempts,
    /** Successfully accepted events (2xx), in arrival order. */
    get events() {
      return attempts.filter((a) => a.status < 300).map((a) => a.event);
    },
    failNext(match, times = 1, status = 500) {
      rules.push({ match, remaining: times, status });
    },
    async waitForEvent(pred, opts = {}) {
      return waitFor(() => this.events.find(pred), { message: 'webhook event', ...opts });
    },
    async close() {
      await new Promise((r) => {
        server.close(() => r());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// git CLI helpers (isolated config: no signing, no host credential helpers/proxies)
// ---------------------------------------------------------------------------

export function makeGitEnv(baseDir) {
  const home = path.join(baseDir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const cfg = path.join(baseDir, 'gitconfig');
  fs.writeFileSync(
    cfg,
    [
      '[user]', '\tname = Test Agent', '\temail = agent@example.com',
      '[commit]', '\tgpgsign = false',
      '[tag]', '\tgpgsign = false',
      '[init]', '\tdefaultBranch = main',
      '[advice]', '\tdetachedHead = false',
      '[credential]', '\thelper =',
      '[push]', '\tnegotiate = false',
      // no detached background gc/maintenance after fetch: it wrote into .git/objects while callers
      // deleted the temp dir (ENOTEMPTY in core/worker e2e audit clones)
      '[gc]', '\tauto = 0', '\tautoDetach = false',
      '[maintenance]', '\tauto = false',
      '[fetch]', '\twriteCommitGraph = false',
      '',
    ].join('\n'),
  );
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: cfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    LANG: 'C',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  return env;
}

/** Bearer auth via the GIT_CONFIG_COUNT environment mechanism (http.extraHeader). */
export function bearerEnv(token) {
  return { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Bearer ${token}` };
}

export const tokenSecret = (token) => String(token).split('?')[0];

export function basicUrl(remote, token, user = 'agent') {
  const u = new URL(remote);
  u.username = user;
  u.password = tokenSecret(token);
  return u.toString();
}

export function git(args, { cwd, env, input, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(t);
      const stdoutBuf = Buffer.concat(out);
      resolve({ code, stdout: stdoutBuf.toString('utf8'), stdoutBuf, stderr: err });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

export async function gitOk(args, opts) {
  const r = await git(args, opts);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}):\n${r.stderr}`);
  return r;
}

/** Writes files ({path: content}) into a work tree and commits them. Returns the new HEAD. */
export async function commitFiles(cwd, env, files, message) {
  for (const [p, content] of Object.entries(files)) {
    const full = path.join(cwd, p);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content);
  }
  await gitOk(['add', '-A'], { cwd, env });
  await gitOk(['commit', '-q', '-m', message], { cwd, env });
  return (await gitOk(['rev-parse', 'HEAD'], { cwd, env })).stdout.trim();
}

// ---------------------------------------------------------------------------
// REST helper
// ---------------------------------------------------------------------------

export function restClient(emu, ns, { apiToken = emu.apiToken } = {}) {
  const base = emu.apiBase(ns);
  return async function call(method, p, body, { headers = {}, raw = false, auth = true } = {}) {
    const h = { ...headers };
    if (auth) h.authorization = `Bearer ${apiToken}`;
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    if (raw) return res;
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, json, text, headers: res.headers };
  };
}

/** PIDs of live processes whose environment contains `needle` (Linux /proc only). */
export async function findProcessesWithEnv(needle) {
  if (process.platform !== 'linux') return [];
  const pids = [];
  for (const d of await fsp.readdir('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      const env = await fsp.readFile(`/proc/${d}/environ`, 'latin1');
      if (env.includes(needle)) pids.push(Number(d));
    } catch {
      /* gone or not readable */
    }
  }
  return pids;
}

// ---------------------------------------------------------------------------
// pkt-line helpers (for raw smart-HTTP requests)
// ---------------------------------------------------------------------------

export function pkt(s) {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s);
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]);
}
export const FLUSH = Buffer.from('0000');
export const DELIM = Buffer.from('0001');

export function parsePktLines(buf) {
  const lines = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    const len = parseInt(buf.toString('latin1', i, i + 4), 16);
    if (Number.isNaN(len)) break;
    if (len < 4) {
      lines.push({ special: len });
      i += 4;
      continue;
    }
    lines.push({ data: buf.subarray(i + 4, i + len) });
    i += len;
  }
  return lines;
}
