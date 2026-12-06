#!/usr/bin/env node
// probe.mjs: measures real Cloudflare Artifacts behaviour for holdout, replacing the emulator's
// guesses with numbers. Run it through ./run-probe.sh, which starts the local probe Worker
// (src/index.ts under `cf dev`, real ARTIFACTS binding) and cleans up afterwards.
//
// What it does: creates a handful of repos named probe-<UTC timestamp>-<4 hex>-*, measures
// forks, git notes, push compare-and-swap, token scopes/revocation/expiry, the read API and
// control-plane latency, then revokes every token it holds and deletes every repo it created.
//
// Credentials: repo tokens live only in this process's memory. git receives them through
// GIT_CONFIG_COUNT/http.<origin>/.extraHeader environment entries scoped to the Artifacts
// origin: never in argv, URLs, git config files, results or logs. Raw protocol requests send
// them in an Authorization header with redirects disabled. Every captured text is scrubbed,
// and the files written are audited for token values before exit.
//
// Usage (normally via run-probe.sh):
//   node probe.mjs --plan-only                      print the operation budget, touch nothing
//   node probe.mjs --yes --mode remote --account <id> [--worker http://127.0.0.1:8789]
//   node probe.mjs --yes --mode emulator --git-origin http://127.0.0.1:8830
//   node probe.mjs --cleanup-only --ledger logs/ledger-<run>.json
//   node probe.mjs --cleanup-stale [--yes]          delete leftovers of earlier probe runs
// Options: --big-mb N (8; 5-20) --race-rounds N (2) --samples N (3) --fork-samples N (1)
//          --max-ops N (400) --skip forks,notes,push,tokens,read,control --run-id ID
//          --out DIR --log-dir DIR --work-dir DIR --deadline-min N (25)

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ZERO_OID = '0'.repeat(40);
const RUN_RE = /^probe-\d{14}-[0-9a-f]{4}$/;
const STALE_RE = /^probe-\d{14}-[0-9a-f]{4}-/;

// Upper-bound cost of git commands in HTTP requests (protocol v2 fetch: info/refs + ls-refs +
// fetch; push: info/refs + receive-pack). Artifacts may bill fewer "operations" than this.
const GIT_OPS = { clone: 3, fetch: 3, 'ls-remote': 2, push: 2 };

// Poll schedules (milliseconds between attempts). Their lengths are the caps.
const READY_POLL = [250, 250, 500, 500, 1000, 1000, 2000, 2000, 2000, 3000, 3000, 5000, 5000];
const DATA_POLL = [250, 500, 1000, 2000, 3000, 5000, 8000];
const REVOKE_POLL = [...Array(30).fill(200), ...Array(24).fill(1000), ...Array(18).fill(5000)]; // ~2 min
const REVOKE_ID_RETRY = Array(10).fill(500);
const EXPIRY_POLL = [...Array(20).fill(1000), ...Array(12).fill(5000)]; // ~80 s past expiry

// ------------------------------------------------------------------------------------------
// options
// ------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const o = {
    worker: 'http://127.0.0.1:8789',
    mode: null,
    account: null,
    gitOrigin: null,
    yes: false,
    planOnly: false,
    cleanupOnly: false,
    cleanupStale: false,
    ledger: null,
    runId: null,
    out: path.join(HERE, 'results'),
    logDir: path.join(HERE, 'logs'),
    workDir: null,
    bigMb: 8,
    raceRounds: 2,
    samples: 3,
    forkSamples: 1,
    maxOps: 400,
    cleanupReserve: 40,
    deadlineMin: 25,
    skip: new Set(),
    help: false,
  };
  const int = (name, v, lo, hi) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) fail(`${name} must be an integer from ${lo} to ${hi}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--worker': o.worker = val().replace(/\/+$/, ''); break;
      case '--mode': o.mode = val(); break;
      case '--account': o.account = val(); break;
      case '--git-origin': o.gitOrigin = val().replace(/\/+$/, ''); break;
      case '--yes': case '-y': o.yes = true; break;
      case '--plan-only': o.planOnly = true; break;
      case '--cleanup-only': o.cleanupOnly = true; break;
      case '--cleanup-stale': o.cleanupStale = true; break;
      case '--ledger': o.ledger = path.resolve(val()); break;
      case '--run-id': o.runId = val(); break;
      case '--out': o.out = path.resolve(val()); break;
      case '--log-dir': o.logDir = path.resolve(val()); break;
      case '--work-dir': o.workDir = path.resolve(val()); break;
      case '--big-mb': o.bigMb = int(a, val(), 5, 20); break;
      case '--race-rounds': o.raceRounds = int(a, val(), 1, 5); break;
      case '--samples': o.samples = int(a, val(), 1, 5); break;
      case '--fork-samples': o.forkSamples = int(a, val(), 1, 3); break;
      case '--max-ops': o.maxOps = int(a, val(), 100, 480); break;
      case '--deadline-min': o.deadlineMin = int(a, val(), 5, 60); break;
      case '--skip': for (const s of val().split(',').map((x) => x.trim()).filter(Boolean)) o.skip.add(s); break;
      case '-h': case '--help': o.help = true; break;
      default: fail(`unknown option: ${a}`);
    }
  }
  const sections = new Set(['forks', 'notes', 'push', 'tokens', 'read', 'control']);
  for (const s of o.skip) if (!sections.has(s)) fail(`--skip: unknown section ${s} (use ${[...sections].join(',')})`);
  if (o.runId && !RUN_RE.test(o.runId)) fail('--run-id must look like probe-<14 digits>-<4 hex>');
  if (o.mode && o.mode !== 'remote' && o.mode !== 'emulator') fail('--mode must be remote or emulator');
  return o;
}

/** Configuration or usage error (always before any repo exists). Exit code 64, not 2 (= sections failed). */
function fail(msg) {
  process.stderr.write(`probe.mjs: ${msg}\n`);
  process.exit(64);
}

// ------------------------------------------------------------------------------------------
// small utilities
// ------------------------------------------------------------------------------------------

const T0 = performance.now();
const round = (n, d = 0) => (n === null || n === undefined || Number.isNaN(n) ? null : Number(Number(n).toFixed(d)));
const since = (t) => round(performance.now() - t);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? '';
const pad2 = (n) => String(n).padStart(2, '0');

function log(msg) {
  const t = ((performance.now() - T0) / 1000).toFixed(1).padStart(6);
  process.stdout.write(`[${t}s] ${redact(msg)}\n`);
}

function stats(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return null;
  const q = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))];
  return { n: v.length, min: round(v[0]), p50: round(q(0.5)), p95: round(q(0.95)), max: round(v[v.length - 1]), mean: round(v.reduce((a, b) => a + b, 0) / v.length) };
}

function utcStamp(d = new Date()) {
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

/** Token secrets held by this process (for redaction and the final audit). */
const SECRETS = new Set();

function redact(s) {
  let out = String(s ?? '');
  for (const sec of SECRETS) if (sec && out.includes(sec)) out = out.split(sec).join('<redacted-token>');
  return out
    .replace(/art_v\d+_[0-9A-Za-z_]+(\?expires=\d+)?/g, 'art_v1_<redacted>')
    .replace(/\b(Bearer|Basic)\s+(?!realm=)[^\s"',;]+/gi, '$1 <redacted>')
    .replace(/(https?:\/\/)[^/\s@]+@/g, '$1<redacted>@');
}

const clip = (s, n = 600) => {
  const r = redact(s);
  return r.length > n ? `${r.slice(0, n)}... (${r.length} chars)` : r;
};

class ProbeError extends Error {}
class BudgetExceeded extends Error {}
class AbortedError extends Error {}

// ------------------------------------------------------------------------------------------
// abort / deadline handling
// ------------------------------------------------------------------------------------------

const ABORT = new AbortController();
const CHILDREN = new Set();
let cleanupMode = false;

function abortAll(reason) {
  if (ABORT.signal.aborted) return;
  ABORT.abort(new AbortedError(reason));
  for (const c of CHILDREN) {
    try {
      c.kill('SIGTERM');
    } catch {
      /* gone */
    }
  }
}

function checkAbort() {
  if (!cleanupMode && ABORT.signal.aborted) throw new AbortedError(String(ABORT.signal.reason?.message ?? 'aborted'));
}

async function sleep(ms) {
  if (cleanupMode) return new Promise((r) => setTimeout(r, ms));
  checkAbort();
  await new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    ABORT.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
  checkAbort();
}

// ------------------------------------------------------------------------------------------
// operation budget
// ------------------------------------------------------------------------------------------

class Budget {
  constructor(cap, reserve) {
    this.cap = cap;
    this.reserve = reserve;
    this.used = 0;
    this.byKind = { binding: 0, git: 0, raw: 0 };
    this.bySection = {};
    this.section = 'preflight';
  }
  check(n) {
    if (!cleanupMode && this.used + n > this.cap - this.reserve) {
      throw new BudgetExceeded(`operation cap reached (${this.used} used, cap ${this.cap} with ${this.reserve} reserved for cleanup)`);
    }
  }
  add(n, kind) {
    if (!n) return;
    this.used += n;
    this.byKind[kind] = (this.byKind[kind] ?? 0) + n;
    const key = cleanupMode ? 'cleanup' : this.section;
    this.bySection[key] = (this.bySection[key] ?? 0) + n;
  }
}

/** Expected and worst-case operation counts for a plan (mirrors the sections below). */
function estimate(o) {
  const forks = 4 + o.forkSamples; // small: dbo, all, 2 concurrent; big: forkSamples
  const cloneForks = 3; // sf-dbo1, sf-all1, bf-dbo1
  const rows = [
    ['setup', 'list, 4 creates, 4 seed pushes', 1 + 4 + 8, 1 + 4 + 10],
    ['notes', 'push notes, ls-remote, read token, clone + fetch notes, binding log/readFile', 18, 18],
    ['forks', `${forks} forks (2 concurrent), readiness polls, ls-remote, 3 clones, deletes`, forks * 8 + cloneForks * 3 + 2 * 2 + 2 * 3, forks * (8 + (READY_POLL.length) + 2 * DATA_POLL.length) + cloneForks * 9 + 2 * 2 + 2 * 3],
    ['push', `2 clones, ${o.raceRounds} race rounds, raw CAS + atomic, stale/lease/atomic CLI, protocol, delete`, 6 + 10 * o.raceRounds + 8 + 12 + 14 + 2 + 10 + 2, 6 + 10 * o.raceRounds + 8 + 14 + 16 + 2 + 10 + 2],
    ['tokens', 'read token, unauthenticated, TTL, revocation latency, revoke-after-mint, expiry', 39, 3 + 7 + 3 + 2 + (5 + REVOKE_POLL.length + 3) + (5 + 2 * REVOKE_ID_RETRY.length) + 2 + (3 + EXPIRY_POLL.length) + 2],
    ['read', `baselines + ${8 * o.samples} benchmark calls + walk depth 8 + 4 edge cases`, 6 + (1 + 8 * o.samples) + (1 + 9) + 5, 6 + (1 + 8 * o.samples) + (1 + 9) + 5],
    ['control', '20 sequential creates, 20 deletes, checks', 43, 43],
    ['cleanup', 'revoke remaining tokens, delete remaining repos, verify by listing', 14, o.cleanupReserve],
  ].filter((r) => !o.skip.has(r[0]));
  const expected = rows.reduce((a, r) => a + r[2], 0);
  const worst = rows.reduce((a, r) => a + r[3], 0);
  return { rows: rows.map(([section, what, exp, w]) => ({ section, what, expected: exp, worst: w })), expected, worst, cap: o.maxOps };
}

function printPlan(plan, o) {
  const lines = [];
  lines.push('Operation budget (upper bound: every Artifacts binding call and every git HTTP request counts as one):');
  lines.push('');
  lines.push('  section   expected  max*  what');
  for (const r of plan.rows) lines.push(`  ${r.section.padEnd(9)} ${String(r.expected).padStart(8)} ${String(r.worst).padStart(4)}  ${r.what}`);
  lines.push(`  ${'total'.padEnd(9)} ${String(plan.expected).padStart(8)} ${String(plan.worst).padStart(4)}`);
  lines.push('');
  lines.push('* max = if every poll ran to its limit (very slow forks, revocation or expiry). That cannot happen in full:');
  lines.push(`HARD CAP: ${plan.cap} operations in total. Measuring stops at ${plan.cap - o.cleanupReserve}; ${o.cleanupReserve} stay reserved for cleanup, which always runs.`);
  lines.push(`Expected: about ${plan.expected}.`);
  lines.push(`Peak extra storage: about ${o.bigMb * (1 + o.forkSamples) + 2} MB for a few minutes (big repo + its forks), deleted at the end.`);
  lines.push('Artifacts billing starts mid-October 2026 (10,000 operations and 1 GB per month included).');
  lines.push(`Wall time: about 4-6 minutes (one token expiry wait of ~60 s).`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ------------------------------------------------------------------------------------------
// git plumbing (isolated environment, token only via env)
// ------------------------------------------------------------------------------------------

let GIT_BASE_ENV = null;
let GIT_VERSION = '0';
let ORIGIN = null; // the only origin tokens may be sent to

/**
 * An isolated git environment, the same idea as ../../emulator/harness.mjs makeGitEnv: a
 * temporary HOME and GIT_CONFIG_GLOBAL with signing off and no credential helpers or
 * askpass, and no system config. Your own ~/.gitconfig, keychain helper and signing setup
 * are never read or changed.
 */
function makeGitEnv(baseDir) {
  const home = path.join(baseDir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const cfg = path.join(baseDir, 'gitconfig');
  fs.writeFileSync(
    cfg,
    [
      '[user]', '\tname = holdout probe', '\temail = probe@example.invalid',
      '[commit]', '\tgpgsign = false',
      '[tag]', '\tgpgsign = false',
      '[push]', '\tgpgsign = false', '\tnegotiate = false',
      '[init]', '\tdefaultBranch = main',
      '[advice]', '\tdetachedHead = false',
      '[credential]', '\thelper =',
      '[core]', '\taskPass =', '\tautocrlf = false', '\tfsmonitor = false', '\thooksPath = /dev/null',
      '[http]', '\tfollowRedirects = false', '\tlowSpeedLimit = 1000', '\tlowSpeedTime = 60',
      '[gc]', '\tauto = 0',
      '[maintenance]', '\tauto = false',
      '',
    ].join('\n'),
    { mode: 0o600 },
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
  };
  for (const k of ['TMPDIR', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH', 'CURL_CA_BUNDLE']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const np = new Set(String(process.env.NO_PROXY || process.env.no_proxy || '').split(',').filter(Boolean));
  np.add('127.0.0.1');
  np.add('localhost');
  env.NO_PROXY = env.no_proxy = [...np].join(',');
  return env;
}

function assertRemote(remote) {
  let u;
  try {
    u = new URL(remote);
  } catch {
    throw new ProbeError(`not a URL: ${remote}`);
  }
  if (u.username || u.password) throw new ProbeError('a remote URL carries credentials; refusing to use it');
  if (u.origin !== ORIGIN) throw new ProbeError(`remote ${u.origin} is not the expected Artifacts origin ${ORIGIN}; refusing to send tokens there`);
}

/**
 * Runs git. `token` reaches git only as an http.<origin>/.extraHeader entry in the
 * GIT_CONFIG_COUNT environment; extra non-secret config goes the same way.
 */
function runGit(args, { cwd, token, timeoutMs = 120_000, input, config = [], rawStdout = false } = {}) {
  if (args.some((a) => /art_v\d+_/.test(String(a)))) throw new ProbeError('refusing to put a token in git arguments');
  const sub = args.find((a) => !a.startsWith('-'));
  const ops = GIT_OPS[sub] ?? 0;
  if (ops) {
    checkAbort();
    budget.check(ops);
  }
  const entries = [...config];
  if (token) entries.push([`http.${ORIGIN}/.extraHeader`, `Authorization: Bearer ${token}`]);
  const env = { ...GIT_BASE_ENV, GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const child = spawn('git', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    CHILDREN.add(child);
    const out = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => {
      clearTimeout(timer);
      CHILDREN.delete(child);
      reject(new ProbeError(`could not run git: ${e.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      CHILDREN.delete(child);
      if (ops) budget.add(ops, 'git');
      const buf = Buffer.concat(out);
      resolve({
        code,
        signal,
        timedOut,
        ms: since(started),
        stdout: redact(buf.toString('utf8')),
        stdoutBuf: rawStdout ? buf : undefined,
        stderr: redact(err),
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

async function gitOk(args, opts) {
  const r = await runGit(args, opts);
  if (r.code !== 0) throw new ProbeError(`git ${args.join(' ')} failed (${r.code}${r.timedOut ? ', timed out' : ''}): ${clip(r.stderr, 400)}`);
  return r;
}

const revParse = async (cwd, rev) => (await gitOk(['rev-parse', rev], { cwd })).stdout.trim();

async function commitFile(dir, file, content, msg) {
  const full = path.join(dir, file);
  await fsp.mkdir(path.dirname(full), { recursive: true });
  await fsp.writeFile(full, content);
  await gitOk(['add', '-A'], { cwd: dir });
  await gitOk(['commit', '-q', '-m', msg], { cwd: dir });
  return revParse(dir, 'HEAD');
}

function parsePorcelain(stdout) {
  const refs = [];
  for (const line of String(stdout).split('\n')) {
    const m = /^([ +\-*!=])\t([^\t]+)\t(.*)$/.exec(line);
    if (!m) continue;
    const [, flag, spec, summary] = m;
    refs.push({ flag, spec, summary: summary.trim(), reason: /\(([^)]*)\)\s*$/.exec(summary)?.[1] ?? null });
  }
  return refs;
}

function classifyPush(r) {
  const refs = parsePorcelain(r.stdout);
  const rejected = refs.filter((x) => x.flag === '!');
  const side = rejected.some((x) => /^\[remote (rejected|failure)\]/.test(x.summary)) ? 'server' : rejected.length ? 'client' : null;
  const remoteLines = r.stderr.split('\n').filter((l) => l.startsWith('remote:')).slice(0, 10);
  return {
    ok: r.code === 0,
    exitCode: r.code,
    ms: r.ms,
    porcelain: refs,
    rejectedBy: side,
    remoteMessages: remoteLines,
    stderrFirstLine: r.code === 0 ? null : firstLine(r.stderr.split('\n').filter((l) => !l.startsWith('To ')).join('\n')),
    stderr: r.code === 0 ? undefined : clip(r.stderr, 800),
  };
}

async function lsRemote(remote, token) {
  assertRemote(remote);
  const r = await runGit(['ls-remote', '--symref', remote], { cwd: WORK, token, timeoutMs: 60_000 });
  const refs = {};
  let head = null;
  for (const line of r.stdout.split('\n')) {
    const sym = /^ref: (\S+)\tHEAD$/.exec(line);
    if (sym) {
      head = sym[1];
      continue;
    }
    const m = /^([0-9a-f]{40,64})\t(\S+)$/.exec(line);
    if (m && m[2] !== 'HEAD' && !m[2].endsWith('^{}')) refs[m[2]] = m[1];
  }
  return { ok: r.code === 0, code: r.code, ms: r.ms, refs, head, error: r.code === 0 ? null : firstLine(r.stderr) };
}

// ------------------------------------------------------------------------------------------
// raw smart-HTTP requests (to see exact server responses)
// ------------------------------------------------------------------------------------------

function pkt(s) {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s);
  return Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, '0')), b]);
}
const FLUSH = Buffer.from('0000');

function parsePktLines(buf) {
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

/** Parses an info/refs response: service line, protocol version, refs and capabilities. */
function parseAdvert(buf) {
  const out = { serviceLine: null, version: null, refs: {}, caps: [], lines: 0 };
  const lines = parsePktLines(buf).filter((l) => l.data).map((l) => l.data.toString('utf8').replace(/\n$/, ''));
  out.lines = lines.length;
  for (const line of lines) {
    if (line.startsWith('# service=')) {
      out.serviceLine = line;
      continue;
    }
    if (/^version \d$/.test(line)) {
      out.version = Number(line.slice(8));
      continue;
    }
    if (out.version === 2) {
      out.caps.push(line);
      continue;
    }
    const m = /^([0-9a-f]{40,64}) ([^\0]+)(?:\0(.*))?$/.exec(line);
    if (m) {
      if (m[3] !== undefined) out.caps = m[3].split(' ').filter(Boolean);
      if (m[2] !== 'capabilities^{}') out.refs[m[2]] = m[1];
    }
  }
  if (out.version === null && (out.serviceLine || Object.keys(out.refs).length || out.caps.length)) out.version = 0;
  out.hasServiceLine = Boolean(out.serviceLine);
  return out;
}

const CLOCK = []; // server Date header vs local clock, for the expiry measurement

async function gitHttp(remote, { service = 'git-upload-pack', post = false, token, protocol, body, timeoutMs = 30_000 } = {}) {
  assertRemote(remote);
  if (!cleanupMode) {
    checkAbort();
    budget.check(1);
  }
  const url = post ? `${remote}/${service}` : `${remote}/info/refs?service=${service}`;
  const headers = { 'user-agent': `git/${GIT_VERSION} holdout-probe/${VERSION}`, 'cache-control': 'no-cache', pragma: 'no-cache' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (protocol) headers['git-protocol'] = protocol;
  if (post) {
    headers['content-type'] = `application/x-${service}-request`;
    headers.accept = `application/x-${service}-result`;
  }
  const started = performance.now();
  try {
    const signal = cleanupMode ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([ABORT.signal, AbortSignal.timeout(timeoutMs)]);
    const res = await fetch(url, { method: post ? 'POST' : 'GET', headers, body, redirect: 'manual', signal });
    const bytes = Buffer.from(await res.arrayBuffer());
    const localAt = Date.now();
    const date = res.headers.get('date');
    if (date && Number.isFinite(Date.parse(date))) CLOCK.push(Date.parse(date) + 500 - localAt);
    const cfRay = res.headers.get('cf-ray');
    if (cfRay && !R.environment.colo) R.environment.colo = cfRay.split('-').pop();
    return {
      status: res.status,
      ms: since(started),
      contentType: res.headers.get('content-type'),
      wwwAuthenticate: res.headers.get('www-authenticate'),
      colo: cfRay ? cfRay.split('-').pop() : null,
      server: res.headers.get('server'),
      date,
      bytes,
      text: /x-git-.*-(advertisement|result)/.test(res.headers.get('content-type') || '') ? null : clip(bytes.toString('utf8'), 400),
    };
  } catch (e) {
    if (ABORT.signal.aborted && !cleanupMode) throw new AbortedError('aborted');
    return { status: null, ms: since(started), error: clip(e.cause?.message ?? e.message, 300) };
  } finally {
    budget.add(1, 'raw');
  }
}

const authProbe = (remote, token, service = 'git-receive-pack') => gitHttp(remote, { service, token });
const brief = (h) => (h ? { status: h.status, ms: h.ms, text: h.text ?? undefined, wwwAuthenticate: h.wwwAuthenticate ?? undefined, error: h.error ?? undefined } : null);

/** Builds a receive-pack request body: commands, capabilities, flush, pack. */
async function receivePackBody(dir, commands, caps, revs) {
  const pack = revs ? (await gitOk(['pack-objects', '--stdout', '--revs', '-q'], { cwd: dir, input: revs, rawStdout: true })).stdoutBuf : Buffer.alloc(0);
  const lines = commands.map((c, i) => pkt(i === 0 ? `${c}\0${caps.join(' ')}\n` : `${c}\n`));
  return Buffer.concat([...lines, FLUSH, pack]);
}

function parseReport(buf) {
  const lines = parsePktLines(buf).filter((l) => l.data).map((l) => l.data.toString('utf8').replace(/\n$/, ''));
  return { unpack: lines.find((l) => l.startsWith('unpack ')) ?? null, refs: lines.filter((l) => /^(ok|ng) /.test(l)), lines: lines.slice(0, 10).map((l) => clip(l, 200)) };
}

// ------------------------------------------------------------------------------------------
// probe Worker client
// ------------------------------------------------------------------------------------------

let WORKER = null;

async function api(method, p, body, { timeoutMs = 60_000, expectOps = 2 } = {}) {
  if (!cleanupMode) {
    checkAbort();
    budget.check(expectOps);
  }
  const headers = { accept: 'application/json' };
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const started = performance.now();
  let res;
  try {
    const signal = cleanupMode ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([ABORT.signal, AbortSignal.timeout(timeoutMs)]);
    res = await fetch(WORKER + p, { method, headers, body: payload, signal });
  } catch (e) {
    if (ABORT.signal.aborted && !cleanupMode) throw new AbortedError('aborted');
    throw new ProbeError(`probe Worker unreachable (${method} ${p}): ${e.cause?.message ?? e.message}`);
  }
  const ct = res.headers.get('content-type') || '';
  let json = null;
  let bytes = null;
  // File and blob bodies are flagged by the Worker (their own content type may be JSON).
  if (!res.headers.get('x-probe-binary') && ct.includes('application/json')) json = await res.json().catch(() => null);
  else bytes = Buffer.from(await res.arrayBuffer());
  let probe = json?.probe;
  if (!probe) {
    let calls = [];
    try {
      calls = JSON.parse(res.headers.get('x-probe-calls') || '[]');
    } catch {
      calls = [];
    }
    probe = { ops: Number(res.headers.get('x-probe-ops') || 0), ms: Number(res.headers.get('x-probe-ms') || 0), calls };
  }
  budget.add(probe.ops, 'binding');
  return { status: res.status, ok: res.ok, json, bytes, headers: res.headers, clientMs: since(started), workerMs: probe.ms, ops: probe.ops, calls: probe.calls };
}

const apiErr = (r) => clip(`${r.json?.code ? `${r.json.code}: ` : ''}${r.json?.error ?? r.status}${r.json?.detail ? ` (${r.json.detail})` : ''}`, 300);
const callMs = (r, op) => r.calls?.find((c) => c.op === op)?.ms ?? null;

// ------------------------------------------------------------------------------------------
// state: repos, tokens, ledger
// ------------------------------------------------------------------------------------------

let opts;
let budget;
let RUN;
let WORK;
let LEDGER_PATH;
const REPOS = new Map(); // name -> repo record
const TOKENS = []; // { repo, plaintext, id, scope, expiresAt, source, revoked, deadByDelete }
const ledger = { runId: null, mode: null, updatedAt: null, repos: {} };

/** The ledger lists repo names and states only (never tokens), so a crashed run can be cleaned up. */
function saveLedger() {
  ledger.updatedAt = new Date().toISOString();
  if (!LEDGER_PATH) return;
  const tmp = `${LEDGER_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, LEDGER_PATH);
}

function ledgerSet(name, patch) {
  ledger.repos[name] = { ...(ledger.repos[name] ?? {}), ...patch };
  saveLedger();
}

function addToken(repo, plaintext, meta = {}) {
  if (typeof plaintext !== 'string' || !plaintext) return null;
  const t = { repo, plaintext, id: meta.id ?? null, scope: meta.scope ?? null, expiresAt: meta.expiresAt ?? null, source: meta.source ?? 'mint', revoked: false, deadByDelete: false };
  TOKENS.push(t);
  SECRETS.add(plaintext.split('?')[0]);
  SECRETS.add(plaintext);
  return t;
}

const repoName = (suffix) => `${RUN}-${suffix}`;

async function createRepo(suffix, kind) {
  const name = repoName(suffix);
  budget.check(1); // before the ledger entry, so a refused create leaves no trace
  ledgerSet(name, { kind, parent: null, state: 'creating' });
  const r = await api('POST', '/repos', { name, description: `holdout probe ${RUN}` }, { expectOps: 1 });
  if (r.status !== 201 || !r.json?.result?.remote) {
    ledgerSet(name, { state: 'create-failed' });
    throw new ProbeError(`create ${name} failed (${r.status}): ${apiErr(r)}`);
  }
  const res = r.json.result;
  const token = addToken(name, r.json.token, { source: 'create', scope: 'write', expiresAt: r.json.tokenExpiresAt }); // held first, so it is revoked and audited even if the next check fails
  ledgerSet(name, { state: 'created' });
  assertRemote(res.remote);
  const repo = { name, kind, remote: res.remote, defaultBranch: res.defaultBranch || 'main', resultKeys: r.json.resultKeys, refs: null, token };
  REPOS.set(name, repo);
  return { repo, clientMs: r.clientMs, workerMs: callMs(r, 'create'), resultKeys: r.json.resultKeys };
}

async function mintToken(repo, scope, ttl) {
  const r = await api('POST', `/repos/${repo.name}/tokens`, { scope, ttl });
  if (r.status !== 201 || !r.json?.token) return { ok: false, status: r.status, error: apiErr(r), code: r.json?.code ?? null, clientMs: r.clientMs };
  const t = addToken(repo.name, r.json.token, { id: r.json.id, scope: r.json.scope, expiresAt: r.json.expiresAt, source: `mint-${scope}-${ttl}s` });
  return { ok: true, token: t, clientMs: r.clientMs, workerMs: callMs(r, 'createToken'), expiresAt: r.json.expiresAt, expiresAtFromToken: r.json.expiresAtFromToken, resultKeys: r.json.resultKeys };
}

/** One revokeToken() call, by id or by plaintext (used where the call itself is measured). */
async function revokeOnce(t, by) {
  const useId = by === 'id' && t.id;
  const r = await api('POST', `/repos/${t.repo}/tokens/revoke`, useId ? { id: t.id } : { token: t.plaintext });
  const revoked = r.status === 200 && r.json?.revoked === true;
  if (revoked) t.revoked = true;
  return { status: r.status, revoked, returned: r.json?.revoked ?? null, by: useId ? 'id' : 'token', clientMs: r.clientMs, workerMs: callMs(r, 'revokeToken'), error: r.status === 200 ? null : apiErr(r) };
}

/**
 * Revokes a token, tolerating eventual consistency: by id (when known), then by plaintext,
 * then once more after a second. At most three calls.
 */
async function revokeToken(t) {
  if (!t || t.revoked) return { skipped: true, revoked: Boolean(t?.revoked) };
  const plan = t.id ? ['id', 'token', 'token'] : ['token', 'token'];
  const log = [];
  for (let i = 0; i < plan.length; i++) {
    if (i > 0 && i === plan.length - 1) await sleep(1000);
    const r = await revokeOnce(t, plan[i]);
    log.push({ by: r.by, status: r.status, returned: r.returned });
    if (r.revoked) return { ...r, attempts: log.length };
  }
  return { revoked: false, attempts: log.length, log };
}

/**
 * Revokes the repo's live tokens, then deletes it. `revoke: false` is used only for the 20
 * throwaway control-plane repos, whose unused initial tokens are removed with the repo
 * (the binding documents delete() as removing "all associated tokens"; the control section
 * checks one of them afterwards).
 */
async function deleteRepo(name, { revoke = true } = {}) {
  if (revoke) for (const t of TOKENS.filter((x) => x.repo === name && !x.revoked && !x.deadByDelete)) await revokeToken(t);
  let last = null;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const r = await api('DELETE', `/repos/${name}`, undefined, { expectOps: 1 });
    last = r;
    if (r.status === 200 || r.status === 404) {
      for (const t of TOKENS.filter((x) => x.repo === name)) t.deadByDelete = true;
      ledgerSet(name, { state: 'deleted' });
      REPOS.delete(name);
      return { ok: true, deleted: r.json?.deleted ?? null, status: r.status, clientMs: r.clientMs, workerMs: callMs(r, 'delete'), attempts: attempt };
    }
    await sleep(r.status === 409 ? 2000 : 1000);
  }
  ledgerSet(name, { state: 'delete-failed' });
  return { ok: false, status: last?.status, error: last ? apiErr(last) : 'no response' };
}

async function listProbeRepos() {
  const names = [];
  let cursor = null;
  let first = null;
  for (let page = 0; page < 20; page++) {
    const r = await api('GET', `/repos?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, undefined, { expectOps: 1 });
    if (r.status !== 200) throw new ProbeError(`listing repos failed (${r.status}): ${apiErr(r)}`);
    first ??= r;
    for (const x of r.json.probeRepos ?? []) names.push(x.name);
    cursor = r.json.cursor;
    if (!cursor) break;
  }
  return { names, total: first?.json?.total ?? null, shape: first?.json?.shape ?? null, clientMs: first?.clientMs ?? null, workerMs: first ? callMs(first, 'list') : null };
}

// ------------------------------------------------------------------------------------------
// results
// ------------------------------------------------------------------------------------------

const R = {
  label: null,
  mode: null,
  probeVersion: VERSION,
  runId: null,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  environment: {},
  plan: null,
  ops: null,
  sections: {},
  answers: [],
  errors: [],
  cleanup: null,
  audit: null,
};

async function section(name, key, fn) {
  if (opts.skip.has(key)) {
    R.sections[name] = { status: 'skipped' };
    return;
  }
  if (ABORT.signal.aborted) {
    R.sections[name] = { status: 'not run (aborted)' };
    return;
  }
  budget.section = name;
  const S = (R.sections[name] = {});
  const started = performance.now();
  log(`== ${name}`);
  try {
    await fn(S);
    S.status = 'ok';
  } catch (e) {
    const aborted = e instanceof AbortedError || ABORT.signal.aborted;
    S.status = aborted ? 'aborted' : e instanceof BudgetExceeded ? 'truncated (operation cap)' : 'failed';
    S.error = clip(aborted ? String(ABORT.signal.reason?.message ?? e.message) : e.message, 500);
    R.errors.push({ section: name, error: clip(e.stack || e.message, 1500) });
    log(`   ${name}: ${S.status}: ${S.error}`);
    if (aborted) throw e instanceof AbortedError ? e : new AbortedError(S.error);
  } finally {
    S.wallMs = since(started);
  }
}

// ------------------------------------------------------------------------------------------
// sections
// ------------------------------------------------------------------------------------------

const ctx = {}; // repos and facts shared between sections

async function setupSection(S) {
  const before = await listProbeRepos();
  S.list = { shape: before.shape, total: before.total, clientMs: before.clientMs, workerMs: before.workerMs };
  S.preexistingProbeRepos = before.names.filter((n) => !n.startsWith(RUN)).length;
  if (S.preexistingProbeRepos) log(`   note: ${S.preexistingProbeRepos} probe-* repo(s) from earlier runs exist (./run-probe.sh --cleanup-stale removes them)`);

  S.creates = [];
  for (const [suffix, kind] of [['small', 'small'], ['big', 'big'], ['push', 'push'], ['hist', 'history']]) {
    const c = await createRepo(suffix, kind);
    ctx[kind] = c.repo;
    S.creates.push({ repo: c.repo.name, clientMs: c.clientMs, workerMs: c.workerMs, defaultBranch: c.repo.defaultBranch, resultKeys: c.resultKeys });
    log(`   created ${c.repo.name} (${c.clientMs} ms)`);
  }
  S.createResultKeys = S.creates[0]?.resultKeys ?? null;
  S.remoteExample = ctx.small.remote.replace(/\/[^/]+$/, '/<repo>.git');

  // small: 3 commits on the default branch, a side branch, two tags and a custom ref.
  const small = ctx.small;
  const sd = path.join(WORK, 'small');
  const b = small.defaultBranch;
  await gitOk(['init', '-q', '-b', b, sd], { cwd: WORK });
  small.c1 = await commitFile(sd, 'README.md', '# small probe repo\n', 'c1: seed');
  small.c2 = await commitFile(sd, 'src/a.js', 'export const a = 1;\n', 'c2: add a.js');
  await gitOk(['checkout', '-q', '-b', 'side'], { cwd: sd });
  small.s1 = await commitFile(sd, 'side.txt', 'side branch\n', 's1: side branch');
  await gitOk(['checkout', '-q', b], { cwd: sd });
  small.c3 = await commitFile(sd, 'docs/x.md', 'docs\n', 'c3: docs');
  await gitOk(['tag', 'v1', small.c2], { cwd: sd });
  await gitOk(['tag', '-a', 'v1-annotated', '-m', 'annotated tag', small.c3], { cwd: sd });
  await gitOk(['update-ref', 'refs/meta/probe', small.c1], { cwd: sd });
  await gitOk(['remote', 'add', 'origin', small.remote], { cwd: sd });
  const sp = await runGit(['push', '--porcelain', 'origin', `refs/heads/${b}:refs/heads/${b}`, 'refs/heads/side:refs/heads/side', 'refs/tags/v1:refs/tags/v1', 'refs/tags/v1-annotated:refs/tags/v1-annotated', 'refs/meta/probe:refs/meta/probe'], { cwd: sd, token: small.token?.plaintext });
  S.smallSeedPush = classifyPush(sp);
  if (!parsePorcelain(sp.stdout).some((x) => x.spec.endsWith(`refs/heads/${b}`) && x.flag !== '!')) throw new ProbeError(`seeding ${small.name} failed: ${S.smallSeedPush.stderrFirstLine}`);
  small.dir = sd;
  small.localRefs = { [`refs/heads/${b}`]: small.c3, 'refs/heads/side': small.s1, 'refs/tags/v1': small.c2, 'refs/tags/v1-annotated': await revParse(sd, 'refs/tags/v1-annotated'), 'refs/meta/probe': small.c1 };
  S.customRefAccepted = parsePorcelain(sp.stdout).some((x) => x.spec.endsWith('refs/meta/probe') && x.flag !== '!');
  log(`   seeded ${small.name} (${sp.ms} ms; custom ref ${S.customRefAccepted ? 'accepted' : 'REJECTED'})`);

  // big: one commit of incompressible data.
  const big = ctx.big;
  const bd = path.join(WORK, 'big');
  await gitOk(['init', '-q', '-b', big.defaultBranch, bd], { cwd: WORK });
  const files = 4;
  const per = Math.floor((opts.bigMb * 1024 * 1024) / files);
  for (let i = 1; i <= files; i++) await fsp.writeFile(path.join(bd, `blob-${i}.bin`), randomBytes(per));
  await fsp.writeFile(path.join(bd, 'README.md'), `# big probe repo (${opts.bigMb} MiB of random data)\n`);
  await gitOk(['add', '-A'], { cwd: bd });
  await gitOk(['commit', '-q', '-m', 'big: random data'], { cwd: bd });
  big.head = await revParse(bd, 'HEAD');
  await gitOk(['remote', 'add', 'origin', big.remote], { cwd: bd });
  const counted = (await gitOk(['count-objects', '-v'], { cwd: bd })).stdout;
  const localKiB = Number(/^size: (\d+)/m.exec(counted)?.[1] ?? 0) + Number(/^size-pack: (\d+)/m.exec(counted)?.[1] ?? 0);
  let bp = await runGit(['push', '--porcelain', 'origin', big.defaultBranch], { cwd: bd, token: big.token?.plaintext, timeoutMs: 600_000 });
  S.bigPush = { ...classifyPush(bp), bytes: opts.bigMb * 1024 * 1024, localObjectsKiB: localKiB };
  if (bp.code !== 0) {
    log('   big push failed with default settings; retrying once with http.postBuffer=64 MiB (no chunked encoding)');
    bp = await runGit(['push', '--porcelain', 'origin', big.defaultBranch], { cwd: bd, token: big.token?.plaintext, timeoutMs: 600_000, config: [['http.postBuffer', String(64 * 1024 * 1024)]] });
    S.bigPushRetryWithPostBuffer = classifyPush(bp);
    if (bp.code !== 0) throw new ProbeError(`pushing ${big.name} failed: ${S.bigPushRetryWithPostBuffer.stderrFirstLine}`);
  }
  S.bigPush.throughputMBps = round((opts.bigMb * 1024 * 1024) / 1e6 / (bp.ms / 1000), 2);
  big.dir = bd;
  big.localRefs = { [`refs/heads/${big.defaultBranch}`]: big.head };
  log(`   seeded ${big.name}: ${opts.bigMb} MiB in ${bp.ms} ms`);

  // push: one base commit.
  const pr = ctx.push;
  const pd = path.join(WORK, 'push-seed');
  await gitOk(['init', '-q', '-b', pr.defaultBranch, pd], { cwd: WORK });
  pr.base = await commitFile(pd, 'README.md', '# push semantics probe repo\n', 'base');
  await gitOk(['remote', 'add', 'origin', pr.remote], { cwd: pd });
  const pp = await runGit(['push', '--porcelain', 'origin', pr.defaultBranch], { cwd: pd, token: pr.token?.plaintext });
  S.pushSeed = classifyPush(pp);
  if (pp.code !== 0) throw new ProbeError(`seeding ${pr.name} failed: ${S.pushSeed.stderrFirstLine}`);

  // history: 200 first-parent commits, a 256 KiB blob and an 8-level-deep path.
  const h = ctx.history;
  const hd = path.join(WORK, 'hist');
  await gitOk(['init', '-q', '-b', h.defaultBranch, hd], { cwd: WORK });
  const blob256 = randomBytes(256 * 1024);
  const t = Date.now();
  await gitOk(['fast-import', '--quiet', '--done'], { cwd: hd, input: fastImportStream(h.defaultBranch, 200, blob256) });
  await gitOk(['reset', '-q', '--hard', h.defaultBranch], { cwd: hd });
  S.historyBuildMs = Date.now() - t;
  await gitOk(['remote', 'add', 'origin', h.remote], { cwd: hd });
  const hp = await runGit(['push', '--porcelain', 'origin', h.defaultBranch], { cwd: hd, token: h.token?.plaintext, timeoutMs: 300_000 });
  S.historyPush = classifyPush(hp);
  if (hp.code !== 0) throw new ProbeError(`seeding ${h.name} failed: ${S.historyPush.stderrFirstLine}`);
  h.dir = hd;
  h.head = await revParse(hd, 'HEAD');
  h.commits = (await gitOk(['rev-list', '--first-parent', 'HEAD'], { cwd: hd })).stdout.trim().split('\n');
  h.old = h.commits[150];
  h.rootTree = await revParse(hd, 'HEAD^{tree}');
  h.blob256 = await revParse(hd, 'HEAD:big/blob-256k.bin');
  h.leaf = await revParse(hd, 'HEAD:deep/l1/l2/l3/l4/l5/l6/leaf.txt');
  h.rootNames = (await gitOk(['ls-tree', '--name-only', 'HEAD'], { cwd: hd })).stdout.trim().split('\n').sort();
  h.sha = {
    readme: sha256(await fsp.readFile(path.join(hd, 'README.md'))),
    blob256: sha256(blob256),
    oldLog: sha256((await gitOk(['show', `${h.old}:log.txt`], { cwd: hd, rawStdout: true })).stdoutBuf),
  };
  log(`   seeded ${h.name}: ${h.commits.length} commits (${hp.ms} ms push)`);
}

function fastImportStream(branch, n, blob256) {
  const parts = [];
  const add = (s) => parts.push(Buffer.isBuffer(s) ? s : Buffer.from(s));
  let logText = '';
  for (let i = 1; i <= n; i++) {
    logText += `line ${i}\n`;
    const files = [['log.txt', Buffer.from(logText)]];
    if (i === 1) {
      files.push(['README.md', Buffer.from('# history probe repo\n')]);
      files.push(['deep/l1/l2/l3/l4/l5/l6/leaf.txt', Buffer.from('leaf\n')]);
      files.push(['big/blob-256k.bin', blob256]);
    }
    if (i % 10 === 0) files.push([`src/m${String(i).padStart(3, '0')}.js`, Buffer.from(`export const v${i} = ${i};\n`)]);
    const msg = Buffer.from(`commit ${i} of ${n}\n`);
    add(`commit refs/heads/${branch}\ncommitter holdout probe <probe@example.invalid> ${1759000000 + i * 60} +0000\ndata ${msg.length}\n`);
    add(msg);
    for (const [p, data] of files) {
      add(`M 100644 inline ${p}\ndata ${data.length}\n`);
      add(data);
      add('\n');
    }
    add('\n');
  }
  add('done\n');
  return Buffer.concat(parts);
}

async function notesSection(S) {
  const small = ctx.small;
  if (!small?.dir) throw new ProbeError('setup did not finish; no small repo');
  const note = JSON.stringify({ probe: RUN, evidence: { visible: { passed: 5, total: 5 }, hidden: { passed: 4, total: 5 } } });
  await gitOk(['notes', '--ref=evidence', 'add', '-m', note, small.c3], { cwd: small.dir });
  small.notesOid = await revParse(small.dir, 'refs/notes/evidence');
  small.note = note;
  const pushed = await runGit(['push', '--porcelain', 'origin', 'refs/notes/evidence:refs/notes/evidence'], { cwd: small.dir, token: small.token?.plaintext });
  S.push = classifyPush(pushed);
  S.pushAccepted = pushed.code === 0;
  log(`   push refs/notes/evidence: ${S.pushAccepted ? 'accepted' : `rejected (${S.push.stderrFirstLine})`}`);

  const lr = await lsRemote(small.remote, small.token?.plaintext);
  S.lsRemote = { ok: lr.ok, ms: lr.ms, refs: Object.keys(lr.refs).sort(), head: lr.head, error: lr.error };
  S.advertised = lr.refs['refs/notes/evidence'] === small.notesOid;
  small.refs = lr.refs;
  small.head = lr.head;

  // Fetch it back into a fresh clone, using a read-only token.
  const rt = await mintToken(small, 'read', 600);
  S.readTokenMint = rt.ok ? { ok: true, clientMs: rt.clientMs, resultKeys: rt.resultKeys } : rt;
  if (rt.ok) {
    const cd = path.join(WORK, 'small-notes-clone');
    const cl = await runGit(['clone', '-q', small.remote, cd], { cwd: WORK, token: rt.token.plaintext });
    S.cloneWithReadToken = { ok: cl.code === 0, ms: cl.ms, error: cl.code === 0 ? null : firstLine(cl.stderr) };
    if (cl.code === 0) {
      const f = await runGit(['fetch', '-q', 'origin', 'refs/notes/evidence:refs/notes/evidence'], { cwd: cd, token: rt.token.plaintext });
      S.fetchBack = { ok: f.code === 0, ms: f.ms, error: f.code === 0 ? null : firstLine(f.stderr) };
      if (f.code === 0) {
        const show = await runGit(['notes', '--ref=evidence', 'show', small.c3], { cwd: cd });
        S.fetchBack.contentMatches = show.code === 0 && show.stdout.trim() === note;
      }
    }
    S.revokeReadToken = await revokeToken(rt.token);
  }

  // The binding's view of the notes ref.
  const lg = await api('GET', `/repos/${small.name}/log?ref=${encodeURIComponent('refs/notes/evidence')}&limit=5`);
  S.bindingLog = { status: lg.status, count: Array.isArray(lg.json?.commits) ? lg.json.commits.length : null, firstMatches: lg.json?.commits?.[0]?.hash === small.notesOid, workerMs: callMs(lg, 'log'), error: lg.ok ? null : apiErr(lg) };
  const rf = await api('GET', `/repos/${small.name}/file?ref=${encodeURIComponent('refs/notes/evidence')}&path=${small.c3}`);
  S.bindingReadFile = { status: rf.status, matches: rf.bytes ? rf.bytes.toString('utf8').trim() === note : false, workerMs: callMs(rf, 'readFile'), error: rf.ok ? null : apiErr(rf) };
}

async function forksSection(S) {
  const small = ctx.small;
  const big = ctx.big;
  if (!small?.dir || !big?.dir) throw new ProbeError('setup did not finish');
  if (!small.refs) {
    const lr = await lsRemote(small.remote, small.token?.plaintext);
    small.refs = lr.refs;
    small.head = lr.head;
  }
  big.refs ??= big.localRefs;
  big.head ??= `refs/heads/${big.defaultBranch}`;
  S.sourceRefs = { small: Object.keys(small.refs).sort(), big: Object.keys(big.refs).sort() };
  S.forks = [];
  const one = async (spec) => {
    const out = await measureFork(spec);
    S.forks.push(out);
    return out;
  };
  await one({ suffix: 'sf-dbo1', src: small, dbo: true, clone: true });
  await one({ suffix: 'sf-all1', src: small, dbo: false, clone: true });
  // Two forks of the same source at the same time, as racing attempts would do.
  const started = performance.now();
  const pair = await Promise.allSettled([measureFork({ suffix: 'sf-c1', src: small, dbo: true, concurrent: true }), measureFork({ suffix: 'sf-c2', src: small, dbo: true, concurrent: true })]);
  for (const p of pair) {
    if (p.status === 'fulfilled') S.forks.push(p.value);
    else if (p.reason instanceof BudgetExceeded || p.reason instanceof AbortedError) throw p.reason;
    else S.forks.push({ concurrent: true, error: clip(p.reason?.message, 300) });
  }
  S.concurrentPairWallMs = since(started);
  await one({ suffix: 'bf-dbo1', src: big, dbo: true, clone: true });
  for (let i = 2; i <= opts.forkSamples; i++) await one({ suffix: `bf-dbo${i}`, src: big, dbo: true });
}

async function measureFork(spec) {
  const name = repoName(spec.suffix);
  const out = { fork: name, source: spec.src.kind, defaultBranchOnly: spec.dbo, concurrent: !!spec.concurrent };
  budget.check(2);
  ledgerSet(name, { kind: 'fork', parent: spec.src.name, state: 'creating' });
  const r = await api('POST', `/repos/${spec.src.name}/fork`, { name, defaultBranchOnly: spec.dbo }, { timeoutMs: 300_000 });
  out.forkCall = { status: r.status, clientMs: r.clientMs, workerMs: callMs(r, 'fork'), getMs: callMs(r, 'get') };
  if (r.status !== 201 || !r.json?.result?.remote) {
    out.error = apiErr(r);
    out.errorCode = r.json?.code ?? null;
    ledgerSet(name, { state: 'unknown' });
    log(`   fork ${name}: FAILED ${out.error}`);
    return out;
  }
  const returnedAt = performance.now();
  const token = addToken(name, r.json.token, { source: 'fork', scope: 'write', expiresAt: r.json.tokenExpiresAt });
  ledgerSet(name, { state: 'created' });
  assertRemote(r.json.result.remote);
  const repo = { name, kind: 'fork', remote: r.json.result.remote, defaultBranch: r.json.result.defaultBranch || spec.src.defaultBranch, token };
  REPOS.set(name, repo);
  out.resultKeys = r.json.resultKeys;
  out.resultExtras = Object.fromEntries(Object.entries(r.json.result).filter(([k]) => !['id', 'name', 'description', 'defaultBranch', 'remote'].includes(k)));

  // Control plane: does get() still say FORK_IN_PROGRESS?
  const ready = { polls: 0, codes: [] };
  for (let i = 0; i <= READY_POLL.length; i++) {
    const g = await api('GET', `/repos/${name}/ready`, undefined, { expectOps: 1 });
    ready.polls++;
    if (g.status === 200) {
      ready.ok = true;
      ready.msAfterForkReturned = since(returnedAt);
      break;
    }
    ready.codes.push(g.json?.code ?? g.status);
    if (i === READY_POLL.length || (g.status !== 409 && g.status !== 404)) {
      ready.ok = false;
      ready.error = apiErr(g);
      break;
    }
    await sleep(READY_POLL[i]);
  }
  out.ready = ready;

  // Data plane: when does git see the refs?
  const expectRef = `refs/heads/${spec.src.defaultBranch}`;
  const data = { polls: 0, errors: [] };
  let refs = null;
  for (let i = 0; i <= DATA_POLL.length; i++) {
    const lr = await lsRemote(repo.remote, repo.token?.plaintext);
    data.polls++;
    if (lr.ok && lr.refs[expectRef]) {
      data.ok = true;
      data.msAfterForkReturned = since(returnedAt);
      data.lsRemoteMs = lr.ms;
      refs = lr.refs;
      data.head = lr.head;
      break;
    }
    data.errors.push(lr.ok ? `refs: ${Object.keys(lr.refs).length}` : lr.error);
    if (i === DATA_POLL.length) {
      data.ok = false;
      break;
    }
    await sleep(DATA_POLL[i]);
  }
  out.dataPlane = data;
  if (refs) {
    const src = spec.src.refs ?? {};
    const all = [...new Set([...Object.keys(src), ...Object.keys(refs)])].sort();
    out.refs = {
      carried: all.filter((k) => src[k] && refs[k] === src[k]),
      differentOid: all.filter((k) => src[k] && refs[k] && refs[k] !== src[k]),
      missing: all.filter((k) => src[k] && !refs[k]),
      extra: all.filter((k) => !src[k] && refs[k]),
    };
    out.headMatches = data.head === (spec.src.head ?? `refs/heads/${spec.src.defaultBranch}`);
    out.notesCarried = Boolean(refs['refs/notes/evidence']);
  }

  if (spec.clone && refs) {
    // Clone until it works (objects could lag behind refs): up to three attempts.
    const cd = path.join(WORK, `clone-${spec.suffix}`);
    const attempts = [];
    let cl = null;
    for (const wait of [0, 1000, 2000]) {
      if (wait) await sleep(wait);
      await fsp.rm(cd, { recursive: true, force: true });
      cl = await runGit(['clone', '-q', '--no-checkout', repo.remote, cd], { cwd: WORK, token: repo.token?.plaintext, timeoutMs: 600_000 });
      attempts.push({ ok: cl.code === 0, ms: cl.ms, atMs: since(returnedAt), error: cl.code === 0 ? null : firstLine(cl.stderr) });
      if (cl.code === 0) break;
    }
    out.clone = { ok: cl.code === 0, ms: cl.ms, attempts: attempts.length, msAfterForkReturned: attempts[attempts.length - 1].atMs, error: cl.code === 0 ? null : attempts[attempts.length - 1].error, failedAttempts: attempts.filter((a) => !a.ok) };
    if (cl.code === 0) {
      const head = await runGit(['rev-parse', 'HEAD'], { cwd: cd });
      out.clone.headCommitMatches = head.stdout.trim() === spec.src.refs?.[expectRef];
      if (refs['refs/notes/evidence'] && spec.src.note) {
        const f = await runGit(['fetch', '-q', 'origin', 'refs/notes/evidence:refs/notes/evidence'], { cwd: cd, token: repo.token?.plaintext });
        const show = f.code === 0 ? await runGit(['notes', '--ref=evidence', 'show', spec.src.c3], { cwd: cd }) : null;
        out.notesReadableInFork = Boolean(show && show.code === 0 && show.stdout.trim() === spec.src.note);
      }
    }
    const info = await api('GET', `/repos/${name}`);
    const documented = ['id', 'name', 'description', 'defaultBranch', 'createdAt', 'updatedAt', 'lastPushAt', 'source', 'readOnly', 'remote'];
    out.info = info.ok
      ? { source: info.json.info?.source ?? null, defaultBranch: info.json.info?.defaultBranch ?? null, readOnly: info.json.info?.readOnly ?? null, keys: info.json.infoKeys, undocumented: Object.fromEntries(Object.entries(info.json.info ?? {}).filter(([k]) => !documented.includes(k))) }
      : { error: apiErr(info) };
  }

  log(`   fork ${name}: ${out.forkCall.clientMs} ms; ready after ${ready.polls} poll(s); git refs after ${data.polls} poll(s)${out.refs ? `; carried ${out.refs.carried.length}/${Object.keys(spec.src.refs ?? {}).length} refs${out.notesCarried ? ' incl. notes' : ''}` : ''}`);
  out.delete = await deleteRepo(name);
  return out;
}

async function pushSection(S) {
  const pr = ctx.push;
  if (!pr?.base) throw new ProbeError('setup did not finish; no push repo');
  const tok = pr.token?.plaintext;
  const b = pr.defaultBranch;
  const A = path.join(WORK, 'push-a');
  const B = path.join(WORK, 'push-b');
  await gitOk(['clone', '-q', pr.remote, A], { cwd: WORK, token: tok });
  await gitOk(['clone', '-q', pr.remote, B], { cwd: WORK, token: tok });
  const fetchReset = async (dir) => {
    await gitOk(['fetch', '-q', 'origin'], { cwd: dir, token: tok });
    await gitOk(['checkout', '-q', '-B', b, `origin/${b}`], { cwd: dir });
    return revParse(dir, `origin/${b}`);
  };
  const push = (dir, extra = [], refspec = b) => runGit(['push', '--porcelain', ...extra, 'origin', refspec], { cwd: dir, token: tok });

  // 3a. Natural races: both clones commit on the same base and push at the same instant.
  S.races = [];
  let lastWinner = null;
  for (let round = 1; round <= opts.raceRounds; round++) {
    const [baseA, baseB] = await Promise.all([fetchReset(A), fetchReset(B)]);
    if (lastWinner) S.races[S.races.length - 1].remoteHeadIsWinner = baseA === lastWinner;
    const [ca, cb] = await Promise.all([commitFile(A, `race-${round}-a.txt`, `a ${round}\n`, `race ${round} a`), commitFile(B, `race-${round}-b.txt`, `b ${round}\n`, `race ${round} b`)]);
    const [ra, rb] = await Promise.all([push(A), push(B)]);
    const res = [{ who: 'A', r: classifyPush(ra), c: ca }, { who: 'B', r: classifyPush(rb), c: cb }];
    const winners = res.filter((x) => x.r.ok);
    const loser = res.find((x) => !x.r.ok);
    lastWinner = winners.length === 1 ? winners[0].c : null;
    S.races.push({
      round,
      sameBase: baseA === baseB,
      winners: winners.map((x) => x.who),
      exactlyOneWinner: winners.length === 1,
      loserRejectedBy: loser?.r.rejectedBy ?? null,
      loserPorcelain: loser?.r.porcelain ?? [],
      loserRemoteMessages: loser?.r.remoteMessages ?? [],
      loserStderr: loser?.r.stderr ?? null,
      pushMs: [res[0].r.ms, res[1].r.ms],
    });
    log(`   race ${round}: winners=${winners.map((x) => x.who).join(',') || 'none'}; loser rejected by ${loser?.r.rejectedBy ?? '-'}${loser?.r.porcelain?.[0] ? ` "${loser.r.porcelain[0].summary}"` : ''}`);
  }

  // 3b. Deterministic server-side compare-and-swap: a raw receive-pack whose old-oid is stale.
  const H = await fetchReset(B);
  if (lastWinner && S.races.length) S.races[S.races.length - 1].remoteHeadIsWinner = H === lastWinner;
  const adv = await gitHttp(pr.remote, { service: 'git-receive-pack', token: tok });
  const advert = adv.bytes ? parseAdvert(adv.bytes) : null;
  S.receivePackAdvert = { status: adv.status, ms: adv.ms, contentType: adv.contentType, colo: adv.colo, version: advert?.version ?? null, caps: advert?.caps ?? [], error: adv.error ?? null, text: adv.text ?? undefined };
  const caps = advert?.caps ?? [];
  const agent = caps.find((c) => c.startsWith('agent=')) ?? null;
  S.serverAgent = agent;
  const stale = await revParse(B, `${H}~1`);
  await gitOk(['checkout', '-q', '--detach', stale], { cwd: B });
  const C = await commitFile(B, 'stale.txt', 'stale\n', 'built on a stale base');
  const reqCaps = ['report-status', `agent=holdout-probe/${VERSION}`];
  const body = await receivePackBody(B, [`${stale} ${C} refs/heads/${b}`], reqCaps, `${C}\n^${stale}\n`);
  const raw = await gitHttp(pr.remote, { service: 'git-receive-pack', post: true, token: tok, body, timeoutMs: 60_000 });
  const rep = raw.bytes ? parseReport(raw.bytes) : null;
  S.rawStalePush = { status: raw.status, ms: raw.ms, contentType: raw.contentType, unpack: rep?.unpack ?? null, refLines: rep?.refs ?? [], lines: rep?.lines ?? [], text: raw.text ?? undefined, error: raw.error ?? null };
  S.rawStalePush.rejected = (rep?.refs ?? []).some((l) => l.startsWith('ng '));
  S.rawStalePush.reason = (rep?.refs ?? []).find((l) => l.startsWith('ng '))?.replace(/^ng \S+ ?/, '') ?? null;
  log(`   raw stale receive-pack: ${S.rawStalePush.rejected ? `rejected "${S.rawStalePush.reason}"` : `NOT rejected (${raw.status} ${rep?.refs?.join('; ') ?? raw.error ?? ''})`}`);

  // 3d. Server-side atomicity: create a side ref and update the branch from a stale base in one atomic request.
  S.atomicAdvertised = caps.includes('atomic');
  if (S.atomicAdvertised) {
    const abody = await receivePackBody(B, [`${ZERO_OID} ${C} refs/heads/probe-atomic`, `${stale} ${C} refs/heads/${b}`], ['report-status', 'atomic', `agent=holdout-probe/${VERSION}`], `${C}\n^${stale}\n`);
    const araw = await gitHttp(pr.remote, { service: 'git-receive-pack', post: true, token: tok, body: abody, timeoutMs: 60_000 });
    const arep = araw.bytes ? parseReport(araw.bytes) : null;
    S.rawAtomicPush = { status: araw.status, unpack: arep?.unpack ?? null, refLines: arep?.refs ?? [], error: araw.error ?? null, text: araw.text ?? undefined };
  }
  const after = await lsRemote(pr.remote, tok);
  S.rawStalePush.branchUnchanged = after.refs[`refs/heads/${b}`] === H;
  if (S.rawAtomicPush) {
    S.rawAtomicPush.sideRefCreated = Boolean(after.refs['refs/heads/probe-atomic']);
    S.rawAtomicPush.allOrNothing = !S.rawAtomicPush.sideRefCreated && S.rawStalePush.branchUnchanged;
  }

  // 3b (client side). What git itself prints for stale pushes.
  await fetchReset(A);
  await commitFile(A, 'advance.txt', 'advance\n', 'advance the branch');
  const adva = await push(A);
  S.advanceForStaleTest = { ok: adva.code === 0 };
  await gitOk(['checkout', '-q', '-B', b, H], { cwd: B }); // B still believes the branch is at H
  await commitFile(B, 'b-stale.txt', 'b\n', 'B on an old base');
  const fetchFirst = await push(B);
  S.staleWithoutFetch = classifyPush(fetchFirst);
  await gitOk(['fetch', '-q', 'origin'], { cwd: B, token: tok });
  const nonFf = await push(B);
  S.staleAfterFetch = classifyPush(nonFf);

  // 3c. --force-with-lease.
  const leaseStale = await push(B, [`--force-with-lease=${b}:${H}`]);
  S.leaseWithStaleExpectation = classifyPush(leaseStale);
  const current = await revParse(B, `origin/${b}`);
  const leaseOk = await push(B, [`--force-with-lease=${b}:${current}`]);
  S.leaseWithCurrentExpectation = { ...classifyPush(leaseOk), note: 'non-fast-forward rewrite with a correct lease: shows whether the server accepts force pushes' };
  const [la, lb] = await Promise.all([fetchReset(A), fetchReset(B)]);
  await Promise.all([commitFile(A, 'lease-a.txt', 'a\n', 'lease race a'), commitFile(B, 'lease-b.txt', 'b\n', 'lease race b')]);
  const [lra, lrb] = await Promise.all([push(A, [`--force-with-lease=${b}:${la}`]), push(B, [`--force-with-lease=${b}:${lb}`])]);
  const lres = [classifyPush(lra), classifyPush(lrb)];
  S.leaseRace = { sameBase: la === lb, winners: lres.filter((x) => x.ok).length, loserRejectedBy: lres.find((x) => !x.ok)?.rejectedBy ?? null, loserPorcelain: lres.find((x) => !x.ok)?.porcelain ?? [], exactlyOneWinner: lres.filter((x) => x.ok).length === 1 };

  // 3d (client side). git push --atomic with one ref that cannot be updated.
  const atomicCli = await runGit(['push', '--porcelain', '--atomic', 'origin', `HEAD:refs/heads/atomic-cli`, `${C}:refs/heads/${b}`], { cwd: B, token: tok });
  S.atomicCli = classifyPush(atomicCli);

  // 3e. Protocol versions: raw advertisements, then real pushes with protocol.version 1 and 2.
  const rp1 = await gitHttp(pr.remote, { service: 'git-receive-pack', token: tok, protocol: 'version=1' });
  const rp2 = await gitHttp(pr.remote, { service: 'git-receive-pack', token: tok, protocol: 'version=2' });
  const up2 = await gitHttp(pr.remote, { service: 'git-upload-pack', token: tok, protocol: 'version=2' });
  const summarize = (h) => {
    const a = h.bytes && h.status === 200 ? parseAdvert(h.bytes) : null;
    return { status: h.status, version: a?.version ?? null, serviceLine: a?.hasServiceLine ?? null, caps: a?.caps ?? [], text: h.text ?? undefined, error: h.error ?? undefined };
  };
  S.adverts = { receivePackV0: { status: adv.status, version: advert?.version ?? null }, receivePackV1: summarize(rp1), receivePackV2: summarize(rp2), uploadPackV2: summarize(up2) };
  S.protocolPushes = {};
  await fetchReset(A);
  for (const v of [1, 2]) {
    await gitOk(['checkout', '-q', '-B', `proto-v${v}`, `origin/${b}`], { cwd: A });
    await commitFile(A, `proto-v${v}.txt`, `v${v}\n`, `protocol.version=${v} push`);
    const pv = await runGit(['push', '--porcelain', 'origin', `proto-v${v}`], { cwd: A, token: tok, config: [['protocol.version', String(v)]] });
    S.protocolPushes[`v${v}`] = classifyPush(pv);
  }
  const del = await runGit(['push', '--porcelain', 'origin', ':refs/heads/proto-v1'], { cwd: A, token: tok });
  S.branchDeletion = classifyPush(del);
}

async function tokensSection(S) {
  const pr = ctx.push;
  if (!pr?.base) throw new ProbeError('setup did not finish; no push repo');
  const A = path.join(WORK, 'push-a');
  const haveA = fs.existsSync(path.join(A, '.git'));

  // 4c starts first: a 60-second token, so its expiry can be watched at the end.
  const e = await mintToken(pr, 'write', 60);
  S.ttl60 = e.ok ? { minted: true, clientMs: e.clientMs, expiresAt: e.expiresAt, expiresAtFromToken: e.expiresAtFromToken } : e;
  if (e.ok) S.ttl60.worksImmediately = brief(await authProbe(pr.remote, e.token.plaintext));

  // 4a. A read token trying to push.
  const rt = await mintToken(pr, 'read', 300);
  if (rt.ok) {
    if (haveA) {
      await gitOk(['checkout', '-q', '-B', 'read-try', 'HEAD'], { cwd: A });
      await commitFile(A, 'read-try.txt', 'x\n', 'push with a read token');
      S.readTokenPush = classifyPush(await runGit(['push', '--porcelain', 'origin', 'read-try'], { cwd: A, token: rt.token.plaintext }));
    }
    S.readTokenReceivePack = brief(await authProbe(pr.remote, rt.token.plaintext));
    const lr = await lsRemote(pr.remote, rt.token.plaintext);
    S.readTokenLsRemote = { ok: lr.ok, error: lr.error };
  } else S.readTokenMint = rt;

  // 4d. No token, a well-formed unknown token, another repo's token.
  S.noToken = brief(await authProbe(pr.remote, null));
  const fake = `art_v1_${'0'.repeat(40)}?expires=${Math.floor(Date.now() / 1000) + 3600}`;
  S.unknownToken = brief(await authProbe(pr.remote, fake));
  if (ctx.small?.token && !ctx.small.token.revoked) S.otherRepoToken = brief(await authProbe(pr.remote, ctx.small.token.plaintext));

  // 4f. TTL below the documented minimum.
  const bad = await api('POST', `/repos/${pr.name}/tokens`, { scope: 'write', ttl: 59 });
  S.ttl59 = { status: bad.status, code: bad.json?.code ?? null, error: bad.status === 201 ? null : apiErr(bad) };
  if (bad.status === 201 && bad.json?.token) {
    const t = addToken(pr.name, bad.json.token, { id: bad.json.id, scope: 'write', source: 'mint-write-59s' });
    S.ttl59.acceptedExpiresAt = bad.json.expiresAt;
    await revokeToken(t);
  }

  // 4b. Revocation latency: how long after revokeToken() returns do pushes still authenticate?
  const w = await mintToken(pr, 'write', 600);
  if (w.ok) {
    const pre = await authProbe(pr.remote, w.token.plaintext);
    const rv = await revokeOnce(w.token, 'token');
    if (!rv.revoked) rv.fallback = await revokeToken(w.token);
    const revokedAt = performance.now();
    const polls = [];
    let deniedAfterMs = null;
    for (let i = 0; i <= REVOKE_POLL.length; i++) {
      const p = await authProbe(pr.remote, w.token.plaintext);
      polls.push({ atMs: since(revokedAt), status: p.status ?? p.error });
      if (p.status === 401 || p.status === 403) {
        deniedAfterMs = since(revokedAt);
        break;
      }
      if (i < REVOKE_POLL.length) await sleep(REVOKE_POLL[i]);
    }
    S.revocation = {
      preStatus: pre.status,
      revokeCall: rv,
      deniedAfterMs,
      polls: polls.length,
      firstDeniedStatus: polls.find((p) => p.status === 401 || p.status === 403)?.status ?? null,
      otherStatuses: [...new Set(polls.map((p) => p.status).filter((st) => st !== 200 && st !== 401 && st !== 403))],
      pollLog: polls.length > 12 ? [...polls.slice(0, 6), { skipped: polls.length - 12 }, ...polls.slice(-6)] : polls,
    };
    if (haveA) S.revocation.pushAfter = classifyPush(await runGit(['push', '--porcelain', 'origin', 'HEAD:refs/heads/revoked-try'], { cwd: A, token: w.token.plaintext }));
    S.revocation.uploadPackAfter = brief(await authProbe(pr.remote, w.token.plaintext, 'git-upload-pack'));
    log(`   revocation: denied ${deniedAfterMs === null ? 'NOT within the poll window' : `${deniedAfterMs} ms after revokeToken returned`} (revokeToken took ${rv.clientMs} ms, returned ${rv.returned})`);
  }

  // 4e. Revoke by id immediately after minting (artifacts-worker's setup script saw misses).
  const x = await mintToken(pr, 'write', 600);
  if (x.ok) {
    const tries = [];
    let rv = await revokeOnce(x.token, 'id');
    tries.push({ atMs: 0, returned: rv.returned, status: rv.status });
    const started = performance.now();
    for (let i = 0; !rv.revoked && i < REVOKE_ID_RETRY.length; i++) {
      await sleep(REVOKE_ID_RETRY[i]);
      rv = await revokeOnce(x.token, 'id');
      tries.push({ atMs: since(started), returned: rv.returned, status: rv.status });
    }
    S.revokeByIdRightAfterMint = { firstTryReturned: tries[0].returned, tries, revoked: rv.revoked, statusAfter: brief(await authProbe(pr.remote, x.token.plaintext)) };
  }

  // Token listing shape and states.
  const lt = await api('GET', `/repos/${pr.name}/tokens`);
  if (lt.ok) {
    const byId = new Map((lt.json.tokens ?? []).map((t) => [t.id, t]));
    const stateOf = (m) => (m?.ok && m.token.id ? byId.get(m.token.id)?.state ?? 'not listed' : null);
    S.listTokens = { shape: lt.json.shape, total: lt.json.total, count: lt.json.tokens?.length ?? 0, keys: lt.json.tokenKeys, states: { ttl60: stateOf(e), read: stateOf(rt), revokedByToken: stateOf(w), revokedById: stateOf(x) }, workerMs: callMs(lt, 'listTokens') };
  } else S.listTokens = { error: apiErr(lt) };

  // 4c. Expiry: check shortly before, then poll from the nominal expiry until it is refused.
  if (e.ok) {
    const expUnix = Number(/[?&]expires=(\d+)/.exec(e.token.plaintext)?.[1] ?? 0) || Math.floor(Date.parse(e.expiresAt) / 1000);
    const skew = stats(CLOCK)?.p50 ?? 0; // server clock minus local clock (ms, +-500)
    const localExpiry = expUnix * 1000 - skew;
    const waitPre = localExpiry - 5000 - Date.now();
    if (waitPre > 0) {
      log(`   waiting ${Math.round(waitPre / 1000)} s for the 60 s token to near expiry...`);
      await sleep(waitPre);
    }
    S.ttl60.fiveSecondsBefore = brief(await authProbe(pr.remote, e.token.plaintext));
    const waitExp = localExpiry + 500 - Date.now();
    if (waitExp > 0) await sleep(waitExp);
    const polls = [];
    let deniedAfterExpiryMs = null;
    for (let i = 0; i <= EXPIRY_POLL.length; i++) {
      const p = await authProbe(pr.remote, e.token.plaintext);
      const rel = Date.now() + skew - expUnix * 1000;
      polls.push({ msAfterExpiry: rel, status: p.status ?? p.error });
      if (p.status === 401 || p.status === 403) {
        deniedAfterExpiryMs = rel;
        break;
      }
      if (i < EXPIRY_POLL.length) await sleep(EXPIRY_POLL[i]);
    }
    S.ttl60.clockSkewMsEstimate = round(skew);
    S.ttl60.deniedAfterExpiryMs = deniedAfterExpiryMs;
    S.ttl60.polls = polls.length > 12 ? [...polls.slice(0, 6), { skipped: polls.length - 12 }, ...polls.slice(-6)] : polls;
    if (haveA) S.ttl60.pushAfterExpiry = classifyPush(await runGit(['push', '--porcelain', 'origin', 'HEAD:refs/heads/expired-try'], { cwd: A, token: e.token.plaintext }));
    S.ttl60.revokeAfterExpiry = await revokeToken(e.token);
    log(`   expiry: refused ${deniedAfterExpiryMs === null ? 'NOT within the poll window' : `${deniedAfterExpiryMs} ms after the nominal expiry`} (clock skew estimate ${round(skew)} ms)`);
  }
  if (rt.ok) S.revokeReadToken = await revokeToken(rt.token);
}

async function readSection(S) {
  const h = ctx.history;
  if (!h?.head) throw new ProbeError('setup did not finish; no history repo');
  const n = opts.samples;

  // Baselines: one binding call that does almost nothing, and one git round trip.
  const binding = [];
  for (let i = 0; i < 3; i++) binding.push(callMs(await api('GET', `/repos/${h.name}/ready`, undefined, { expectOps: 1 }), 'get'));
  const gitRtt = [];
  for (let i = 0; i < 3; i++) gitRtt.push((await authProbe(h.remote, h.token?.plaintext, 'git-upload-pack')).ms);
  S.baselines = { bindingGetMs: stats(binding), gitInfoRefsMs: stats(gitRtt) };

  const b = h.defaultBranch;
  const ops = [
    { label: 'log limit=1', op: 'log', args: { ref: b, limit: 1 } },
    { label: 'log limit=200', op: 'log', args: { ref: b, limit: 200 } },
    { label: 'log offset=150 limit=50', op: 'log', args: { ref: b, offset: 150, limit: 50 } },
    { label: 'readFile README.md @branch', op: 'readFile', args: { ref: b, path: 'README.md' } },
    { label: 'readFile log.txt @150 commits back', op: 'readFile', args: { ref: h.old, path: 'log.txt' } },
    { label: 'readFile 256 KiB @branch', op: 'readFile', args: { ref: b, path: 'big/blob-256k.bin' } },
    { label: 'readCommit head', op: 'readCommit', args: { hash: h.head } },
    { label: 'readTree root', op: 'readTree', args: { hash: h.rootTree } },
  ];
  const bench = await api('POST', `/repos/${h.name}/bench`, { n, ops }, { expectOps: 1 + ops.length * n, timeoutMs: 180_000 });
  if (!bench.ok) throw new ProbeError(`bench failed: ${apiErr(bench)}`);
  S.latency = {};
  const res = Object.fromEntries(bench.json.results.map((r) => [r.label, r]));
  for (const r of bench.json.results) {
    S.latency[r.label] = { ...stats(r.samples.map((s) => s.ms)), errors: r.samples.filter((s) => !s.ok).map((s) => s.error) };
  }
  const sum = (label) => res[label]?.samples?.[0]?.summary ?? null;
  S.correctness = {
    log200Count: sum('log limit=200')?.count ?? null,
    log200FirstIsHead: sum('log limit=200')?.first === h.head,
    log200LastIsRoot: sum('log limit=200')?.last === h.commits[199],
    logOffsetFirstMatches: sum('log offset=150 limit=50')?.first === h.commits[150],
    logOffsetCount: sum('log offset=150 limit=50')?.count ?? null,
    logEntryKeys: sum('log limit=1')?.keys ?? null,
    logTimestampType: sum('log limit=1')?.authoredAtType ?? null,
    readFileReadmeMatches: sum('readFile README.md @branch')?.sha256 === h.sha.readme,
    readFileOldMatches: sum('readFile log.txt @150 commits back')?.sha256 === h.sha.oldLog,
    readFile256Matches: sum('readFile 256 KiB @branch')?.sha256 === h.sha.blob256,
    readFileContentType: sum('readFile README.md @branch')?.type ?? null,
    readCommitTreeMatches: sum('readCommit head')?.treeHash === h.rootTree,
    readCommitKeys: sum('readCommit head')?.keys ?? null,
    readTreeShape: sum('readTree root')?.shape ?? null,
    readTreeNamesMatch: JSON.stringify([...(sum('readTree root')?.names ?? [])].sort()) === JSON.stringify(h.rootNames),
    readTreeImmediateChildrenOnly: sum('readTree root') ? sum('readTree root').nestedNames === 0 && sum('readTree root').entries === h.rootNames.length : null,
    readTreeModes: sum('readTree root')?.modes ?? null,
  };

  // readTree depth: resolving a path 8 directories deep costs one readTree per level.
  const walkPath = 'deep/l1/l2/l3/l4/l5/l6/leaf.txt';
  const walk = await api('POST', `/repos/${h.name}/bench`, { n: 1, ops: [{ label: 'walk', op: 'walk', args: { commit: h.head, path: walkPath } }] }, { expectOps: 1 + 9 });
  const ws = walk.json?.results?.[0]?.samples?.[0];
  S.walk = ws ? { path: walkPath, totalMs: ws.ms, found: ws.summary?.found ?? false, hashMatches: ws.summary?.hash === h.leaf, readTreeCalls: ws.summary?.levels?.length ?? null, perLevelMs: (ws.summary?.levels ?? []).map((l) => l.ms), error: ws.error ?? null } : { error: apiErr(walk) };

  // Edge cases where the emulator had to guess.
  const edges = [
    { label: 'readTree(commit hash)', op: 'readTree', args: { hash: h.head } },
    { label: 'readFile(missing path)', op: 'readFile', args: { ref: b, path: 'no/such/file.txt' } },
    { label: 'log(unknown ref)', op: 'log', args: { ref: 'refs/heads/no-such-branch', limit: 5 } },
    { label: 'readCommit(unknown hash)', op: 'readCommit', args: { hash: 'f'.repeat(40) } },
  ];
  const edge = await api('POST', `/repos/${h.name}/bench`, { n: 1, ops: edges }, { expectOps: 1 + edges.length });
  S.edgeCases = Object.fromEntries((edge.json?.results ?? []).map((r) => {
    const s = r.samples[0];
    return [r.label, s.ok ? s.summary : { threw: s.error?.code ?? s.error?.name ?? 'error', message: s.error?.message }];
  }));
}

async function controlSection(S) {
  const names = [];
  const createMs = [];
  const createWorkerMs = [];
  const started = performance.now();
  for (let i = 1; i <= 20; i++) {
    const c = await createRepo(`cp${pad2(i)}`, 'control');
    names.push(c.repo.name);
    createMs.push(c.clientMs);
    createWorkerMs.push(c.workerMs);
  }
  const createWall = since(started);
  const deleteMs = [];
  const deleteWorkerMs = [];
  const firstRemote = REPOS.get(names[0])?.remote ?? null;
  const firstToken = TOKENS.find((t) => t.repo === names[0] && t.source === 'create');
  const delStarted = performance.now();
  for (const n of names) {
    const d = await deleteRepo(n, { revoke: false });
    if (!d.ok) throw new ProbeError(`delete ${n} failed (${d.status}): ${d.error}`);
    deleteMs.push(d.clientMs);
    deleteWorkerMs.push(d.workerMs);
  }
  const deleteWall = since(delStarted);
  S.creates = { clientMs: stats(createMs), workerMs: stats(createWorkerMs), wallMs: createWall, perSecond: round(20 / (createWall / 1000), 2) };
  S.deletes = { clientMs: stats(deleteMs), workerMs: stats(deleteWorkerMs), wallMs: deleteWall, perSecond: round(20 / (deleteWall / 1000), 2) };
  S.tokenOfDeletedRepo = firstToken && firstRemote ? brief(await authProbe(firstRemote, firstToken.plaintext, 'git-upload-pack')) : null;
  const gone = await api('GET', `/repos/${names[0]}/ready`, undefined, { expectOps: 1 });
  S.getAfterDelete = { status: gone.status, code: gone.json?.code ?? null };
  const l = await listProbeRepos();
  S.list = { clientMs: l.clientMs, workerMs: l.workerMs, leftoverControlRepos: l.names.filter((x) => names.includes(x)).length };
  log(`   20 creates: p50 ${S.creates.clientMs?.p50} ms (${S.creates.perSecond}/s); 20 deletes: p50 ${S.deletes.clientMs?.p50} ms`);
}

// ------------------------------------------------------------------------------------------
// cleanup
// ------------------------------------------------------------------------------------------

async function cleanup() {
  cleanupMode = true;
  budget.section = 'cleanup';
  const C = { revoked: [], revokeMisses: [], deleted: [], failures: [], leftovers: [], verified: false };
  log('== cleanup');
  for (const t of TOKENS) {
    if (t.revoked || t.deadByDelete || ledger.repos[t.repo]?.state === 'deleted') continue;
    try {
      const r = await revokeToken(t);
      C.revoked.push({ repo: t.repo, source: t.source, revoked: r.revoked, attempts: r.attempts ?? null });
      if (!r.revoked) C.revokeMisses.push({ repo: t.repo, source: t.source, log: r.log ?? null });
    } catch (e) {
      C.revokeMisses.push({ repo: t.repo, source: t.source, error: clip(e.message, 200) });
    }
  }
  const pending = Object.entries(ledger.repos).filter(([, v]) => v.state !== 'deleted').map(([name, v]) => ({ name, ...v }));
  pending.sort((a, b) => (a.kind === 'fork' ? -1 : 0) - (b.kind === 'fork' ? -1 : 0));
  for (const p of pending) {
    try {
      const d = await deleteRepo(p.name);
      if (d.ok) C.deleted.push(p.name);
      else C.failures.push({ repo: p.name, what: 'delete', status: d.status, error: d.error });
    } catch (e) {
      C.failures.push({ repo: p.name, what: 'delete', error: clip(e.message, 200) });
    }
  }
  try {
    let left = (await listProbeRepos()).names.filter((n) => n.startsWith(`${RUN}-`));
    if (left.length) {
      // Listing may lag behind deletes, or a create may have succeeded unseen: delete, then look again.
      await sleep(2000);
      for (const n of left) {
        const d = await deleteRepo(n);
        if (d.ok && !C.deleted.includes(n)) C.deleted.push(n);
      }
      left = (await listProbeRepos()).names.filter((n) => n.startsWith(`${RUN}-`));
    }
    C.leftovers = left;
    C.verified = true;
  } catch (e) {
    C.failures.push({ what: 'verify by listing', error: clip(e.message, 200) });
  }
  C.tokensHeld = TOKENS.length;
  C.tokensRevokedExplicitly = TOKENS.filter((t) => t.revoked).length;
  C.tokensRemovedWithTheirRepo = TOKENS.filter((t) => !t.revoked && t.deadByDelete).length;
  C.tokensUnaccounted = TOKENS.filter((t) => !t.revoked && !t.deadByDelete).length;
  // A token whose revoke call missed is still gone once its repo is deleted.
  C.clean = C.verified && C.leftovers.length === 0 && C.failures.length === 0 && C.tokensUnaccounted === 0;
  if (!C.clean) {
    const left = [...new Set([...C.leftovers, ...C.failures.map((f) => f.repo).filter(Boolean)])];
    C.manualCommands = left.map((n) => `cf artifacts namespaces repos delete ${n} --namespace default`);
    log(`   CLEANUP INCOMPLETE: ${left.join(', ') || 'see failures'}`);
  } else log(`   all ${Object.keys(ledger.repos).length} repos deleted; ${C.tokensRevokedExplicitly} tokens revoked, ${C.tokensRemovedWithTheirRepo} removed with their repo`);
  return C;
}

async function cleanupFromLedger() {
  if (!opts.ledger || !fs.existsSync(opts.ledger)) fail('--cleanup-only needs --ledger <file> (written by an earlier run)');
  const l = JSON.parse(fs.readFileSync(opts.ledger, 'utf8'));
  if (!RUN_RE.test(String(l.runId))) fail('ledger has no valid runId');
  RUN = l.runId;
  Object.assign(ledger, l);
  LEDGER_PATH = opts.ledger;
  const C = await cleanup();
  process.stdout.write(`${JSON.stringify({ runId: RUN, deleted: C.deleted, leftovers: C.leftovers, failures: C.failures, manualCommands: C.manualCommands ?? [] }, null, 2)}\n`);
  return C.verified && C.leftovers.length === 0 && C.failures.length === 0 ? 0 : 3;
}

async function cleanupStale() {
  const l = await listProbeRepos();
  const stale = l.names.filter((n) => STALE_RE.test(n) && !(RUN && n.startsWith(`${RUN}-`)));
  if (stale.length === 0) {
    log('no leftover probe repos');
    return 0;
  }
  log(`${stale.length} leftover probe repo(s): ${stale.join(', ')}`);
  if (!opts.yes) {
    log('re-run with --yes to delete them');
    return 0;
  }
  cleanupMode = true;
  let failed = 0;
  for (const n of stale) {
    const r = await api('DELETE', `/repos/${n}`, undefined, { expectOps: 1 });
    log(`   delete ${n}: ${r.status}`);
    if (r.status !== 200 && r.status !== 404) failed++;
  }
  return failed ? 3 : 0;
}

// ------------------------------------------------------------------------------------------
// answers and reports
// ------------------------------------------------------------------------------------------

/** Splits ref names into the default branch, other branches, tags, notes and anything else. */
function refKinds(names) {
  const def = `refs/heads/${ctx.small?.defaultBranch ?? 'main'}`;
  return {
    all: names,
    defaultBranch: names.filter((r) => r === def),
    otherBranches: names.filter((r) => r.startsWith('refs/heads/') && r !== def),
    tags: names.filter((r) => r.startsWith('refs/tags/')),
    notes: names.filter((r) => r.startsWith('refs/notes/')),
    other: names.filter((r) => !r.startsWith('refs/heads/') && !r.startsWith('refs/tags/') && !r.startsWith('refs/notes/')),
  };
}

function buildAnswers() {
  const A = [];
  const add = (id, question, answer, evidence = null) => A.push({ id, question, answer, evidence });
  const F = R.sections.forks ?? {};
  const forks = (F.forks ?? []).filter((f) => f.forkCall?.status === 201);
  const small = forks.filter((f) => f.source === 'small');
  const big = forks.filter((f) => f.source === 'big');
  const sStats = stats(small.map((f) => f.forkCall.clientMs));
  const bStats = stats(big.map((f) => f.forkCall.clientMs));
  if (F.status) {
    add('1a', 'Fork latency, small repo', sStats ? `p50 ${sStats.p50} ms (min ${sStats.min}, max ${sStats.max}, n=${sStats.n}) for the fork() call as seen from this machine; binding time p50 ${stats(small.map((f) => f.forkCall.workerMs))?.p50 ?? '?'} ms` : `no successful fork (${(F.forks ?? []).map((f) => f.error).filter(Boolean)[0] ?? F.error ?? 'see sections.forks'})`);
    add('1b', `Fork latency, ~${opts.bigMb} MiB repo`, bStats ? `p50 ${bStats.p50} ms (n=${bStats.n}); clone of the fork took ${big.find((f) => f.clone)?.clone?.ms ?? '?'} ms` : 'no successful fork of the big repo');
    const dbo = small.find((f) => f.defaultBranchOnly && !f.concurrent);
    const all = small.find((f) => !f.defaultBranchOnly);
    if (dbo?.refs) {
      const k = refKinds(dbo.refs.carried.concat(dbo.refs.differentOid));
      const notCopied = refKinds(dbo.refs.missing);
      add('1c', 'Does defaultBranchOnly: true copy only the default branch?', k.otherBranches.length === 0 ? `Branches: yes, only the default branch.${k.tags.length ? ` It also carried tags (${k.tags.join(', ')})` : ''}${k.notes.length ? `${k.tags.length ? ' and' : ' It also carried'} notes (${k.notes.join(', ')})` : ''}${k.other.length ? `, other refs (${k.other.join(', ')})` : ''}${k.tags.length || k.notes.length || k.other.length ? '.' : ''} Not copied: ${dbo.refs.missing.join(', ') || 'nothing'}.` : `No: it also carried the branches ${k.otherBranches.join(', ')}${k.tags.length ? `, tags ${k.tags.join(', ')}` : ''}${k.notes.length ? `, notes ${k.notes.join(', ')}` : ''}${k.other.length ? `, other refs ${k.other.join(', ')}` : ''}.${notCopied.all.length ? ` Not copied: ${notCopied.all.join(', ')}.` : ''}`, { defaultBranchOnly: dbo.refs, full: all?.refs ?? null });
    }
    if (all?.refs) add('1d', 'Which refs does a full fork carry?', `carried: ${all.refs.carried.join(', ') || 'none'}; missing: ${all.refs.missing.join(', ') || 'none'}; extra: ${all.refs.extra.join(', ') || 'none'}`);
    const firstTry = forks.filter((f) => f.ready?.polls === 1).length;
    const dataFirst = forks.filter((f) => f.dataPlane?.polls === 1).length;
    const inProgress = forks.filter((f) => (f.ready?.codes ?? []).some((c) => c === 'FORK_IN_PROGRESS')).length;
    const clones = forks.filter((f) => f.clone);
    if (forks.length) add('1e', 'Is a fork usable as soon as fork() returns?', `get() succeeded on the first try for ${firstTry}/${forks.length} forks (${inProgress} reported FORK_IN_PROGRESS first); git ls-remote saw the default branch on the first try for ${dataFirst}/${forks.length}; slowest data-plane readiness ${Math.max(0, ...forks.map((f) => f.dataPlane?.msAfterForkReturned ?? 0))} ms after fork() returned; clones worked on the first attempt for ${clones.filter((f) => f.clone.ok && f.clone.attempts === 1).length}/${clones.length}${clones.some((f) => !f.clone.ok) ? ` (${clones.filter((f) => !f.clone.ok).length} never worked)` : ''}.`);
    const pair = (F.forks ?? []).filter((f) => f.concurrent);
    if (pair.length) add('1f', 'Can two forks of the same source run at the same time?', pair.every((f) => f.forkCall?.status === 201) ? `Yes: both succeeded (${pair.map((f) => f.forkCall.clientMs).join(' ms and ')} ms; pair wall time ${F.concurrentPairWallMs} ms).` : `No: ${pair.map((f) => f.error ?? `${f.forkCall?.status}`).join('; ')}`);
  }
  const N = R.sections.notes ?? {};
  if (N.status) {
    add('2a', 'Can refs/notes/evidence be pushed and fetched back?', `push ${N.pushAccepted ? 'accepted' : 'REJECTED'}; advertised: ${N.advertised ? 'yes' : 'no'}; fetched back with a read token: ${N.fetchBack?.ok ? (N.fetchBack.contentMatches ? 'yes, content identical' : 'yes, but content differs') : 'no'}`);
    const withNotes = forks.filter((f) => f.source === 'small' && f.refs);
    if (withNotes.length) {
      const group = (list, label) => (list.length ? `${label} (${list.length}): ${list.filter((f) => f.notesCarried).length ? `notes carried in ${list.filter((f) => f.notesCarried).length}${list.some((f) => f.notesReadableInFork) ? ', content readable' : ''}` : 'no notes'}` : null);
      add('2b', 'Do notes survive a fork?', [group(withNotes.filter((f) => !f.defaultBranchOnly), 'full fork'), group(withNotes.filter((f) => f.defaultBranchOnly), 'defaultBranchOnly forks')].filter(Boolean).join('; '));
    }
    add('2c', 'Can the binding read the notes ref?', `log(ref=refs/notes/evidence): ${N.bindingLog?.status === 200 ? `${N.bindingLog.count} commit(s)${N.bindingLog.firstMatches ? ', head matches' : ''}` : N.bindingLog?.error ?? '?'}; readFile(refs/notes/evidence, <commit>): ${N.bindingReadFile?.matches ? 'returns the note' : N.bindingReadFile?.error ?? 'no'}`);
  }
  const P = R.sections.push ?? {};
  if (P.status) {
    const races = P.races ?? [];
    add('3a', 'Two concurrent pushes from the same base: exactly one wins?', races.length ? `${races.filter((r) => r.exactlyOneWinner).length}/${races.length} rounds had exactly one winner; losers rejected by: ${races.map((r) => r.loserRejectedBy ?? 'none').join(', ')}; lease race: ${P.leaseRace?.exactlyOneWinner ? 'one winner' : JSON.stringify(P.leaseRace?.winners)}` : 'not measured');
    add('3b', 'Exact rejection text for a stale push', `server (raw receive-pack, stale old-oid): ${P.rawStalePush?.rejected ? `"ng refs/heads/... ${P.rawStalePush.reason}"` : `not rejected (${P.rawStalePush?.status})`}; git without fetching: "${P.staleWithoutFetch?.porcelain?.[0]?.summary ?? P.staleWithoutFetch?.stderrFirstLine ?? '?'}"; after fetching: "${P.staleAfterFetch?.porcelain?.[0]?.summary ?? '?'}"; race loser: "${races.find((r) => r.loserPorcelain?.length)?.loserPorcelain?.[0]?.summary ?? '?'}"${races.find((r) => r.loserRemoteMessages?.length) ? ` with "${races.find((r) => r.loserRemoteMessages?.length).loserRemoteMessages[0].trim().replace(/[0-9a-f]{40}/g, '<oid>')}"` : ''}`);
    add('3c', '--force-with-lease behaviour', `stale lease: "${P.leaseWithStaleExpectation?.porcelain?.[0]?.summary ?? P.leaseWithStaleExpectation?.stderrFirstLine ?? '?'}"; correct lease on a non-fast-forward: ${P.leaseWithCurrentExpectation?.ok ? 'accepted (force pushes allowed)' : `refused: "${P.leaseWithCurrentExpectation?.porcelain?.[0]?.summary ?? P.leaseWithCurrentExpectation?.stderrFirstLine}"`}`);
    add('3d', '--atomic behaviour', `atomic advertised: ${P.atomicAdvertised ? 'yes' : 'no'}${P.rawAtomicPush ? `; raw atomic request with one stale command: ${P.rawAtomicPush.allOrNothing ? 'all-or-nothing (nothing applied)' : `NOT atomic (side ref created: ${P.rawAtomicPush.sideRefCreated})`}` : ''}; git push --atomic (one ref stale, checked by git itself): "${(P.atomicCli?.porcelain ?? []).map((x) => x.summary).join(' | ') || '?'}"${P.atomicCli?.stderrFirstLine ? `, "${P.atomicCli.stderrFirstLine}"` : ''}`);
    add('3e', 'Does a protocol v2 push fail?', `push with protocol.version=2: ${P.protocolPushes?.v2?.ok ? 'works (git falls back to v0 for receive-pack)' : `fails: ${P.protocolPushes?.v2?.stderrFirstLine}`}; protocol.version=1: ${P.protocolPushes?.v1?.ok ? 'works' : `fails: ${P.protocolPushes?.v1?.stderrFirstLine}`}; info/refs for receive-pack with Git-Protocol: version=2 answers with protocol v${P.adverts?.receivePackV2?.version ?? '?'} (HTTP ${P.adverts?.receivePackV2?.status ?? '?'}); upload-pack with version=2 answers v${P.adverts?.uploadPackV2?.version ?? '?'}`);
  }
  const T = R.sections.tokens ?? {};
  if (T.status) {
    add('4a', 'Read token used for a push', `info/refs?service=git-receive-pack: HTTP ${T.readTokenReceivePack?.status ?? '?'} "${firstLine(T.readTokenReceivePack?.text ?? '')}"; git push exit ${T.readTokenPush?.exitCode ?? '?'}: "${T.readTokenPush?.stderrFirstLine ?? ''}"`);
    add('4b', 'Revoked token: time until pushes fail', T.revocation ? (T.revocation.deniedAfterMs === null ? `still accepted at the end of the ${Math.round(REVOKE_POLL.reduce((a, b) => a + b, 0) / 1000)} s poll window` : `refused ${T.revocation.deniedAfterMs} ms after revokeToken() returned (HTTP ${T.revocation.firstDeniedStatus}; ${T.revocation.polls} poll(s) at 200 ms); revokeToken took ${T.revocation.revokeCall?.clientMs} ms`) : 'not measured');
    add('4c', 'Expired token behaviour (60 s TTL)', T.ttl60?.deniedAfterExpiryMs !== undefined ? `valid 5 s before expiry: HTTP ${T.ttl60.fiveSecondsBefore?.status}; refused ${T.ttl60.deniedAfterExpiryMs === null ? 'NOT within the poll window' : `${T.ttl60.deniedAfterExpiryMs} ms after the nominal expiry`} (clock skew estimate ${T.ttl60.clockSkewMsEstimate} ms, 1 s resolution)` : 'not measured');
    add('4d', 'Unauthenticated and wrong-token requests', `no token: HTTP ${T.noToken?.status} (WWW-Authenticate: ${T.noToken?.wwwAuthenticate ?? 'none'}); unknown token: HTTP ${T.unknownToken?.status}; another repo's token: HTTP ${T.otherRepoToken?.status ?? '?'}`);
    add('4e', 'revokeToken(id) right after createToken', T.revokeByIdRightAfterMint ? `first try returned ${T.revokeByIdRightAfterMint.firstTryReturned}; revoked after ${T.revokeByIdRightAfterMint.tries.length} attempt(s); token then gets HTTP ${T.revokeByIdRightAfterMint.statusAfter?.status}` : 'not measured');
    add('4f', 'TTL below 60 s', T.ttl59 ? `createToken(ttl=59): HTTP ${T.ttl59.status}${T.ttl59.code ? ` ${T.ttl59.code}` : ''}` : 'not measured');
  }
  const RD = R.sections.read ?? {};
  if (RD.status) {
    const l = RD.latency ?? {};
    const p = (k) => l[k]?.p50 ?? '?';
    add('5a', 'Read API latency (p50, ms, binding time via cf dev)', `log 1: ${p('log limit=1')}; log 200: ${p('log limit=200')}; log offset 150: ${p('log offset=150 limit=50')}; readFile small: ${p('readFile README.md @branch')}; readFile old commit: ${p('readFile log.txt @150 commits back')}; readFile 256 KiB: ${p('readFile 256 KiB @branch')}; readCommit: ${p('readCommit head')}; readTree root: ${p('readTree root')}; baseline get(): ${RD.baselines?.bindingGetMs?.p50 ?? '?'}`);
    add('5b', 'readTree depth', `immediate children only: ${RD.correctness?.readTreeImmediateChildrenOnly}; resolving an 8-level path took ${RD.walk?.readTreeCalls ?? '?'} readTree calls and ${RD.walk?.totalMs ?? '?'} ms (${(RD.walk?.perLevelMs ?? []).join('/')}); readTree(<commit hash>): ${describeEdge(RD.edgeCases?.['readTree(commit hash)'])}`);
    add('5c', 'Edge cases the emulator guessed', `readFile(missing path): ${describeEdge(RD.edgeCases?.['readFile(missing path)'])}; log(unknown ref): ${describeEdge(RD.edgeCases?.['log(unknown ref)'])}; readCommit(unknown hash): ${describeEdge(RD.edgeCases?.['readCommit(unknown hash)'])}; log timestamps are ${RD.correctness?.logTimestampType ?? '?'}s`);
  }
  const CP = R.sections.control ?? {};
  if (CP.status) add('6', 'Control plane: 20 sequential creates and deletes', CP.creates ? `create p50 ${CP.creates.clientMs?.p50} ms (max ${CP.creates.clientMs?.max}), ${CP.creates.perSecond}/s; delete p50 ${CP.deletes.clientMs?.p50} ms, ${CP.deletes.perSecond}/s; a deleted repo's token then gets HTTP ${CP.tokenOfDeletedRepo?.status ?? '?'}` : 'not measured');
  add('7', 'Events', 'Not measured: event subscriptions need a consumer. See README.md, "Testing events later".');
  if (R.cleanup) add('8', 'Cleanup', R.cleanup.clean ? `clean: ${Object.keys(ledger.repos).length} repos deleted, ${R.cleanup.tokensRevokedExplicitly} tokens revoked explicitly, ${R.cleanup.tokensRemovedWithTheirRepo} removed with their repo, no probe repo left` : `INCOMPLETE: ${JSON.stringify(R.cleanup.leftovers)} ${JSON.stringify(R.cleanup.failures)}`);
  return A;
}

function describeEdge(e) {
  if (!e) return 'not measured';
  if (e.threw) return `throws ${e.threw}${e.message ? ` ("${firstLine(e.message).slice(0, 80)}")` : ''}`;
  if (e.null) return 'returns null';
  if (e.shape === 'array' && typeof e.count === 'number') return `returns ${e.count === 0 ? 'an empty array' : `${e.count} entries`}`;
  if (typeof e.entries === 'number') return `returns ${e.entries} entries (accepts it)`;
  return JSON.stringify(e).slice(0, 120);
}

function implications() {
  const out = [];
  const F = R.sections.forks ?? {};
  const forks = (F.forks ?? []).filter((f) => f.forkCall?.status === 201);
  const small = forks.filter((f) => f.source === 'small');
  const s50 = stats(small.map((f) => f.forkCall.clientMs))?.p50;
  if (s50 !== undefined && s50 !== null) out.push(s50 > 1500 ? `Forks take ~${s50} ms: claim latency is dominated by fork(). Keep a small pool of pre-forked attempt repos per trunk, or start agents on a read token for the trunk while the fork is created.` : `Forks take ~${s50} ms: one fork per attempt at claim time is fine.`);
  const dbo = small.find((f) => f.defaultBranchOnly && !f.concurrent);
  if (dbo?.refs) {
    const k = refKinds(dbo.refs.carried.concat(dbo.refs.differentOid));
    if (k.otherBranches.length) out.push(`defaultBranchOnly is not honoured (${k.otherBranches.join(', ')} copied): an attempt fork exposes \`verified\` and every other trunk branch to the agent.`);
    else out.push(`defaultBranchOnly keeps other branches out of a fork, so attempt forks of the trunk do not expose \`verified\`${k.tags.length || k.notes.length || k.other.length ? ` (but they do carry ${[...k.tags, ...k.notes, ...k.other].join(', ')})` : ''}.`);
  }
  if (forks.some((f) => f.notesCarried)) out.push('Forks copy refs/notes/*: holdout details in notes would leak to agents (SPIKES.md risk 3). Keep hidden-test counts out of notes (reference the oracle by hash) or do not fork repos that carry them.');
  else if (small.some((f) => f.refs)) out.push('Forks did not copy refs/notes/*: evidence notes stay on the trunk.');
  if (forks.some((f) => (f.ready?.codes ?? []).includes('FORK_IN_PROGRESS') || (f.dataPlane?.polls ?? 1) > 1)) out.push('A fork is not always usable when fork() returns: poll get() / ls-remote before handing the remote to an agent.');
  const pair = (F.forks ?? []).filter((f) => f.concurrent);
  if (pair.length && !pair.every((f) => f.forkCall?.status === 201)) out.push('Concurrent forks of one source fail: serialize fork() per trunk (one queue in TrunkDO) or keep a pre-forked pool.');
  const P = R.sections.push ?? {};
  if ((P.races ?? []).length && P.races.every((r) => r.exactlyOneWinner) && P.rawStalePush?.rejected) out.push(`Push CAS holds on the server (stale old-oid refused: "${P.rawStalePush.reason}"). The integrator can fast-forward \`live\` with plain pushes and treat any "!" porcelain line as "lost the race, re-derive".`);
  if (P.atomicAdvertised && P.rawAtomicPush?.allOrNothing) out.push('Atomic multi-ref pushes are enforced: land the `live` update and its evidence note in one `git push --atomic`.');
  else if (P.status) out.push('No usable atomic push: push the branch first, then the notes ref, and repair a missing note on retry.');
  if (P.leaseWithCurrentExpectation?.ok) out.push('Force pushes are accepted: evicting a commit from `live` (rebuild without the culprit) works with --force-with-lease; nothing on the server stops an agent with a write token from rewriting history, so agents must only ever hold write tokens for their own fork.');
  const T = R.sections.tokens ?? {};
  if (T.revocation?.deniedAfterMs !== undefined && T.revocation?.deniedAfterMs !== null) out.push(`Revocation takes effect ~${T.revocation.deniedAfterMs} ms after revokeToken() returns: "push 401 within ${Math.max(1, Math.ceil(T.revocation.deniedAfterMs / 1000))} s of revoke" is a claim the demo can make.`);
  else if (T.revocation) out.push('Revocation did not take effect inside the poll window: the CRL demo must not rely on token revocation alone (delete the attempt fork as well).');
  if (T.revokeByIdRightAfterMint && T.revokeByIdRightAfterMint.firstTryReturned === false) out.push('revokeToken(id) right after createToken can miss: revoke by plaintext, or retry until it returns true.');
  const RD = R.sections.read ?? {};
  if (RD.walk?.totalMs) out.push(`Resolving a path with readTree costs one call per directory (~${RD.walk.totalMs} ms for 8 levels here): read whole trees with git fetch (GitEngine) for evaluation, and use readFile for single files.`);
  const CP = R.sections.control ?? {};
  if (CP.creates?.clientMs) out.push(`Control plane: ~${round(CP.creates.perSecond, 1)} creates/s sequentially from one client. At 2,000 control-plane requests per 10 s per namespace (documented limit), 100k agents need sharding across namespaces, not just repos.`);
  return out;
}

function renderMarkdown() {
  const L = [];
  const emu = R.mode === 'emulator';
  L.push(emu ? '# EMULATOR — NOT REAL: Artifacts probe dry run' : '# Artifacts probe: real Cloudflare Artifacts');
  L.push('');
  if (emu) {
    L.push('> **These numbers come from the local emulator (`../../emulator`), not from Cloudflare.** This run only proves that the probe scripts work end to end. Run `./run-probe.sh` on a machine signed in with `cf auth login` for real numbers.');
    L.push('');
  }
  L.push(`- Run: \`${R.runId}\` (${R.startedAt} to ${R.finishedAt})`);
  L.push(`- Mode: ${R.mode}; account: ${R.environment.accountId ?? 'n/a'}; git origin: ${R.environment.gitOrigin}`);
  L.push(`- Client: node ${R.environment.node}, git ${R.environment.git}, ${R.environment.os}${R.environment.colo ? `; Cloudflare colo ${R.environment.colo}` : ''}`);
  L.push(`- Operations: ${R.ops.total} used (binding calls ${R.ops.byKind.binding}, git HTTP requests ${R.ops.byKind.git}, raw HTTP requests ${R.ops.byKind.raw}; upper-bound count); planned about ${R.plan.expected}; hard cap ${R.plan.cap}`);
  L.push(`- Cleanup: ${R.cleanup?.clean ? 'clean' : 'INCOMPLETE (see below)'}; credential audit: ${R.audit?.clean === false ? 'FOUND TOKEN TEXT (see JSON)' : 'clean'}`);
  L.push(`- Sections: ${Object.entries(R.sections).map(([k, v]) => `${k} ${v.status}`).join(', ')}`);
  L.push('');
  L.push(emu ? 'Binding times here are the emulator adapter\'s REST calls over loopback, and git times are local; they only show that each step ran.' : 'Latencies are measured from this machine. Binding times come from `cf dev`, whose remote binding adds the round trip from here to Cloudflare (compare the read section\'s baseline `get()`); a deployed Worker would be faster. git times are what an agent on this network would see.');
  L.push('');
  L.push('## Answers');
  L.push('');
  L.push('| # | Question | Measured |');
  L.push('|---|---|---|');
  for (const a of R.answers) L.push(`| ${a.id} | ${a.question} | ${String(a.answer).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
  L.push('');
  const imp = implications();
  if (imp.length) {
    L.push(emu ? '## What this would mean for holdout (if these were real numbers)' : '## What this means for holdout');
    L.push('');
    for (const i of imp) L.push(`- ${i}`);
    L.push('');
  }
  const RD = R.sections.read;
  if (RD?.latency) {
    L.push('## Read API latency (ms, binding time)');
    L.push('');
    L.push('| call | n | p50 | min | max |');
    L.push('|---|---|---|---|---|');
    for (const [k, v] of Object.entries(RD.latency)) L.push(`| ${k} | ${v.n ?? 0} | ${v.p50 ?? ''} | ${v.min ?? ''} | ${v.max ?? ''} |`);
    L.push(`| baseline get() | ${RD.baselines?.bindingGetMs?.n ?? 0} | ${RD.baselines?.bindingGetMs?.p50 ?? ''} | ${RD.baselines?.bindingGetMs?.min ?? ''} | ${RD.baselines?.bindingGetMs?.max ?? ''} |`);
    L.push(`| baseline git info/refs (client) | ${RD.baselines?.gitInfoRefsMs?.n ?? 0} | ${RD.baselines?.gitInfoRefsMs?.p50 ?? ''} | ${RD.baselines?.gitInfoRefsMs?.min ?? ''} | ${RD.baselines?.gitInfoRefsMs?.max ?? ''} |`);
    L.push('');
    const bad = Object.entries(RD.correctness ?? {}).filter(([, v]) => v === false).map(([k]) => k);
    L.push(`Correctness checks against the local copy: ${bad.length ? `FAILED ${bad.join(', ')}` : 'all passed'}.`);
    L.push('');
  }
  const F = R.sections.forks;
  if (F?.forks?.length) {
    L.push('## Forks');
    L.push('');
    L.push('| fork | source | defaultBranchOnly | fork() ms | get() polls | ls-remote polls | refs carried | notes | clone ms |');
    L.push('|---|---|---|---|---|---|---|---|---|');
    for (const f of F.forks) L.push(`| ${f.fork ?? '?'}${f.concurrent ? ' (concurrent)' : ''} | ${f.source ?? ''} | ${f.defaultBranchOnly ?? ''} | ${f.forkCall?.clientMs ?? f.error ?? ''} | ${f.ready?.polls ?? ''} | ${f.dataPlane?.polls ?? ''} | ${f.refs ? f.refs.carried.length : ''} | ${f.notesCarried ?? ''} | ${f.clone?.ms ?? ''} |`);
    L.push('');
  }
  if (R.cleanup && !R.cleanup.clean) {
    L.push('## Cleanup problems');
    L.push('');
    L.push('```');
    for (const c of R.cleanup.manualCommands ?? []) L.push(c);
    L.push('```');
    L.push('');
  }
  if (R.errors.length) {
    L.push('## Errors');
    L.push('');
    for (const e of R.errors) L.push(`- ${e.section}: ${firstLine(e.error)}`);
    L.push('');
  }
  L.push('Full detail (every poll, porcelain line and raw response) is in the JSON file next to this one.');
  return `${L.join('\n')}\n`;
}

async function auditFiles(files) {
  const hits = [];
  const pattern = /art_v\d+_[A-Za-z0-9_]{8,}/;
  for (const f of files) {
    let text;
    try {
      text = await fsp.readFile(f, 'latin1');
    } catch {
      continue;
    }
    if (pattern.test(text)) hits.push({ file: f, kind: 'token-shaped text' });
    for (const s of SECRETS) {
      if (s && text.includes(s)) {
        hits.push({ file: f, kind: 'a token held by this run' });
        break;
      }
    }
  }
  return hits;
}

async function walkFiles(dir, out = [], depth = 0) {
  if (depth > 8) return out;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'objects') continue; // git object store: compressed, cannot hold our env-only tokens
      await walkFiles(p, out, depth + 1);
    } else if (e.isFile()) out.push(p);
  }
  return out;
}

// ------------------------------------------------------------------------------------------
// main
// ------------------------------------------------------------------------------------------

async function preflight() {
  const g = await new Promise((resolve) => {
    const c = spawn('git', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let s = '';
    c.stdout.on('data', (d) => (s += d));
    c.on('close', () => resolve(s.trim()));
    c.on('error', () => resolve(''));
  });
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(g);
  if (!m) fail('git is required');
  GIT_VERSION = m[0];
  if (Number(m[1]) < 2 || (Number(m[1]) === 2 && Number(m[2]) < 31)) fail(`git ${GIT_VERSION} is too old; 2.31+ is needed for GIT_CONFIG_COUNT`);
  let h;
  try {
    const res = await fetch(`${WORKER}/health`, { signal: AbortSignal.timeout(10_000) });
    h = await res.json();
  } catch (e) {
    fail(`probe Worker not reachable at ${WORKER} (${e.cause?.message ?? e.message}). Start it with ./run-probe.sh.`);
  }
  if (h?.worker !== 'holdout-artifacts-probe') fail(`${WORKER} is not the probe Worker`);
  if (opts.mode && h.mode !== opts.mode) fail(`the Worker runs in ${h.mode} mode but --mode ${opts.mode} was given`);
  return h;
}

async function main() {
  opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
    const head = lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, ''));
    process.stdout.write(`${head.join('\n')}\n`);
    return 0;
  }
  WORKER = opts.worker;
  budget = new Budget(opts.maxOps, opts.cleanupReserve);
  const plan = estimate(opts);
  if (opts.planOnly || (!opts.yes && !opts.cleanupOnly && !opts.cleanupStale)) {
    printPlan(plan, opts);
    if (!opts.planOnly) process.stdout.write('\nNothing was done. Re-run with --yes (run-probe.sh asks first) to perform these operations.\n');
    return 0;
  }
  const health = await preflight();
  const mode = health.mode;
  if (mode === 'remote') {
    if (!/^[0-9a-f]{32}$/.test(String(opts.account))) fail('--account <32-hex account id> is required in remote mode (run-probe.sh reads it from cf)');
    ORIGIN = `https://${opts.account}.artifacts.cloudflare.net`;
  } else if (mode === 'emulator') {
    if (!opts.gitOrigin) fail('--git-origin is required in emulator mode');
    ORIGIN = new URL(opts.gitOrigin).origin;
  } else fail(`probe Worker is ${mode}`);

  if (opts.cleanupOnly) return cleanupFromLedger();
  RUN = opts.runId ?? `probe-${utcStamp()}-${randomBytes(2).toString('hex')}`;
  if (opts.cleanupStale) return cleanupStale();

  await fsp.mkdir(opts.out, { recursive: true });
  await fsp.mkdir(opts.logDir, { recursive: true, mode: 0o700 });
  const ownWork = !opts.workDir;
  WORK = opts.workDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'holdout-probe-')));
  await fsp.mkdir(WORK, { recursive: true, mode: 0o700 });
  GIT_BASE_ENV = makeGitEnv(path.join(WORK, '.git-env'));
  LEDGER_PATH = opts.ledger ?? path.join(opts.logDir, `ledger-${RUN}.json`);
  Object.assign(ledger, { runId: RUN, mode, repos: {} });
  saveLedger(); // exists before the first create, so run-probe.sh can always clean up by run id

  R.mode = mode;
  R.label = mode === 'emulator' ? 'EMULATOR — NOT REAL: dry run of the probe scripts against the local emulator; these numbers say nothing about Cloudflare Artifacts' : 'REAL Cloudflare Artifacts (through cf dev with a remote ARTIFACTS binding)';
  R.runId = RUN;
  R.plan = plan;
  R.environment = { node: process.versions.node, git: GIT_VERSION, os: `${os.type()} ${os.release()} ${os.arch()}`, accountId: mode === 'remote' ? opts.account : null, namespace: 'default', worker: WORKER, gitOrigin: ORIGIN, options: { bigMb: opts.bigMb, raceRounds: opts.raceRounds, samples: opts.samples, forkSamples: opts.forkSamples, maxOps: opts.maxOps, skip: [...opts.skip] } };

  const onSignal = (sig) => {
    log(`received ${sig}: stopping measurements, cleaning up (signal again to skip waiting)`);
    if (ABORT.signal.aborted) process.exit(130);
    abortAll(`interrupted by ${sig}`);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const deadline = setTimeout(() => abortAll(`deadline of ${opts.deadlineMin} min reached`), opts.deadlineMin * 60_000);

  log(`run ${RUN} (${mode}); Worker ${WORKER}; git origin ${ORIGIN}`);
  let aborted = false;
  try {
    await section('setup', 'setup', setupSection);
    if (R.sections.setup.status === 'ok') {
      await section('notes', 'notes', notesSection);
      await section('forks', 'forks', forksSection);
      await section('push', 'push', pushSection);
      await section('tokens', 'tokens', tokensSection);
      await section('read', 'read', readSection);
      await section('control', 'control', controlSection);
    }
  } catch (e) {
    aborted = e instanceof AbortedError;
    if (!aborted) R.errors.push({ section: 'main', error: clip(e.stack || e.message, 1500) });
  } finally {
    aborted ||= ABORT.signal.aborted;
    clearTimeout(deadline);
    try {
      R.cleanup = await cleanup();
    } catch (e) {
      R.cleanup = { clean: false, failures: [{ what: 'cleanup crashed', error: clip(e.message, 300) }] };
    }
  }

  R.finishedAt = new Date().toISOString();
  R.ops = { total: budget.used, byKind: budget.byKind, bySection: budget.bySection };
  R.environment.clockSkewMsEstimate = stats(CLOCK)?.p50 ?? null;
  R.answers = buildAnswers();
  const stamp = R.startedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const base = path.join(opts.out, `probe-${stamp}${mode === 'emulator' ? '-EMULATOR' : ''}`);
  const write = async () => {
    await fsp.writeFile(`${base}.json`, `${JSON.stringify(R, null, 2)}\n`);
    await fsp.writeFile(`${base}.md`, renderMarkdown());
  };
  await write();
  const files = [`${base}.json`, `${base}.md`, ...(await walkFiles(opts.logDir)), ...(await walkFiles(WORK))];
  const hits = await auditFiles(files);
  R.audit = { clean: hits.length === 0, filesChecked: files.length, hits: hits.map((x) => ({ file: path.relative(HERE, x.file), kind: x.kind })) };
  await write();
  if (hits.length) log(`CREDENTIAL AUDIT FOUND ${hits.length} HIT(S): ${hits.map((x) => x.file).join(', ')}`);
  if (ownWork) await fsp.rm(WORK, { recursive: true, force: true }).catch(() => {});
  log(`results: ${path.relative(process.cwd(), `${base}.md`)} and .json`);
  for (const a of R.answers) log(`${a.id.padEnd(3)} ${a.question}: ${a.answer}`);
  SECRETS.clear();
  if (aborted) return 130;
  if (!R.cleanup?.clean || hits.length) return 3;
  if (R.sections.setup?.status && R.sections.setup.status !== 'ok') {
    process.stderr.write(`\nBLOCKED: the probe could not set up its repos, so nothing was measured: ${R.sections.setup.error ?? R.sections.setup.status}\n`);
    return 4;
  }
  return Object.values(R.sections).some((s) => s.status === 'failed') ? 2 : 0;
}

main().then(
  (code) => process.exit(code ?? 0),
  (e) => {
    process.stderr.write(`probe.mjs: ${redact(e.stack || e.message)}\n`);
    process.exit(1);
  },
);
