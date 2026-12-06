#!/usr/bin/env node
// Cloudflare Artifacts local emulator.
//
// What it serves:
//   /git/<ns>/<repo>.git/...                         git smart HTTP (git http-backend), token auth
//   /client/v4/accounts/:acct/artifacts/namespaces/:ns/...   control-plane REST (Cloudflare v4 envelope)
//   /__emulator/...                                  test hooks (events, clock, webhooks, health)
// Events (cf.artifacts.repo.*) are POSTed as JSON to every --webhook URL.
//
// Zero dependencies. Node >= 22. Requires `git` (with http-backend) on PATH.
//
//   node server.mjs --port 8790 --data ./.data --account <32 hex> \
//     --api-token local-dev-token --webhook http://127.0.0.1:8788/events

import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const VERSION = '0.1.0';
export const ZERO_OID = '0'.repeat(40);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const TOKEN_SECRET_RE = /^art_v1_[0-9a-f]{40}$/;
const TOKEN_ID_RE = /^[0-9a-z]{16}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const ABBREV_HEX_RE = /^[0-9a-f]{4,40}$/;
const TOKEN_ID_SALT = 'artifacts-emulator/token-id/v1:';

export const MIN_TTL = 60;
export const MAX_TTL = 31536000;
export const DEFAULT_TTL = 86400;
const MAX_EVENT_COMMITS = 20;
const MAX_EVENT_MESSAGE_BYTES = 4096;
const MAX_DESCRIPTION = 1000;
const LIST_DEFAULT_LIMIT = 50;
const LIST_MAX_LIMIT = 1000;
const LOG_DEFAULT_LIMIT = 50;
const LOG_MAX_LIMIT = 1000;
const EVENT_LOG_MAX = 2000;

// ---------------------------------------------------------------------------
// Errors (Cloudflare v4 style: numeric code + message). The numeric codes are
// emulator-defined; client.mjs maps them back to ArtifactsError codes.
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  constructor(status, code, kind, message) {
    super(message);
    this.status = status;
    this.code = code;
    this.kind = kind;
  }
}

export const ERROR_CODES = {
  UNAUTHORIZED: 10000,
  ACCOUNT_FORBIDDEN: 9109,
  INVALID_INPUT: 10001,
  INVALID_REPO_NAME: 10002,
  INVALID_TTL: 10003,
  NOT_FOUND: 10004,
  ALREADY_EXISTS: 10005,
  FORBIDDEN: 10006,
  IMPORT_FAILED: 10007,
  METHOD_NOT_ALLOWED: 10405,
  INTERNAL_ERROR: 10500,
  NO_ROUTE: 7000,
};

const E = {
  unauthorized: () => new ApiError(401, ERROR_CODES.UNAUTHORIZED, 'UNAUTHORIZED', 'Authentication error'),
  accountForbidden: () =>
    new ApiError(403, ERROR_CODES.ACCOUNT_FORBIDDEN, 'FORBIDDEN', 'Unauthorized to access requested resource'),
  invalidInput: (m) => new ApiError(400, ERROR_CODES.INVALID_INPUT, 'INVALID_INPUT', m),
  invalidRepoName: (m) => new ApiError(400, ERROR_CODES.INVALID_REPO_NAME, 'INVALID_REPO_NAME', m),
  invalidTtl: (m) => new ApiError(400, ERROR_CODES.INVALID_TTL, 'INVALID_TTL', m),
  notFound: (m) => new ApiError(404, ERROR_CODES.NOT_FOUND, 'NOT_FOUND', m),
  alreadyExists: (m) => new ApiError(409, ERROR_CODES.ALREADY_EXISTS, 'ALREADY_EXISTS', m),
  forbidden: (m) => new ApiError(403, ERROR_CODES.FORBIDDEN, 'FORBIDDEN', m),
  importFailed: (m) => new ApiError(400, ERROR_CODES.IMPORT_FAILED, 'IMPORT_FAILED', m),
  methodNotAllowed: () => new ApiError(405, ERROR_CODES.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED', 'Method not allowed'),
  internal: (m) => new ApiError(500, ERROR_CODES.INTERNAL_ERROR, 'INTERNAL_ERROR', m || 'Internal error'),
  noRoute: () => new ApiError(404, ERROR_CODES.NO_ROUTE, 'NO_ROUTE', 'No route for that URI'),
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const iso = (ms) => new Date(ms).toISOString();
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Token ids are derived from the secret so that a client holding only the
// plaintext can compute the id locally (client.mjs revokeToken(plaintext)).
// Real Artifacts ids are opaque: never rely on this derivation outside the emulator.
export function deriveTokenId(secret) {
  const d = crypto.createHash('sha256').update(TOKEN_ID_SALT + secret).digest();
  let n = 0n;
  for (let i = 0; i < 16; i++) n = (n << 8n) | BigInt(d[i]);
  return (n % 36n ** 16n).toString(36).padStart(16, '0');
}

let redactExtra = [];
export function redact(input) {
  let s = String(input)
    .replace(/art_v1_[0-9A-Fa-f]{6,}(\?expires=\d+)?/g, 'art_v1_[REDACTED]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/(authorization:\s*)(\S+\s+)?\S+/gi, '$1[REDACTED]');
  for (const secret of redactExtra) s = s.split(secret).join('[REDACTED]');
  return s;
}

function stripUserinfo(u) {
  try {
    const url = new URL(u);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return redact(u);
  }
}

export function isValidName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

export function isValidBranchName(b) {
  if (typeof b !== 'string' || b.length === 0 || b.length > 255) return false;
  if (b === '@' || b === 'HEAD' || b.startsWith('-') || b.startsWith('/') || b.endsWith('/')) return false;
  if (b.endsWith('.') || b.endsWith('.lock')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(b)) return false;
  if (b.includes('..') || b.includes('@{') || b.includes('//')) return false;
  if (b.split('/').some((c) => c === '' || c.startsWith('.') || c.endsWith('.lock'))) return false;
  return true;
}

function isValidRevInput(rev) {
  if (rev === 'HEAD') return true;
  if (ABBREV_HEX_RE.test(rev)) return true;
  return isValidBranchName(rev);
}

function normalizeRepoPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 4096) throw E.invalidInput('path is required');
  if (/[\x00\n\r]/.test(p)) throw E.invalidInput('path contains invalid characters');
  const parts = p.split('/').filter((s) => s !== '');
  if (parts.length === 0) throw E.invalidInput('path must name a file');
  if (parts.some((s) => s === '.' || s === '..')) throw E.invalidInput('path must not contain . or .. segments');
  return parts.join('/');
}

function parseIntParam(v, { name, min, max, def }) {
  if (v === null || v === undefined || v === '') return def;
  if (!/^\d+$/.test(String(v))) throw E.invalidInput(`${name} must be a non-negative integer`);
  const n = Number(v);
  if (n < min || n > max) throw E.invalidInput(`${name} must be between ${min} and ${max}`);
  return n;
}

// ---------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------

class ProcessTracker {
  constructor() {
    this.children = new Set();
  }
  add(child) {
    this.children.add(child);
    child.once('close', () => this.children.delete(child));
    child.once('error', () => this.children.delete(child));
    return child;
  }
  killAll(signal = 'SIGTERM') {
    for (const c of this.children) {
      try {
        c.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }
  get size() {
    return this.children.size;
  }
}

class KeyedMutex {
  constructor() {
    this.tails = new Map();
  }
  async run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => (release = r));
    const tail = prev.then(() => gate);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Persistent state (JSON file, atomically rewritten on every mutation)
// ---------------------------------------------------------------------------

class Store {
  constructor(file) {
    this.file = file;
    this.accountId = null;
    this.namespaces = new Map(); // ns -> { name, created_at, repos: Map<name, repo> }
    this.tokens = new Map(); // id -> token record
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
    const s = JSON.parse(raw);
    this.accountId = s.accountId || null;
    for (const ns of s.namespaces || []) {
      const repos = new Map();
      for (const r of ns.repos || []) repos.set(r.name, r);
      this.namespaces.set(ns.name, { name: ns.name, created_at: ns.created_at, repos });
    }
    for (const t of s.tokens || []) this.tokens.set(t.id, t);
    return true;
  }

  /**
   * Coalesced save: mutations mark the state dirty and one write happens within `delayMs`
   * (the state file is rewritten whole, so writing it on every mutation is O(state) per call).
   * close()/shutdown flush it.
   */
  scheduleSave(delayMs = 100) {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) this.save();
    }, delayMs);
    this.saveTimer.unref?.();
  }

  save() {
    this.dirty = false;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const state = {
      version: 1,
      accountId: this.accountId,
      namespaces: [...this.namespaces.values()].map((ns) => ({
        name: ns.name,
        created_at: ns.created_at,
        repos: [...ns.repos.values()],
      })),
      tokens: [...this.tokens.values()],
    };
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  getRepo(ns, name) {
    return this.namespaces.get(ns)?.repos.get(name) ?? null;
  }

  listRepos(ns) {
    const n = this.namespaces.get(ns);
    if (!n) return [];
    return [...n.repos.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  putRepo(ns, repo, nowIso) {
    let n = this.namespaces.get(ns);
    if (!n) {
      n = { name: ns, created_at: nowIso, repos: new Map() };
      this.namespaces.set(ns, n);
    }
    n.repos.set(repo.name, repo);
  }

  removeRepo(ns, name) {
    const n = this.namespaces.get(ns);
    const repo = n?.repos.get(name);
    if (!repo) return null;
    n.repos.delete(name);
    for (const [id, t] of this.tokens) if (t.repo_id === repo.id) this.tokens.delete(id);
    return repo;
  }

  repoCount() {
    let c = 0;
    for (const n of this.namespaces.values()) c += n.repos.size;
    return c;
  }
}

// ---------------------------------------------------------------------------
// Event bus: async, at-least-once webhook delivery with retries + backoff
// ---------------------------------------------------------------------------

class EventBus {
  constructor({ webhooks, retries, backoffMs, timeoutMs, accountId, clock, log, logFile, concurrency = 1, types = null }) {
    this.webhooks = [...webhooks];
    // deliveries in flight per receiver (events of one repo are still delivered one at a time, in order)
    this.concurrency = Math.max(1, concurrency);
    // only these event types are delivered (null = all), like an event subscription's type filter
    this.types = types && types.length ? new Set(types.map((t) => (t.startsWith('cf.') ? t : `cf.artifacts.repo.${t}`))) : null;
    this.retries = retries;
    this.backoffMs = backoffMs;
    this.timeoutMs = timeoutMs;
    this.accountId = accountId;
    this.clock = clock;
    this.log = log;
    this.logFile = logFile;
    this.records = [];
    this.seq = 0;
    this.queues = new Map();
    this.closed = false;
    this.sleepers = new Set();
    this.inflight = new Set();
    // keep-alive: one connection per receiver instead of one per delivery (closed on shutdown)
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });
  }

  setWebhooks(urls) {
    this.webhooks = [...urls];
  }

  emit(type, namespace, repoName, payload, { startAfter } = {}) {
    const eventTimestamp = iso(this.clock.now());
    const event = {
      type,
      source: { type: 'artifacts.repo', namespace, repoName },
      payload,
      metadata: {
        accountId: this.accountId,
        eventSubscriptionId: 'local',
        eventSchemaVersion: 1,
        eventTimestamp,
      },
    };
    const rec = {
      seq: ++this.seq,
      id: crypto.randomUUID(),
      type,
      namespace,
      repo: repoName,
      createdAt: eventTimestamp,
      event,
      deliveries: this.webhooks.map((url) => ({
        url,
        status: 'pending',
        attempts: 0,
        lastStatus: null,
        lastError: null,
        deliveredAt: null,
      })),
    };
    this.records.push(rec);
    if (this.records.length > EVENT_LOG_MAX) this.records.shift();
    if (this.types && !this.types.has(type)) {
      for (const d of rec.deliveries) d.status = 'filtered';
      return rec;
    }
    const start = () => {
      for (const d of rec.deliveries) this.enqueue(rec, d);
    };
    if (startAfter) startAfter.then(start, start);
    else setImmediate(start);
    return rec;
  }

  redeliver(seq) {
    const rec = this.records.find((r) => r.seq === seq);
    if (!rec) return null;
    const known = new Set(rec.deliveries.map((d) => d.url));
    for (const url of this.webhooks) {
      if (!known.has(url)) rec.deliveries.push({ url, status: 'pending', attempts: 0, lastStatus: null, lastError: null, deliveredAt: null });
    }
    for (const d of rec.deliveries) {
      d.status = 'pending';
      d.attempts = 0;
      this.enqueue(rec, d);
    }
    return rec;
  }

  enqueue(rec, d) {
    if (this.closed) return;
    let q = this.queues.get(d.url);
    if (!q) {
      q = { items: [], active: 0, busy: new Set() };
      this.queues.set(d.url, q);
    }
    q.items.push({ rec, d });
    this.pump(q);
  }

  pump(q) {
    while (!this.closed && q.active < this.concurrency) {
      const i = q.items.findIndex((it) => !q.busy.has(`${it.rec.namespace}/${it.rec.repo}`));
      if (i < 0) return;
      const { rec, d } = q.items.splice(i, 1)[0];
      const key = `${rec.namespace}/${rec.repo}`;
      q.active++;
      q.busy.add(key);
      this.deliver(rec, d).finally(() => {
        q.active--;
        q.busy.delete(key);
        this.pump(q);
      });
    }
  }

  async deliver(rec, d) {
    const body = JSON.stringify(rec.event);
    const maxAttempts = 1 + this.retries;
    for (let attempt = 1; attempt <= maxAttempts && !this.closed; attempt++) {
      d.attempts = attempt;
      const t0 = Date.now();
      try {
        const status = await this.post(d.url, body, rec, attempt);
        d.lastStatus = status;
        if (status >= 200 && status < 300) {
          d.status = 'delivered';
          d.lastError = null;
          d.deliveredAt = iso(Date.now());
          this.log(`event #${rec.seq} ${rec.type} ${rec.namespace}/${rec.repo} -> ${d.url} delivered (attempt ${attempt}, ${Date.now() - t0}ms)`);
          this.appendLog(rec, d);
          return;
        }
        d.lastError = `HTTP ${status}`;
      } catch (e) {
        d.lastError = e.message;
      }
      this.log(`event #${rec.seq} ${rec.type} -> ${d.url} attempt ${attempt}/${maxAttempts} failed: ${d.lastError}`);
      if (attempt < maxAttempts) await this.sleep(this.backoffMs * 2 ** (attempt - 1));
    }
    if (d.status !== 'delivered') {
      d.status = this.closed ? 'dropped' : 'failed';
      this.log(`event #${rec.seq} ${rec.type} -> ${d.url} ${d.status} after ${d.attempts} attempt(s)`);
      this.appendLog(rec, d);
    }
  }

  appendLog(rec, d) {
    if (!this.logFile) return;
    const line = JSON.stringify({
      at: iso(Date.now()),
      seq: rec.seq,
      type: rec.type,
      namespace: rec.namespace,
      repo: rec.repo,
      url: d.url,
      status: d.status,
      attempts: d.attempts,
      lastStatus: d.lastStatus,
      lastError: d.lastError,
    });
    fs.appendFile(this.logFile, line + '\n', () => {});
  }

  post(urlStr, body, rec, attempt) {
    return new Promise((resolve, reject) => {
      let url;
      try {
        url = new URL(urlStr);
      } catch {
        reject(new Error('invalid webhook URL'));
        return;
      }
      const isHttps = url.protocol === 'https:';
      const mod = isHttps ? https : http;
      const req = mod.request(
        url,
        {
          method: 'POST',
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: this.timeoutMs,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'user-agent': `artifacts-emulator/${VERSION}`,
            'x-emulator-event-id': rec.id,
            'x-emulator-event-seq': String(rec.seq),
            'x-emulator-event-type': rec.type,
            'x-emulator-delivery-attempt': String(attempt),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => {
            this.inflight.delete(req);
            resolve(res.statusCode);
          });
          res.on('error', (e) => {
            this.inflight.delete(req);
            reject(e);
          });
        },
      );
      this.inflight.add(req);
      req.on('timeout', () => req.destroy(new Error(`timeout after ${this.timeoutMs}ms`)));
      req.on('error', (e) => {
        this.inflight.delete(req);
        reject(e);
      });
      req.end(body);
    });
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const s = { resolve, timer: null };
      s.timer = setTimeout(() => {
        this.sleepers.delete(s);
        resolve();
      }, ms);
      this.sleepers.add(s);
    });
  }

  pendingCount() {
    let n = 0;
    for (const r of this.records) for (const d of r.deliveries) if (d.status === 'pending') n++;
    return n;
  }

  close() {
    this.closed = true;
    for (const s of this.sleepers) {
      clearTimeout(s.timer);
      s.resolve();
    }
    this.sleepers.clear();
    for (const req of this.inflight) req.destroy(new Error('emulator shutting down'));
    this.inflight.clear();
    for (const r of this.records) for (const d of r.deliveries) if (d.status === 'pending') d.status = 'dropped';
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

// ---------------------------------------------------------------------------
// Git object parsing
// ---------------------------------------------------------------------------

function parseIdent(value) {
  const lt = value.lastIndexOf('<');
  const gt = value.lastIndexOf('>');
  if (lt === -1 || gt === -1 || gt < lt) return { name: value.trim(), email: '', time: 0, tz: '+0000' };
  const name = value.slice(0, lt).trim();
  const email = value.slice(lt + 1, gt);
  const [time = '0', tz = '+0000'] = value.slice(gt + 1).trim().split(/\s+/);
  return { name, email, time: Number(time) || 0, tz };
}

export function parseCommitObject(buf) {
  const text = buf.toString('utf8');
  const sep = text.indexOf('\n\n');
  const head = sep === -1 ? text : text.slice(0, sep);
  const message = sep === -1 ? '' : text.slice(sep + 2);
  const headers = [];
  for (const line of head.split('\n')) {
    if (line.startsWith(' ') && headers.length) headers[headers.length - 1][1] += '\n' + line.slice(1);
    else {
      const sp = line.indexOf(' ');
      headers.push(sp === -1 ? [line, ''] : [line.slice(0, sp), line.slice(sp + 1)]);
    }
  }
  const c = { tree: null, parents: [], author: null, committer: null, message };
  for (const [k, v] of headers) {
    if (k === 'tree') c.tree = v;
    else if (k === 'parent') c.parents.push(v);
    else if (k === 'author') c.author = parseIdent(v);
    else if (k === 'committer') c.committer = parseIdent(v);
  }
  c.author ||= { name: '', email: '', time: 0, tz: '+0000' };
  c.committer ||= c.author;
  return c;
}

function commitJson(oid, c) {
  return {
    hash: oid,
    treeHash: c.tree,
    message: c.message,
    author: { name: c.author.name, email: c.author.email },
    committer: { name: c.committer.name, email: c.committer.email },
    parents: c.parents,
    authoredAt: iso(c.author.time * 1000),
    committedAt: iso(c.committer.time * 1000),
  };
}

function modeType(mode) {
  switch (mode) {
    case '040000':
      return 'tree';
    case '100755':
      return 'exec';
    case '120000':
      return 'symlink';
    case '160000':
      return 'gitlink';
    default:
      return 'blob';
  }
}

export function parseTreeObject(buf) {
  const entries = [];
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    const nul = buf.indexOf(0x00, sp + 1);
    if (sp === -1 || nul === -1 || nul + 21 > buf.length) break;
    const mode = buf.toString('latin1', i, sp).padStart(6, '0');
    const name = buf.toString('utf8', sp + 1, nul);
    const hash = buf.toString('hex', nul + 1, nul + 21);
    entries.push({ name, mode, hash, type: modeType(mode) });
    i = nul + 21;
  }
  return entries;
}

function truncateUtf8(s, maxBytes) {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= maxBytes) return { text: s, truncated: false };
  let end = maxBytes;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--; // do not split a code point
  return { text: b.subarray(0, end).toString('utf8'), truncated: true };
}

// ---------------------------------------------------------------------------
// The emulator
// ---------------------------------------------------------------------------

export class ArtifactsEmulator {
  constructor(opts = {}) {
    this.port = Number(opts.port ?? 8790);
    this.host = opts.host ?? '127.0.0.1';
    this.dataDir = path.resolve(opts.data ?? './.data');
    this.accountId = opts.account ?? '0123456789abcdef0123456789abcdef';
    this.apiToken = opts.apiToken ?? 'local-dev-token';
    this.publicUrl = opts.publicUrl ? String(opts.publicUrl).replace(/\/+$/, '') : null;
    this.quiet = !!opts.quiet;
    this.fsck = opts.fsck !== false;
    // Real Artifacts does not advertise `atomic` on receive-pack (measured 2026-10-03); --atomic restores it.
    this.atomic = opts.atomic === true;
    this.forkDefaultBranchOnly = opts.forkDefaultBranchOnly === true;
    this.logFn = opts.log ?? ((line) => process.stdout.write(line + '\n'));
    this.clockOffsetMs = 0;
    this.clock = { now: () => Date.now() + this.clockOffsetMs };
    this.faults = { receivePackDelayMs: 0 };
    this.forkMode = opts.forkMode === 'copy' ? 'copy' : 'shared';
    this.objectCounts = new Map();
    this.directGit = opts.httpBackend !== true;
    this.procs = new ProcessTracker();
    this.locks = new KeyedMutex();
    this.metaDir = path.join(this.dataDir, '.emulator');
    this.tmpDir = path.join(this.metaDir, 'tmp');
    this.trashDir = path.join(this.metaDir, 'trash');
    this.homeDir = path.join(this.metaDir, 'home');
    this.gitConfigPath = path.join(this.metaDir, 'gitconfig');
    this.store = new Store(path.join(this.metaDir, 'state.json'));
    this.server = null;
    this.sockets = new Set();
    this.inflight = 0;
    this.closing = null;
    if (this.apiToken && this.apiToken.length >= 8) redactExtra = [this.apiToken];
    this.bus = new EventBus({
      webhooks: opts.webhooks ?? [],
      retries: Number(opts.webhookRetries ?? 3),
      backoffMs: Number(opts.webhookBackoffMs ?? 500),
      timeoutMs: Number(opts.webhookTimeoutMs ?? 5000),
      accountId: this.accountId,
      clock: this.clock,
      log: (l) => this.log(l),
      logFile: path.join(this.metaDir, 'deliveries.jsonl'),
      concurrency: Number(opts.webhookConcurrency ?? 1),
      types: opts.webhookEvents ?? null,
    });
  }

  log(line, { always = false } = {}) {
    if (this.quiet && !always) return;
    this.logFn(redact(`${iso(Date.now())} ${line}`));
  }

  // ----- setup -------------------------------------------------------------

  async init() {
    for (const d of [this.dataDir, this.metaDir, this.tmpDir, this.trashDir, this.homeDir]) {
      await fsp.mkdir(d, { recursive: true });
    }
    await fsp.writeFile(this.gitConfigPath, this.gitConfigText());
    this.gitEnv = this.buildGitEnv();
    this.store.load();
    if (this.store.accountId && this.store.accountId !== this.accountId) {
      this.log(`warning: data dir was created for account ${this.store.accountId}; now serving ${this.accountId}`);
    }
    this.store.accountId = this.accountId;
    // Drop metadata for repos whose directory vanished.
    for (const ns of this.store.namespaces.values()) {
      for (const repo of [...ns.repos.values()]) {
        if (!fs.existsSync(this.repoDir(ns.name, repo.name))) {
          this.log(`warning: repo ${ns.name}/${repo.name} has no git directory; dropping its metadata`);
          this.store.removeRepo(ns.name, repo.name);
        }
      }
    }
    this.store.save();
    // Clean leftovers from a previous run.
    await fsp.rm(this.trashDir, { recursive: true, force: true });
    await fsp.rm(this.tmpDir, { recursive: true, force: true });
    await fsp.mkdir(this.trashDir, { recursive: true });
    await fsp.mkdir(this.tmpDir, { recursive: true });
    const v = await this.git(['--version']);
    this.gitVersion = v.stdout.toString().trim();
    const execPath = (await this.git(['--exec-path'])).stdout.toString().trim();
    if (!fs.existsSync(path.join(execPath, 'git-http-backend'))) {
      throw new Error(`git-http-backend not found in ${execPath}; install a git build that includes it`);
    }
  }

  gitConfigText() {
    return [
      '# Generated by the Artifacts emulator. Server-side git configuration.',
      '[user]',
      '\tname = artifacts-emulator',
      '\temail = emulator@artifacts.invalid',
      '[commit]',
      '\tgpgsign = false',
      '[tag]',
      '\tgpgsign = false',
      '[init]',
      '\tdefaultBranch = main',
      '[core]',
      '\tlogAllRefUpdates = true',
      '[http]',
      '\treceivepack = true',
      '\tuploadpack = true',
      '[receive]',
      '\tautogc = false',
      `\tadvertiseAtomic = ${this.atomic ? 'true' : 'false'}`,
      `\tfsckObjects = ${this.fsck ? 'true' : 'false'}`,
      '[gc]',
      '\tauto = 0',
      '\tautoDetach = false',
      '[maintenance]',
      '\tauto = false',
      '\tautoDetach = false',
      '[uploadpack]',
      '\tallowFilter = true',
      '[safe]',
      '\tdirectory = *',
      '[protocol "ext"]',
      '\tallow = never',
      '[credential]',
      '\thelper =',
      '',
    ].join('\n');
  }

  buildGitEnv() {
    const env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: this.homeDir,
      XDG_CONFIG_HOME: path.join(this.homeDir, '.config'),
      GIT_CONFIG_GLOBAL: this.gitConfigPath,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'true',
      LC_ALL: 'C',
      LANG: 'C',
    };
    // Pass through proxy/CA settings so http(s) imports behave like the host's git.
    for (const k of [
      'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
      'GIT_SSL_CAINFO', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'TMPDIR',
    ]) {
      if (process.env[k]) env[k] = process.env[k];
    }
    return env;
  }

  get baseUrl() {
    return this.publicUrl || `http://${this.host === '0.0.0.0' ? '127.0.0.1' : this.host}:${this.port}`;
  }

  remoteUrl(ns, name) {
    return `${this.baseUrl}/git/${ns}/${name}.git`;
  }

  repoDir(ns, name) {
    return path.join(this.dataDir, ns, `${name}.git`);
  }

  // ----- git process helpers ---------------------------------------------

  runGit(args, { input, timeoutMs = 120_000, env, maxBytes = 512 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn('git', args, { env: env || this.gitEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        reject(e);
        return;
      }
      this.procs.add(child);
      const out = [];
      let outLen = 0;
      let err = '';
      let timedOut = false;
      let overflow = false;
      const timer = timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, timeoutMs)
        : null;
      child.stdout.on('data', (c) => {
        outLen += c.length;
        if (outLen > maxBytes) {
          overflow = true;
          child.kill('SIGKILL');
        } else out.push(c);
      });
      child.stderr.on('data', (c) => {
        if (err.length < 64 * 1024) err += c.toString('utf8');
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout: Buffer.concat(out), stderr: err, timedOut, overflow });
      });
      child.stdin.on('error', () => {});
      if (input !== undefined && input !== null) child.stdin.end(input);
      else child.stdin.end();
    });
  }

  async git(args, opts) {
    const r = await this.runGit(args, opts);
    if (r.code !== 0) {
      const err = new Error(`git ${args.filter((a) => !String(a).includes('://')).slice(0, 4).join(' ')} failed: ${redact(r.stderr.trim()) || `exit ${r.code}`}${r.timedOut ? ' (timeout)' : ''}`);
      err.stderr = r.stderr;
      err.exitCode = r.code;
      throw err;
    }
    return r;
  }

  /**
   * Refs of a bare repo read from the filesystem (packed-refs + loose refs), without spawning git.
   * Returns null if the layout is not one we read (e.g. reftable), so callers fall back to git.
   */
  readRefsFs(dir) {
    try {
      if (fs.existsSync(path.join(dir, 'reftable'))) return null;
      const refs = new Map();
      let packed = '';
      try {
        packed = fs.readFileSync(path.join(dir, 'packed-refs'), 'utf8');
      } catch (e) {
        if (e.code !== 'ENOENT') return null;
      }
      for (const line of packed.split('\n')) {
        if (!line || line[0] === '#' || line[0] === '^') continue;
        const sp = line.indexOf(' ');
        const oid = line.slice(0, sp);
        if (HEX40_RE.test(oid)) refs.set(line.slice(sp + 1), oid);
      }
      let ok = true;
      const walk = (rel) => {
        for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
          const r = `${rel}/${e.name}`;
          if (e.isDirectory()) walk(r);
          else if (e.isFile() && !e.name.endsWith('.lock')) {
            const v = fs.readFileSync(path.join(dir, r), 'utf8').trim();
            if (HEX40_RE.test(v)) refs.set(r, v);
            else if (!v.startsWith('ref: ')) ok = false; // something we do not parse: let git answer
          }
        }
      };
      if (fs.existsSync(path.join(dir, 'refs'))) walk('refs');
      return ok ? refs : null;
    } catch {
      return null;
    }
  }

  async snapshotRefs(dir) {
    const fast = this.readRefsFs(dir);
    if (fast) return fast;
    const r = await this.git(['--git-dir', dir, 'for-each-ref', '--format=%(objectname) %(refname)']);
    const refs = new Map();
    for (const line of r.stdout.toString('utf8').split('\n')) {
      if (!line) continue;
      const sp = line.indexOf(' ');
      refs.set(line.slice(sp + 1), line.slice(0, sp));
    }
    return refs;
  }

  async catFile(dir, specs, { contents = true } = {}) {
    if (specs.length === 0) return [];
    const r = await this.git(['--git-dir', dir, 'cat-file', contents ? '--batch' : '--batch-check'], {
      input: specs.join('\n') + '\n',
    });
    const out = r.stdout;
    const results = [];
    let i = 0;
    for (let k = 0; k < specs.length; k++) {
      const nl = out.indexOf(0x0a, i);
      if (nl === -1) {
        results.push(null);
        continue;
      }
      const header = out.toString('utf8', i, nl);
      i = nl + 1;
      const m = /^([0-9a-f]{40}) (\S+) (\d+)$/.exec(header);
      if (!m) {
        results.push(header.endsWith(' ambiguous') ? { ambiguous: true } : null);
        continue;
      }
      const size = Number(m[3]);
      let data = null;
      if (contents) {
        data = out.subarray(i, i + size);
        i += size + 1;
      }
      results.push({ oid: m[1], type: m[2], size, data });
    }
    return results;
  }

  async resolveCommit(dir, ref) {
    const candidates = [];
    if (!ref || ref === 'HEAD') candidates.push('HEAD');
    else {
      if (!isValidRevInput(ref)) throw E.invalidInput(`invalid ref: ${ref}`);
      if (HEX40_RE.test(ref.toLowerCase())) candidates.push(ref.toLowerCase());
      else if (ref.startsWith('refs/')) candidates.push(ref);
      else {
        candidates.push(`refs/heads/${ref}`, `refs/tags/${ref}`);
        if (ABBREV_HEX_RE.test(ref)) candidates.push(ref);
      }
    }
    const res = await this.catFile(dir, candidates.map((c) => `${c}^{commit}`), { contents: false });
    for (const r of res) if (r && r.type === 'commit') return r.oid;
    return null;
  }

  // ----- repo lifecycle -----------------------------------------------------

  async moveToTrash(dir) {
    const dest = path.join(this.trashDir, `${Date.now()}-${randomHex(4)}`);
    try {
      await fsp.rename(dir, dest);
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
  }

  validateCreateOptions(body) {
    const description = body.description ?? '';
    if (typeof description !== 'string') throw E.invalidInput('description must be a string');
    if (description.length > MAX_DESCRIPTION) throw E.invalidInput(`description must be at most ${MAX_DESCRIPTION} characters`);
    const readOnly = body.read_only ?? false;
    if (typeof readOnly !== 'boolean') throw E.invalidInput('read_only must be a boolean');
    let defaultBranch = body.default_branch;
    if (defaultBranch !== undefined && defaultBranch !== null) {
      if (!isValidBranchName(defaultBranch)) throw E.invalidInput(`invalid default_branch: ${defaultBranch}`);
    } else defaultBranch = null;
    return { description, readOnly, defaultBranch };
  }

  // Creates repo `name` in `ns`. `populate(tmpDir)` fills a bare repo at tmpDir and
  // returns { defaultBranch? }; default is `git init --bare`.
  async createRepoInternal(ns, name, { description, readOnly, defaultBranch, source, populate }) {
    if (!isValidName(name)) throw E.invalidRepoName(`invalid repository name: ${JSON.stringify(name)}`);
    const key = `${ns}/${name}`;
    return this.locks.run(key, async () => {
      if (this.store.getRepo(ns, name)) throw E.alreadyExists(`repository ${ns}/${name} already exists`);
      const tmp = path.join(this.tmpDir, `${Date.now()}-${randomHex(6)}.git`);
      let finalBranch = defaultBranch || 'main';
      let extra = {};
      let headSet = false;
      try {
        if (populate) {
          const r = (await populate(tmp)) || {};
          if (r.defaultBranch) finalBranch = r.defaultBranch;
          extra = r.extra || {};
          headSet = !!r.headSet;
        } else {
          await this.git(['init', '--bare', '--quiet', `--initial-branch=${finalBranch}`, tmp]);
        }
        if (!headSet) await this.git(['--git-dir', tmp, 'symbolic-ref', 'HEAD', `refs/heads/${finalBranch}`]);
        const dir = this.repoDir(ns, name);
        await fsp.mkdir(path.dirname(dir), { recursive: true });
        if (fs.existsSync(dir)) await this.moveToTrash(dir); // stale directory without metadata
        await fsp.rename(tmp, dir);
      } catch (e) {
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
        throw e;
      }
      const now = iso(this.clock.now());
      const repo = {
        id: randomHex(16),
        name,
        description,
        default_branch: finalBranch,
        created_at: now,
        updated_at: now,
        last_push_at: null,
        source: source ?? null,
        read_only: readOnly,
      };
      this.store.putRepo(ns, repo, now);
      const token = this.issueToken(ns, repo, 'write', DEFAULT_TTL);
      this.store.scheduleSave();
      return { repo, token, extra };
    });
  }

  createResult(ns, repo, token, extra = {}) {
    return {
      id: repo.id,
      name: repo.name,
      description: repo.description,
      default_branch: repo.default_branch,
      remote: this.remoteUrl(ns, repo.name),
      token: token.plaintext,
      ...extra,
    };
  }

  repoInfo(ns, r) {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      default_branch: r.default_branch,
      created_at: r.created_at,
      updated_at: r.updated_at,
      last_push_at: r.last_push_at,
      source: r.source,
      read_only: r.read_only,
      remote: this.remoteUrl(ns, r.name),
    };
  }

  lifecyclePayload(r) {
    return {
      repoId: r.id,
      defaultBranch: r.default_branch,
      description: r.description,
      readOnly: r.read_only,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastPushAt: r.last_push_at,
    };
  }

  async countObjects(dir) {
    const r = await this.git(['--git-dir', dir, 'count-objects', '-v']);
    let n = 0;
    for (const line of r.stdout.toString().split('\n')) {
      const m = /^(count|in-pack): (\d+)$/.exec(line.trim());
      if (m) n += Number(m[2]);
    }
    return n;
  }

  async forkRepo(ns, srcName, body) {
    const src = this.store.getRepo(ns, srcName);
    if (!src) throw E.notFound(`repository ${ns}/${srcName} not found`);
    const name = body.name;
    if (!isValidName(name)) throw E.invalidRepoName(`invalid repository name: ${JSON.stringify(name)}`);
    const opts = this.validateCreateOptions({ ...body, default_branch: undefined });
    const defaultBranchOnly = body.default_branch_only ?? true;
    if (typeof defaultBranchOnly !== 'boolean') throw E.invalidInput('default_branch_only must be a boolean');
    // Real Artifacts copies every ref even with default_branch_only (measured 2026-10-03);
    // --fork-default-branch-only restores the documented behaviour.
    const onlyDefault = defaultBranchOnly && this.forkDefaultBranchOnly;
    const srcDir = this.repoDir(ns, srcName);
    const branch = src.default_branch;
    const populate = async (tmp) => {
      const refs = await this.snapshotRefs(srcDir);
      const hasBranch = refs.has(`refs/heads/${branch}`);
      if (refs.size === 0 || (onlyDefault && !hasBranch)) {
        await this.git(['init', '--bare', '--quiet', `--initial-branch=${branch}`, tmp]);
      } else if (this.forkMode === 'shared') {
        // Copy-on-write fork: the new repo borrows the source's object store through
        // objects/info/alternates and gets its own refs (all of them, or only the default
        // branch). Nothing is copied, so a fork costs O(refs) instead of O(objects). Clients
        // still see only objects reachable from the fork's own refs.
        const keep = [...refs].filter(([r]) => !onlyDefault || r === `refs/heads/${branch}`);
        for (const d of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags']) await fsp.mkdir(path.join(tmp, d), { recursive: true });
        await fsp.writeFile(path.join(tmp, 'HEAD'), `ref: refs/heads/${branch}\n`);
        await fsp.writeFile(path.join(tmp, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n');
        await fsp.writeFile(path.join(tmp, 'objects', 'info', 'alternates'), `${path.resolve(srcDir, 'objects')}\n`);
        for (const [r, oid] of keep) {
          await fsp.mkdir(path.dirname(path.join(tmp, r)), { recursive: true });
          await fsp.writeFile(path.join(tmp, r), `${oid}\n`);
        }
        // `objects` keeps its meaning: the objects reachable from the fork's refs (memoized per
        // source tip set: a burst of forks of one trunk tip costs one rev-list)
        const tips = [...new Set(keep.map(([, oid]) => oid))].sort();
        const key = `${srcDir}|${tips.join(',')}`;
        let objects = this.objectCounts.get(key);
        if (objects === undefined) {
          const n = await this.git(['--git-dir', srcDir, 'rev-list', '--count', '--objects', ...tips]);
          objects = Number(n.stdout.toString().trim()) || 0;
          this.objectCounts.set(key, objects);
          if (this.objectCounts.size > 512) this.objectCounts.delete(this.objectCounts.keys().next().value);
        }
        return { defaultBranch: branch, headSet: true, extra: { objects } };
      } else {
        const args = ['clone', '--bare', '--quiet', '--no-local'];
        if (onlyDefault) args.push('--single-branch', '--branch', branch);
        args.push('--', srcDir, tmp);
        await this.git(args, { timeoutMs: 10 * 60_000 });
        await this.git(['--git-dir', tmp, 'config', '--remove-section', 'remote.origin']).catch(() => {});
      }
      return { defaultBranch: branch, extra: { objects: await this.countObjects(tmp) } };
    };
    const { repo, token, extra } = await this.createRepoInternal(ns, name, {
      description: opts.description,
      readOnly: opts.readOnly,
      defaultBranch: branch,
      source: `artifacts:${ns}/${srcName}`,
      populate,
    });
    this.log(`forked ${ns}/${srcName} -> ${ns}/${name} (default_branch_only=${defaultBranchOnly}, objects=${extra.objects})`);
    this.bus.emit('cf.artifacts.repo.forked', ns, name, this.lifecyclePayload(repo));
    return this.createResult(ns, repo, token, extra);
  }

  async importRepo(ns, name, body) {
    if (!isValidName(name)) throw E.invalidRepoName(`invalid repository name: ${JSON.stringify(name)}`);
    const rawUrl = body.url;
    if (typeof rawUrl !== 'string' || !rawUrl) throw E.invalidInput('url is required');
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw E.invalidInput('url must be an absolute file://, http:// or https:// URL');
    }
    if (!['file:', 'http:', 'https:'].includes(parsed.protocol)) {
      throw E.invalidInput('url must use file://, http:// or https://');
    }
    const branch = body.branch ?? null;
    if (branch !== null && !isValidBranchName(branch)) throw E.invalidInput(`invalid branch: ${branch}`);
    let depth = body.depth ?? null;
    if (depth !== null && (!Number.isInteger(depth) || depth < 1 || depth > 2 ** 31 - 1)) {
      throw E.invalidInput('depth must be a positive integer');
    }
    const opts = this.validateCreateOptions(body);
    const populate = async (tmp) => {
      const args = ['clone', '--bare', '--quiet'];
      if (branch) args.push('--single-branch', '--branch', branch);
      if (depth) args.push('--depth', String(depth));
      args.push('--', rawUrl, tmp);
      const env = { ...this.gitEnv, GIT_ALLOW_PROTOCOL: 'file:http:https' };
      try {
        await this.git(args, { timeoutMs: 10 * 60_000, env });
      } catch (e) {
        throw E.importFailed(`import failed: ${redact(e.stderr?.trim() || e.message)}`);
      }
      await this.git(['--git-dir', tmp, 'config', '--remove-section', 'remote.origin']).catch(() => {});
      let defaultBranch = opts.defaultBranch || branch;
      if (!defaultBranch) {
        const head = await this.runGit(['--git-dir', tmp, 'symbolic-ref', '--quiet', 'HEAD']);
        const ref = head.stdout.toString().trim();
        defaultBranch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : 'main';
      }
      return { defaultBranch };
    };
    const { repo, token } = await this.createRepoInternal(ns, name, {
      description: opts.description,
      readOnly: opts.readOnly,
      defaultBranch: opts.defaultBranch,
      source: stripUserinfo(rawUrl),
      populate,
    });
    this.log(`imported ${stripUserinfo(rawUrl)} -> ${ns}/${name}`);
    this.bus.emit('cf.artifacts.repo.imported', ns, name, this.lifecyclePayload(repo));
    return this.createResult(ns, repo, token);
  }

  async deleteRepo(ns, name) {
    return this.locks.run(`${ns}/${name}`, async () => {
      const repo = this.store.getRepo(ns, name);
      if (!repo) throw E.notFound(`repository ${ns}/${name} not found`);
      this.store.removeRepo(ns, name);
      this.store.scheduleSave();
      await this.moveToTrash(this.repoDir(ns, name));
      this.bus.emit('cf.artifacts.repo.deleted', ns, name, this.lifecyclePayload(repo));
      return repo;
    });
  }

  // ----- tokens -------------------------------------------------------------

  issueToken(ns, repo, scope, ttl) {
    const secret = `art_v1_${randomHex(20)}`;
    const id = deriveTokenId(secret);
    const createdMs = this.clock.now();
    const expiresSec = Math.floor(createdMs / 1000) + ttl;
    this.store.tokens.set(id, {
      id,
      namespace: ns,
      repo: repo.name,
      repo_id: repo.id,
      scope,
      secret_hash: sha256hex(secret),
      created_at: iso(createdMs),
      expires_at: expiresSec,
      revoked_at: null,
    });
    return { id, plaintext: `${secret}?expires=${expiresSec}`, scope, expires_at: iso(expiresSec * 1000) };
  }

  tokenState(t) {
    if (t.revoked_at) return 'revoked';
    if (t.expires_at * 1000 <= this.clock.now()) return 'expired';
    return 'active';
  }

  tokenView(t) {
    return {
      id: t.id,
      repo: t.repo,
      scope: t.scope,
      state: this.tokenState(t),
      created_at: t.created_at,
      expires_at: iso(t.expires_at * 1000),
      revoked_at: t.revoked_at,
    };
  }

  // Returns { token } or { error } for git requests.
  checkGitToken(secret, repo) {
    if (!secret || !TOKEN_SECRET_RE.test(secret)) return { error: 'malformed token' };
    const id = deriveTokenId(secret);
    const t = this.store.tokens.get(id);
    if (!t || !safeEqual(t.secret_hash, sha256hex(secret))) return { error: 'unknown token', id };
    if (t.repo_id !== repo.id) return { error: 'token is not valid for this repository', id };
    const state = this.tokenState(t);
    if (state !== 'active') return { error: `token ${state}`, id };
    return { token: t };
  }

  checkApiToken(header) {
    if (!header) return false;
    const m = /^Bearer\s+(.+)$/i.exec(String(header).trim());
    if (!m) return false;
    return safeEqual(sha256hex(m[1].trim()), sha256hex(this.apiToken));
  }

  // ----- HTTP server ---------------------------------------------------------

  async start() {
    await this.init();
    this.server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000, keepAliveTimeout: 5_000 }, (req, res) =>
      this.handle(req, res),
    );
    this.server.on('connection', (sock) => {
      this.sockets.add(sock);
      sock.on('close', () => this.sockets.delete(sock));
    });
    this.server.on('clientError', (err, sock) => {
      if (err.code !== 'ECONNRESET') this.log(`client error (malformed HTTP request): ${err.code || err.message}`);
      if (sock.writable) sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else sock.destroy();
    });
    await new Promise((resolve, reject) => {
      const onError = (e) => reject(e);
      this.server.once('error', onError);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    this.port = this.server.address().port;
    this.log(
      `artifacts-emulator ${VERSION} listening on ${this.baseUrl} (bind ${this.host}:${this.port}) account=${this.accountId} data=${this.dataDir} webhooks=${JSON.stringify(this.bus.webhooks)} ${this.gitVersion}`,
      { always: true },
    );
    return this;
  }

  async close({ graceMs = 2000 } = {}) {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      this.log('shutting down');
      const closed = new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
      this.server?.closeIdleConnections?.();
      const deadline = Date.now() + graceMs;
      while (this.inflight > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      this.bus.close();
      this.procs.killAll('SIGTERM');
      const killDeadline = Date.now() + 1500;
      while (this.procs.size > 0 && Date.now() < killDeadline) await new Promise((r) => setTimeout(r, 25));
      if (this.procs.size > 0) this.procs.killAll('SIGKILL');
      while (this.procs.size > 0 && Date.now() < killDeadline + 1000) await new Promise((r) => setTimeout(r, 25));
      this.server?.closeAllConnections?.();
      for (const s of this.sockets) s.destroy();
      await closed;
      try {
        this.store.save();
      } catch {
        /* data dir may be gone */
      }
      this.log('stopped');
    })();
    return this.closing;
  }

  async handle(req, res) {
    const t0 = performance.now();
    const rctx = { tokenId: null, scope: null, actor: null, note: '' };
    this.inflight++;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      this.inflight--;
      const ms = (performance.now() - t0).toFixed(1);
      const parts = [req.method, req.url, res.statusCode, `${ms}ms`];
      parts.push(`token=${rctx.tokenId || '-'}`);
      if (rctx.scope) parts.push(`scope=${rctx.scope}`);
      if (rctx.actor) parts.push(`actor=${rctx.actor}`);
      if (rctx.note) parts.push(rctx.note);
      if (!res.writableFinished) parts.push('(aborted)');
      this.log(parts.join(' '));
    };
    res.on('close', finish);
    try {
      const url = new URL(req.url, 'http://emulator.invalid');
      if (url.pathname.startsWith('/git/')) await this.handleGit(req, res, url, rctx);
      else if (url.pathname.startsWith('/client/v4/')) await this.handleApi(req, res, url, rctx);
      else if (url.pathname.startsWith('/__emulator/')) await this.handleEmulator(req, res, url, rctx);
      else if (url.pathname === '/' && req.method === 'GET') this.sendJson(res, 200, this.indexInfo());
      else this.sendText(req, res, 404, 'Not found\n');
    } catch (e) {
      this.log(`internal error: ${e.stack || e.message}`);
      if (!res.headersSent) this.sendText(req, res, 500, 'Internal error\n');
      else res.destroy();
    }
  }

  indexInfo() {
    return {
      name: 'artifacts-emulator',
      version: VERSION,
      accountId: this.accountId,
      git: `${this.baseUrl}/git/<namespace>/<repo>.git`,
      api: `${this.baseUrl}/client/v4/accounts/${this.accountId}/artifacts/namespaces/<namespace>/repos`,
      emulator: ['/__emulator/health', '/__emulator/events', '/__emulator/clock', '/__emulator/webhooks', '/__emulator/faults'],
    };
  }

  sendText(req, res, status, text, headers = {}) {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ...headers });
    res.end(text);
    if (req && req.method === 'POST' && !req.complete) req.resume();
  }

  sendJson(res, status, obj, headers = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(body);
  }

  // ----- git smart HTTP ------------------------------------------------------

  async handleGit(req, res, url, rctx) {
    const m = /^\/git\/([^/]+)\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    if (!m) return this.sendText(req, res, 404, 'Not found\n');
    let ns;
    let seg;
    try {
      ns = decodeURIComponent(m[1]);
      seg = decodeURIComponent(m[2]);
    } catch {
      return this.sendText(req, res, 400, 'Bad request\n');
    }
    const endpoint = m[3];
    let service;
    if (endpoint === 'info/refs') {
      if (req.method !== 'GET') return this.sendText(req, res, 405, 'Method not allowed\n', { Allow: 'GET' });
      service = url.searchParams.get('service');
      if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
        return this.sendText(req, res, 403, 'Dumb HTTP transport is not supported; use a smart git client\n');
      }
    } else {
      if (req.method !== 'POST') return this.sendText(req, res, 405, 'Method not allowed\n', { Allow: 'POST' });
      service = endpoint;
    }
    const needWrite = service === 'git-receive-pack';
    rctx.note = `svc=${service.slice(4)}`;
    if (req.method === 'POST') {
      const enc = req.headers['content-encoding'];
      rctx.note += req.headers['content-length'] ? ` body=${req.headers['content-length']}B` : ' body=chunked';
      if (enc) rctx.note += `,${enc}`;
    }

    // 1. credentials must be present (before revealing anything about the repo)
    const creds = parseGitAuthorization(req.headers.authorization);
    if (!creds) return this.gitUnauthorized(req, res, rctx, 'credentials required');

    // 2. repository must exist
    if (!isValidName(ns)) return this.sendText(req, res, 404, 'Repository not found\n');
    const candidates = seg.endsWith('.git') ? [seg.slice(0, -4), seg] : [seg];
    let repo = null;
    for (const c of candidates) {
      if (isValidName(c) && (repo = this.store.getRepo(ns, c))) break;
    }
    if (!repo) return this.sendText(req, res, 404, 'Repository not found\n');

    // 3. token must be valid for this repo, active
    const auth = this.checkGitToken(creds.secret, repo);
    if (auth.error) {
      if (auth.id) rctx.tokenId = auth.id;
      return this.gitUnauthorized(req, res, rctx, auth.error);
    }
    rctx.tokenId = auth.token.id;
    rctx.scope = auth.token.scope;

    // 4. scope / read-only
    if (needWrite && auth.token.scope !== 'write') {
      rctx.note += ' denied=read-scope';
      return this.sendText(req, res, 403, 'Forbidden: token scope "read" does not permit push\n');
    }
    if (needWrite && repo.read_only) {
      rctx.note += ' denied=read-only-repo';
      return this.sendText(req, res, 403, 'Forbidden: repository is read-only\n');
    }

    const dir = this.repoDir(ns, repo.name);
    const cgi = {
      pathInfo: `/${ns}/${repo.name}.git/${endpoint}`,
      query: endpoint === 'info/refs' ? `service=${service}` : '',
      remoteUser: auth.token.id,
      dir: this.repoDir(ns, repo.name),
      service,
      advertise: endpoint === 'info/refs',
    };

    if (endpoint === 'git-receive-pack') {
      // Pushes to one repo are serialized (like a per-repo Durable Object). Git's own
      // ref transactions provide the compare-and-swap: each command's old-oid must
      // still match or that ref update is rejected.
      await this.locks.run(`${ns}/${repo.name}`, async () => {
        if (this.faults.receivePackDelayMs > 0) {
          // Test hook: hold the repo lock before applying the push, widening the
          // window in which a concurrent push can read a now-stale ref advertisement.
          await new Promise((r) => setTimeout(r, this.faults.receivePackDelayMs));
        }
        if (this.store.getRepo(ns, repo.name) !== repo) {
          return this.sendText(req, res, 404, 'Repository not found\n');
        }
        const before = await this.snapshotRefs(dir);
        await this.serveGit(req, res, cgi, { holdEnd: true });
        let changes = [];
        try {
          const after = await this.snapshotRefs(dir);
          changes = diffRefs(before, after);
          if (changes.length) {
            const nowIso = iso(this.clock.now());
            repo.last_push_at = nowIso;
            repo.updated_at = nowIso;
            this.store.scheduleSave();
            const responded = new Promise((resolve) => {
              if (res.writableFinished || res.destroyed) resolve();
              else {
                res.once('finish', resolve);
                res.once('close', resolve);
              }
            });
            rctx.note += ' ' + changes.map((c) => `${c.ref}:${c.before.slice(0, 7)}..${c.after.slice(0, 7)}`).join(',');
            // The refs are settled: answer the client now, then build the event payloads (still
            // under the repo lock, so events of one repo keep their order).
            if (!res.writableEnded && !res.destroyed) res.end();
            for (const ch of changes) {
              const payload = await this.buildPushPayload(dir, ch, before);
              this.bus.emit('cf.artifacts.repo.pushed', ns, repo.name, payload, { startAfter: responded });
            }
          }
        } catch (e) {
          this.log(`post-push processing failed for ${ns}/${repo.name}: ${e.message}`);
        } finally {
          if (!res.writableEnded && !res.destroyed) res.end();
        }
      });
    } else {
      await this.serveGit(req, res, cgi, { holdEnd: false });
    }
  }

  serveGit(req, res, cgi, opts) {
    return this.directGit ? this.runGitService(req, res, cgi, opts) : this.runHttpBackend(req, res, cgi, opts);
  }

  /**
   * Smart HTTP without the CGI hop: run `git upload-pack` / `git receive-pack` with
   * --stateless-rpc directly (what `git http-backend` does after parsing CGI variables), so
   * every git request costs one process less. Same responses: content types, the
   * "# service=" preamble for protocol v0/v1 advertisements, no-cache headers.
   */
  runGitService(req, res, { dir, service, advertise }, { holdEnd }) {
    return new Promise((resolve) => {
      const env = { ...this.gitEnv, GIT_HTTP_EXPORT_ALL: '1' };
      const proto = req.headers['git-protocol'];
      if (proto) env.GIT_PROTOCOL = String(proto);
      const v2 = /(^|:)version=2(:|$)/.test(String(proto ?? ''));
      const name = service.slice(4); // upload-pack | receive-pack
      let body = null;
      if (!advertise) {
        const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
        if (enc === 'gzip' || enc === 'x-gzip') {
          body = zlib.createGunzip();
          req.pipe(body);
        } else if (enc && enc !== 'identity') {
          this.sendText(req, res, 415, `Unsupported Content-Encoding: ${enc}\n`);
          resolve({ code: null });
          return;
        } else body = req;
      }
      let child;
      try {
        child = spawn('git', [name, '--stateless-rpc', ...(advertise ? ['--advertise-refs'] : []), dir], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        this.log(`failed to spawn git ${name}: ${e.message}`);
        this.sendText(req, res, 500, 'Internal error\n');
        resolve({ code: null });
        return;
      }
      this.procs.add(child);
      let stderr = '';
      let settled = false;
      res.writeHead(200, {
        'Content-Type': `application/x-${service}-${advertise ? 'advertisement' : 'result'}`,
        'Cache-Control': 'no-cache, max-age=0, must-revalidate',
        Pragma: 'no-cache',
        Expires: 'Fri, 01 Jan 1980 00:00:00 GMT',
      });
      if (advertise && !v2) {
        const line = `# service=${service}\n`;
        res.write(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);
      }
      child.stdin.on('error', () => {});
      if (body) {
        body.on('error', (e) => {
          this.log(`request body error: ${e.message}`);
          child.kill('SIGTERM');
          if (!res.writableEnded) res.destroy();
        });
        body.pipe(child.stdin);
      } else child.stdin.end();
      child.stderr.on('data', (c) => {
        if (stderr.length < 16 * 1024) stderr += c.toString('utf8');
      });
      child.stdout.on('data', (chunk) => {
        if (!res.write(chunk)) {
          child.stdout.pause();
          res.once('drain', () => child.stdout.resume());
        }
      });
      res.on('close', () => {
        if (!settled && !res.writableFinished) child.kill('SIGTERM');
      });
      child.on('error', (e) => this.log(`git ${name} error: ${e.message}`));
      child.on('close', (code, signal) => {
        settled = true;
        if (code !== 0 && stderr.trim()) this.log(`git ${name} exited ${code ?? signal}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
        if (!holdEnd && !res.writableEnded) res.end();
        resolve({ code, signal, stderr });
      });
    });
  }

  gitUnauthorized(req, res, rctx, reason) {
    rctx.note += ` auth=${reason.replace(/\s+/g, '-')}`;
    return this.sendText(req, res, 401, `Unauthorized: ${reason}\n`, { 'WWW-Authenticate': 'Basic realm="artifacts"' });
  }

  runHttpBackend(req, res, { pathInfo, query, remoteUser }, { holdEnd }) {
    return new Promise((resolve) => {
      const env = {
        ...this.gitEnv,
        GIT_PROJECT_ROOT: this.dataDir,
        GIT_HTTP_EXPORT_ALL: '1',
        GIT_HTTP_MAX_REQUEST_BUFFER: '1000M',
        PATH_INFO: pathInfo,
        REQUEST_METHOD: req.method,
        QUERY_STRING: query,
        CONTENT_TYPE: req.headers['content-type'] || '',
        REMOTE_USER: remoteUser,
        REMOTE_ADDR: req.socket.remoteAddress || '',
        SERVER_PROTOCOL: `HTTP/${req.httpVersion}`,
        GATEWAY_INTERFACE: 'CGI/1.1',
        SERVER_SOFTWARE: `artifacts-emulator/${VERSION}`,
      };
      const proto = req.headers['git-protocol'];
      if (proto) {
        env.GIT_PROTOCOL = proto;
        env.HTTP_GIT_PROTOCOL = proto;
      }
      let body = null;
      if (req.method === 'POST') {
        const enc = String(req.headers['content-encoding'] || '').trim().toLowerCase();
        if (enc === 'gzip' || enc === 'x-gzip') {
          body = zlib.createGunzip();
          req.pipe(body);
        } else if (enc && enc !== 'identity') {
          this.sendText(req, res, 415, `Unsupported Content-Encoding: ${enc}\n`);
          resolve({ code: null });
          return;
        } else {
          body = req;
          if (req.headers['content-length']) env.CONTENT_LENGTH = String(req.headers['content-length']);
        }
      }

      let child;
      try {
        child = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        this.log(`failed to spawn git http-backend: ${e.message}`);
        this.sendText(req, res, 500, 'Internal error\n');
        resolve({ code: null });
        return;
      }
      this.procs.add(child);
      let stderr = '';
      let headersDone = false;
      let headerBuf = Buffer.alloc(0);
      let settled = false;

      const fail = (status, msg) => {
        if (!res.headersSent) this.sendText(req, res, status, msg);
        else if (!res.writableEnded) res.destroy();
      };

      child.stdin.on('error', () => {});
      if (body) {
        body.on('error', (e) => {
          this.log(`request body error: ${e.message}`);
          child.kill('SIGTERM');
          fail(400, 'Bad request body\n');
        });
        body.pipe(child.stdin);
      } else {
        child.stdin.end();
      }

      child.stderr.on('data', (c) => {
        if (stderr.length < 16 * 1024) stderr += c.toString('utf8');
      });

      child.stdout.on('data', (chunk) => {
        if (headersDone) {
          if (!res.write(chunk)) {
            child.stdout.pause();
            res.once('drain', () => child.stdout.resume());
          }
          return;
        }
        headerBuf = Buffer.concat([headerBuf, chunk]);
        let idx = headerBuf.indexOf('\r\n\r\n');
        let sepLen = 4;
        const idxLf = headerBuf.indexOf('\n\n');
        if (idxLf !== -1 && (idx === -1 || idxLf < idx)) {
          idx = idxLf;
          sepLen = 2;
        }
        if (idx === -1) {
          if (headerBuf.length > 64 * 1024) {
            child.kill('SIGTERM');
            fail(502, 'Bad gateway: oversized CGI headers\n');
          }
          return;
        }
        const headerText = headerBuf.subarray(0, idx).toString('latin1');
        const rest = headerBuf.subarray(idx + sepLen);
        headerBuf = null;
        let status = 200;
        const headers = {};
        for (const line of headerText.split(/\r?\n/)) {
          const c = line.indexOf(':');
          if (c <= 0) continue;
          const k = line.slice(0, c).trim();
          const v = line.slice(c + 1).trim();
          if (k.toLowerCase() === 'status') status = parseInt(v, 10) || 200;
          else headers[k] = v;
        }
        headersDone = true;
        if (!res.headersSent) res.writeHead(status, headers);
        if (rest.length) res.write(rest);
      });

      res.on('close', () => {
        if (!settled && !res.writableFinished) child.kill('SIGTERM');
      });

      child.on('error', (e) => {
        this.log(`git http-backend error: ${e.message}`);
      });

      child.on('close', (code, signal) => {
        settled = true;
        if (code !== 0 && stderr.trim()) this.log(`git http-backend exited ${code ?? signal}: ${stderr.trim().split('\n').slice(-3).join(' | ')}`);
        if (!headersDone) fail(500, 'Internal error (git http-backend produced no response)\n');
        else if (!holdEnd && !res.writableEnded) res.end();
        resolve({ code, signal, stderr });
      });
    });
  }

  async buildPushPayload(dir, ch, beforeRefs) {
    const payload = {
      ref: ch.ref,
      before: ch.before,
      after: ch.after,
      commits: [],
      totalCommitsCount: 0,
      commitsTruncated: false,
    };
    if (ch.after === ZERO_OID) return payload;
    let input;
    if (ch.before !== ZERO_OID) input = `${ch.after}\n^${ch.before}\n`;
    else {
      const exclude = new Set();
      for (const [ref, oid] of beforeRefs) if (ref !== ch.ref) exclude.add(oid);
      input = [ch.after, ...[...exclude].map((o) => `^${o}`)].join('\n') + '\n';
    }
    try {
      // common case: a short linear chain after..before, read with one cat-file process
      const chain = ch.before !== ZERO_OID ? await this.linearCommits(dir, ch.after, ch.before, MAX_EVENT_COMMITS) : null;
      let total;
      let oids;
      let objs;
      if (chain) {
        total = chain.length;
        const newest = chain.slice(0, MAX_EVENT_COMMITS);
        oids = newest.map((c) => c.oid).reverse(); // oldest -> newest
        objs = newest.map((c) => ({ data: c.data })).reverse();
      } else {
        const list = await this.git(['--git-dir', dir, 'rev-list', '--stdin'], { input });
        const all = list.stdout.toString().split('\n').filter(Boolean);
        total = all.length;
        oids = all.slice(0, MAX_EVENT_COMMITS).reverse(); // oldest -> newest
        objs = await this.catFile(dir, oids);
      }
      payload.commits = oids.map((oid, i) => {
        const c = parseCommitObject(objs[i]?.data || Buffer.alloc(0));
        const msg = truncateUtf8(c.message, MAX_EVENT_MESSAGE_BYTES);
        return {
          id: oid,
          message: msg.text,
          messageTruncated: msg.truncated,
          timestamp: iso(c.author.time * 1000),
          author: { name: c.author.name, email: c.author.email },
          committer: { name: c.committer.name, email: c.committer.email },
          parents: c.parents,
        };
      });
      payload.totalCommitsCount = total;
      payload.commitsTruncated = total > payload.commits.length;
    } catch (e) {
      this.log(`could not list commits for ${ch.ref}: ${e.message}`);
    }
    return payload;
  }

  /**
   * Commits from `after` back to (not including) `before` when they form a linear chain of at most
   * `max` commits, newest first, read through one interactive `git cat-file --batch`; null when the
   * history is not that simple (merges, longer chains, missing objects): callers use rev-list then.
   */
  linearCommits(dir, after, before, max) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn('git', ['--git-dir', dir, 'cat-file', '--batch'], { env: this.gitEnv, stdio: ['pipe', 'pipe', 'ignore'] });
      } catch {
        resolve(null);
        return;
      }
      this.procs.add(child);
      let buf = Buffer.alloc(0);
      let waiting = null;
      let finished = false;
      const out = [];
      const finish = (v) => {
        if (finished) return;
        finished = true;
        child.stdin.end();
        resolve(v);
      };
      const pump = () => {
        if (!waiting) return;
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const m = /^([0-9a-f]{40}) (\S+) (\d+)$/.exec(buf.toString('utf8', 0, nl));
        if (!m) {
          buf = buf.subarray(nl + 1);
          const w = waiting;
          waiting = null;
          w(null);
          return;
        }
        const size = Number(m[3]);
        if (buf.length < nl + 1 + size + 1) return;
        const data = buf.subarray(nl + 1, nl + 1 + size);
        buf = buf.subarray(nl + 2 + size);
        const w = waiting;
        waiting = null;
        w({ oid: m[1], type: m[2], data: Buffer.from(data) });
      };
      child.stdout.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        pump();
      });
      child.on('error', () => finish(null));
      child.on('close', () => {
        if (waiting) {
          const w = waiting;
          waiting = null;
          w(null);
        }
      });
      child.stdin.on('error', () => {});
      const ask = (oid) =>
        new Promise((r) => {
          waiting = r;
          child.stdin.write(`${oid}\n`);
          pump();
        });
      (async () => {
        let cur = after;
        while (out.length <= max) {
          const o = await ask(cur);
          if (!o || o.type !== 'commit') return finish(null);
          const c = parseCommitObject(o.data);
          out.push({ oid: cur, data: o.data });
          if (c.parents.length !== 1) return finish(null);
          if (c.parents[0] === before) return finish(out);
          cur = c.parents[0];
        }
        finish(null); // longer than max: let rev-list count it
      })().catch(() => finish(null));
    });
  }

  // ----- control plane REST -------------------------------------------------

  ok(res, result, extra = {}) {
    this.sendJson(res, 200, { result, success: true, errors: [], messages: [], ...extra });
  }

  apiError(req, res, e) {
    if (!(e instanceof ApiError)) {
      this.log(`internal error: ${e.stack || e.message}`);
      e = E.internal(redact(e.message || 'Internal error'));
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    this.sendJson(res, e.status, { result: null, success: false, errors: [{ code: e.code, message: e.message }], messages: [] });
    if (req.method !== 'GET' && !req.complete) req.resume();
  }

  async readJson(req, limit = 1 << 20) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > limit) throw E.invalidInput('request body too large');
      chunks.push(c);
    }
    if (size === 0) return {};
    let v;
    try {
      v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw E.invalidInput('request body must be valid JSON');
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw E.invalidInput('request body must be a JSON object');
    return v;
  }

  requireRepo(ns, name) {
    const repo = isValidName(name) ? this.store.getRepo(ns, name) : null;
    if (!repo) throw E.notFound(`repository ${ns}/${name} not found`);
    return repo;
  }

  async handleApi(req, res, url, rctx) {
    try {
      if (!this.checkApiToken(req.headers.authorization)) throw E.unauthorized();
      rctx.actor = 'api';
      const m = /^\/client\/v4\/accounts\/([^/]+)\/artifacts\/namespaces\/([^/]+)(\/.*)?$/.exec(url.pathname);
      if (!m) throw E.noRoute();
      const acct = safeDecode(m[1]);
      if (acct !== this.accountId) throw E.accountForbidden();
      const ns = safeDecode(m[2]);
      if (!isValidName(ns)) throw E.invalidInput(`invalid namespace name: ${JSON.stringify(ns)}`);
      const rest = m[3] || '';
      const method = req.method;
      let mm;

      if (rest === '/repos' || rest === '/repos/') {
        if (method === 'GET') return this.apiListRepos(res, ns, url);
        if (method === 'POST') return await this.apiCreateRepo(req, res, ns);
        throw E.methodNotAllowed();
      }
      if ((mm = /^\/repos\/([^/]+)\/?$/.exec(rest))) {
        const name = safeDecode(mm[1]);
        if (method === 'GET') return this.ok(res, this.repoInfo(ns, this.requireRepo(ns, name)));
        if (method === 'DELETE') {
          const repo = await this.deleteRepo(ns, name);
          return this.ok(res, { id: repo.id });
        }
        throw E.methodNotAllowed();
      }
      if ((mm = /^\/repos\/([^/]+)\/(fork|import|tokens|log|file)$/.exec(rest))) {
        const name = safeDecode(mm[1]);
        const action = mm[2];
        if (action === 'fork') {
          if (method !== 'POST') throw E.methodNotAllowed();
          const body = await this.readJson(req);
          return this.ok(res, await this.forkRepo(ns, name, body));
        }
        if (action === 'import') {
          if (method !== 'POST') throw E.methodNotAllowed();
          const body = await this.readJson(req);
          return this.ok(res, await this.importRepo(ns, name, body));
        }
        if (method !== 'GET') throw E.methodNotAllowed();
        const repo = this.requireRepo(ns, name);
        if (action === 'tokens') return this.apiListTokens(res, repo, url);
        if (action === 'log') return await this.apiLog(res, ns, repo, url);
        if (action === 'file') return await this.apiFile(req, res, ns, repo, url);
      }
      if ((mm = /^\/repos\/([^/]+)\/(commit|tree|blob)\/([^/]+)$/.exec(rest))) {
        if (method !== 'GET') throw E.methodNotAllowed();
        const repo = this.requireRepo(ns, safeDecode(mm[1]));
        const hash = safeDecode(mm[3]).toLowerCase();
        if (!ABBREV_HEX_RE.test(hash)) throw E.invalidInput(`invalid object hash: ${hash}`);
        const dir = this.repoDir(ns, repo.name);
        if (mm[2] === 'commit') return await this.apiCommit(res, dir, hash);
        if (mm[2] === 'tree') return await this.apiTree(res, dir, hash);
        return await this.apiBlob(req, res, dir, hash);
      }
      if (rest === '/tokens' || rest === '/tokens/') {
        if (method !== 'POST') throw E.methodNotAllowed();
        return await this.apiCreateToken(req, res, ns);
      }
      if ((mm = /^\/tokens\/([^/]+)$/.exec(rest))) {
        if (method !== 'DELETE') throw E.methodNotAllowed();
        return this.apiRevokeToken(res, ns, safeDecode(mm[1]), url);
      }
      throw E.noRoute();
    } catch (e) {
      this.apiError(req, res, e);
    }
  }

  apiListRepos(res, ns, url) {
    const limit = parseIntParam(url.searchParams.get('limit'), { name: 'limit', min: 1, max: LIST_MAX_LIMIT, def: LIST_DEFAULT_LIMIT });
    const cursor = url.searchParams.get('cursor');
    let after = null;
    if (cursor) {
      try {
        after = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).after;
        if (typeof after !== 'string') throw new Error();
      } catch {
        throw E.invalidInput('invalid cursor');
      }
    }
    const all = this.store.listRepos(ns);
    const startIdx = after === null ? 0 : all.findIndex((r) => r.name > after);
    const page = startIdx === -1 ? [] : all.slice(startIdx, startIdx + limit);
    const more = startIdx !== -1 && startIdx + limit < all.length;
    const next = more ? Buffer.from(JSON.stringify({ after: page[page.length - 1].name })).toString('base64url') : null;
    this.ok(res, page.map((r) => this.repoInfo(ns, r)), {
      result_info: { count: page.length, per_page: limit, total_count: all.length, cursor: next },
    });
  }

  async apiCreateRepo(req, res, ns) {
    const body = await this.readJson(req);
    if (body.name === undefined) throw E.invalidRepoName('name is required');
    const opts = this.validateCreateOptions(body);
    const { repo, token } = await this.createRepoInternal(ns, body.name, {
      description: opts.description,
      readOnly: opts.readOnly,
      defaultBranch: opts.defaultBranch,
      source: null,
    });
    this.log(`created ${ns}/${repo.name} (default_branch=${repo.default_branch}, read_only=${repo.read_only})`);
    this.bus.emit('cf.artifacts.repo.created', ns, repo.name, this.lifecyclePayload(repo));
    this.ok(res, this.createResult(ns, repo, token));
  }

  async apiCreateToken(req, res, ns) {
    const body = await this.readJson(req);
    if (typeof body.repo !== 'string' || !body.repo) throw E.invalidInput('repo is required');
    const repo = this.requireRepo(ns, body.repo);
    const scope = body.scope ?? 'write';
    if (scope !== 'read' && scope !== 'write') throw E.invalidInput('scope must be "read" or "write"');
    const ttl = body.ttl ?? DEFAULT_TTL;
    if (!Number.isInteger(ttl) || ttl < MIN_TTL || ttl > MAX_TTL) {
      throw E.invalidTtl(`ttl must be an integer between ${MIN_TTL} and ${MAX_TTL} seconds`);
    }
    const token = this.issueToken(ns, repo, scope, ttl);
    this.store.scheduleSave(); // a lost issue fails closed; revocations below are written at once
    this.log(`token ${token.id} issued for ${ns}/${repo.name} scope=${scope} ttl=${ttl}s`);
    this.ok(res, token);
  }

  apiRevokeToken(res, ns, id, url) {
    if (!TOKEN_ID_RE.test(id)) throw E.notFound(`token ${id} not found`);
    const t = this.store.tokens.get(id);
    if (!t || t.namespace !== ns) throw E.notFound(`token ${id} not found`);
    const repoFilter = url.searchParams.get('repo');
    if (repoFilter && repoFilter !== t.repo) throw E.notFound(`token ${id} not found`);
    if (!t.revoked_at) {
      t.revoked_at = iso(this.clock.now());
      this.store.save();
      this.log(`token ${id} revoked (${ns}/${t.repo})`);
    }
    this.ok(res, { id, revoked: true, revoked_at: t.revoked_at });
  }

  apiListTokens(res, repo, url) {
    const state = url.searchParams.get('state') || 'active';
    if (!['active', 'expired', 'revoked', 'all'].includes(state)) {
      throw E.invalidInput('state must be one of active, expired, revoked, all');
    }
    const list = [...this.store.tokens.values()]
      .filter((t) => t.repo_id === repo.id)
      .filter((t) => state === 'all' || this.tokenState(t) === state)
      .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))
      .map((t) => this.tokenView(t));
    this.ok(res, list, { result_info: { count: list.length } });
  }

  async apiLog(res, ns, repo, url) {
    const ref = url.searchParams.get('ref');
    const limit = parseIntParam(url.searchParams.get('limit'), { name: 'limit', min: 1, max: LOG_MAX_LIMIT, def: LOG_DEFAULT_LIMIT });
    const offset = parseIntParam(url.searchParams.get('offset'), { name: 'offset', min: 0, max: 1e9, def: 0 });
    const dir = this.repoDir(ns, repo.name);
    // fast path for the common `log?ref=<branch>&limit=1`: the branch from the refs files, one cat-file
    if (limit === 1 && offset === 0 && ref && !ref.startsWith('refs/') && isValidRevInput(ref) && !HEX40_RE.test(ref.toLowerCase())) {
      const oid = this.readRefsFs(dir)?.get(`refs/heads/${ref}`);
      if (oid) {
        const [o] = await this.catFile(dir, [oid]);
        if (o && o.type === 'commit') return this.ok(res, [commitJson(oid, parseCommitObject(o.data))], { result_info: { count: 1, limit, offset } });
      }
    }
    const head = await this.resolveCommit(dir, ref);
    if (!head) {
      if (!ref) return this.ok(res, [], { result_info: { count: 0, limit, offset } });
      throw E.notFound(`ref not found: ${ref}`);
    }
    const oids = limit === 1 && offset === 0
      ? [head]
      : (await this.git(['--git-dir', dir, 'rev-list', '--first-parent', `--max-count=${limit}`, `--skip=${offset}`, head])).stdout.toString().split('\n').filter(Boolean);
    const objs = await this.catFile(dir, oids);
    const commits = oids.map((oid, i) => commitJson(oid, parseCommitObject(objs[i]?.data || Buffer.alloc(0))));
    this.ok(res, commits, { result_info: { count: commits.length, limit, offset } });
  }

  async apiFile(req, res, ns, repo, url) {
    const ref = url.searchParams.get('ref');
    const p = normalizeRepoPath(url.searchParams.get('path'));
    const dir = this.repoDir(ns, repo.name);
    const commit = await this.resolveCommit(dir, ref);
    if (!commit) throw E.notFound(ref ? `ref not found: ${ref}` : 'repository is empty');
    const [info] = await this.catFile(dir, [`${commit}:${p}`], { contents: false });
    if (!info || info.ambiguous) throw E.notFound(`file not found: ${p}`);
    if (info.type !== 'blob') throw E.notFound(`not a file: ${p}`);
    await this.streamBlob(req, res, dir, info);
  }

  async apiBlob(req, res, dir, hash) {
    const [info] = await this.catFile(dir, [hash], { contents: false });
    if (info?.ambiguous) throw E.invalidInput(`ambiguous object hash: ${hash}`);
    if (!info || info.type !== 'blob') throw E.notFound(`blob not found: ${hash}`);
    await this.streamBlob(req, res, dir, info);
  }

  streamBlob(req, res, dir, info) {
    return new Promise((resolve) => {
      const child = spawn('git', ['--git-dir', dir, 'cat-file', 'blob', info.oid], { env: this.gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      this.procs.add(child);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': info.size,
        ETag: `"${info.oid}"`,
        'X-Artifacts-Object-Id': info.oid,
        'Cache-Control': 'no-store',
      });
      child.stdout.pipe(res);
      child.stderr.resume();
      res.on('close', () => {
        if (child.exitCode === null) child.kill('SIGTERM');
      });
      child.on('close', (code) => {
        if (code !== 0 && !res.writableEnded) res.destroy();
        resolve();
      });
      child.on('error', () => {
        res.destroy();
        resolve();
      });
    });
  }

  async apiCommit(res, dir, hash) {
    const [obj] = await this.catFile(dir, [`${hash}^{commit}`]);
    if (obj?.ambiguous) throw E.invalidInput(`ambiguous object hash: ${hash}`);
    if (!obj || obj.type !== 'commit') throw E.notFound(`commit not found: ${hash}`);
    this.ok(res, commitJson(obj.oid, parseCommitObject(obj.data)));
  }

  async apiTree(res, dir, hash) {
    const [obj] = await this.catFile(dir, [`${hash}^{tree}`]);
    if (obj?.ambiguous) throw E.invalidInput(`ambiguous object hash: ${hash}`);
    if (!obj || obj.type !== 'tree') throw E.notFound(`tree not found: ${hash}`);
    this.ok(res, { hash: obj.oid, entries: parseTreeObject(obj.data) });
  }

  // ----- emulator test hooks --------------------------------------------------

  async handleEmulator(req, res, url, rctx) {
    rctx.actor = 'emulator';
    const p = url.pathname;
    try {
      if (p === '/__emulator/health' && req.method === 'GET') {
        return this.sendJson(res, 200, {
          ok: true,
          version: VERSION,
          accountId: this.accountId,
          baseUrl: this.baseUrl,
          webhooks: this.bus.webhooks,
          repos: this.store.repoCount(),
          pendingDeliveries: this.bus.pendingCount(),
          clockOffsetSeconds: this.clockOffsetMs / 1000,
          git: this.gitVersion,
        });
      }
      if (p === '/__emulator/events' && req.method === 'GET') {
        const since = parseIntParam(url.searchParams.get('since'), { name: 'since', min: 0, max: Number.MAX_SAFE_INTEGER, def: 0 });
        const limit = parseIntParam(url.searchParams.get('limit'), { name: 'limit', min: 1, max: EVENT_LOG_MAX, def: 500 });
        const type = url.searchParams.get('type');
        const ns = url.searchParams.get('namespace');
        const repo = url.searchParams.get('repo');
        const events = this.bus.records
          .filter((r) => r.seq > since && (!type || r.type === type) && (!ns || r.namespace === ns) && (!repo || r.repo === repo))
          .slice(-limit);
        return this.sendJson(res, 200, { events, lastSeq: this.bus.seq });
      }
      if (p === '/__emulator/events' && req.method === 'DELETE') {
        this.bus.records.length = 0;
        return this.sendJson(res, 200, { ok: true, lastSeq: this.bus.seq });
      }
      let m;
      if ((m = /^\/__emulator\/events\/(\d+)\/redeliver$/.exec(p)) && req.method === 'POST') {
        const rec = this.bus.redeliver(Number(m[1]));
        if (!rec) return this.sendJson(res, 404, { ok: false, error: 'no such event' });
        return this.sendJson(res, 200, { ok: true, seq: rec.seq });
      }
      if (p === '/__emulator/clock') {
        if (req.method === 'POST') {
          const body = await this.readJson(req);
          if (body.offsetSeconds !== undefined) {
            if (typeof body.offsetSeconds !== 'number') throw E.invalidInput('offsetSeconds must be a number');
            this.clockOffsetMs = body.offsetSeconds * 1000;
          }
          if (body.advanceSeconds !== undefined) {
            if (typeof body.advanceSeconds !== 'number') throw E.invalidInput('advanceSeconds must be a number');
            this.clockOffsetMs += body.advanceSeconds * 1000;
          }
          this.log(`clock offset now ${this.clockOffsetMs / 1000}s`);
        } else if (req.method !== 'GET') throw E.methodNotAllowed();
        return this.sendJson(res, 200, { now: iso(this.clock.now()), offsetSeconds: this.clockOffsetMs / 1000 });
      }
      if (p === '/__emulator/faults') {
        if (req.method === 'PUT') {
          const body = await this.readJson(req);
          const d = body.receivePackDelayMs ?? 0;
          if (!Number.isInteger(d) || d < 0 || d > 60_000) throw E.invalidInput('receivePackDelayMs must be an integer 0..60000');
          this.faults.receivePackDelayMs = d;
          this.log(`faults now ${JSON.stringify(this.faults)}`);
        } else if (req.method !== 'GET') throw E.methodNotAllowed();
        return this.sendJson(res, 200, { ...this.faults });
      }
      if (p === '/__emulator/webhooks') {
        if (req.method === 'PUT') {
          const body = await this.readJson(req);
          if (!Array.isArray(body.urls) || body.urls.some((u) => typeof u !== 'string')) throw E.invalidInput('urls must be an array of strings');
          for (const u of body.urls) {
            try {
              const parsed = new URL(u);
              if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
            } catch {
              throw E.invalidInput(`invalid webhook url: ${u}`);
            }
          }
          this.bus.setWebhooks(body.urls);
          this.log(`webhooks now ${JSON.stringify(body.urls)}`);
        } else if (req.method !== 'GET') throw E.methodNotAllowed();
        return this.sendJson(res, 200, { urls: this.bus.webhooks });
      }
      return this.sendText(req, res, 404, 'Not found\n');
    } catch (e) {
      this.apiError(req, res, e);
    }
  }
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw E.invalidInput('malformed URL encoding');
  }
}

export function diffRefs(before, after) {
  const changes = [];
  const names = new Set([...before.keys(), ...after.keys()]);
  for (const ref of [...names].sort()) {
    const b = before.get(ref) || ZERO_OID;
    const a = after.get(ref) || ZERO_OID;
    if (a !== b) changes.push({ ref, before: b, after: a });
  }
  return changes;
}

// Accepts `Authorization: Bearer <token>` (with or without the ?expires= suffix) or
// HTTP Basic with any username and password = token secret.
export function parseGitAuthorization(header) {
  if (!header) return null;
  const s = String(header).trim();
  const sp = s.indexOf(' ');
  if (sp === -1) return { secret: null };
  const scheme = s.slice(0, sp).toLowerCase();
  const value = s.slice(sp + 1).trim();
  if (scheme === 'bearer') return { secret: value.split('?')[0] };
  if (scheme === 'basic') {
    let decoded;
    try {
      decoded = Buffer.from(value, 'base64').toString('utf8');
    } catch {
      return { secret: null };
    }
    const c = decoded.indexOf(':');
    if (c === -1) return { secret: null };
    return { secret: decoded.slice(c + 1).split('?')[0] };
  }
  return { secret: null };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `Cloudflare Artifacts local emulator ${VERSION}

Usage: node server.mjs [options]

  --port <n>                 Port to listen on (default 8790)
  --host <addr>              Bind address (default 127.0.0.1)
  --data <dir>               Data directory (default ./.data)
  --account <id>             Account id accepted in REST paths (default 0123456789abcdef0123456789abcdef)
  --api-token <token>        Static Cloudflare API token for the REST API (default local-dev-token)
  --webhook <url>            Event receiver; repeatable
  --public-url <url>         Base URL used in 'remote' fields (default http://<host>:<port>)
  --webhook-retries <n>      Retries after the first failed delivery (default 3)
  --webhook-backoff-ms <n>   Base backoff, doubled per retry (default 500)
  --webhook-timeout-ms <n>   Per-attempt timeout (default 5000)
  --webhook-concurrency <n>  Deliveries in flight per receiver; events of one repo stay ordered (default 1)
  --webhook-events <types>   Comma list of event types to deliver, e.g. pushed (default: all)
  --fork-copy                Forks copy every object (git clone --bare) instead of sharing the source's
                             object store (copy-on-write, the default)
  --http-backend             Serve git through git http-backend (CGI) instead of running
                             upload-pack/receive-pack --stateless-rpc directly (the default)
  --no-fsck                  Do not fsck pushed objects
  --atomic                   Advertise atomic on receive-pack (real Artifacts does not)
  --fork-default-branch-only Forks with default_branch_only copy only that branch (real Artifacts copies every ref)
  --quiet                    No request logging
  -h, --help                 Show this help
`;

export function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '8790' },
      host: { type: 'string', default: '127.0.0.1' },
      data: { type: 'string', default: './.data' },
      account: { type: 'string', default: '0123456789abcdef0123456789abcdef' },
      'api-token': { type: 'string', default: 'local-dev-token' },
      webhook: { type: 'string', multiple: true, default: [] },
      'public-url': { type: 'string' },
      'webhook-retries': { type: 'string', default: '3' },
      'webhook-backoff-ms': { type: 'string', default: '500' },
      'webhook-timeout-ms': { type: 'string', default: '5000' },
      'webhook-concurrency': { type: 'string', default: '1' },
      'webhook-events': { type: 'string' },
      'fork-copy': { type: 'boolean', default: false },
      'http-backend': { type: 'boolean', default: false },
      'no-fsck': { type: 'boolean', default: false },
      atomic: { type: 'boolean', default: false },
      'fork-default-branch-only': { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const intOpt = (name, min) => {
    const n = Number(values[name]);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}`);
    return n;
  };
  for (const w of values.webhook) {
    const u = new URL(w);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`--webhook must be http(s): ${w}`);
  }
  return {
    help: values.help,
    port: intOpt('port', 0),
    host: values.host,
    data: values.data,
    account: values.account,
    apiToken: values['api-token'],
    webhooks: values.webhook,
    publicUrl: values['public-url'],
    webhookRetries: intOpt('webhook-retries', 0),
    webhookBackoffMs: intOpt('webhook-backoff-ms', 0),
    webhookTimeoutMs: intOpt('webhook-timeout-ms', 1),
    webhookConcurrency: intOpt('webhook-concurrency', 1),
    webhookEvents: values['webhook-events'] ? values['webhook-events'].split(',').map((x) => x.trim()).filter(Boolean) : null,
    forkMode: values['fork-copy'] ? 'copy' : 'shared',
    httpBackend: values['http-backend'],
    fsck: !values['no-fsck'],
    atomic: values.atomic,
    forkDefaultBranchOnly: values['fork-default-branch-only'],
    quiet: values.quiet,
  };
}

async function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  const emu = new ArtifactsEmulator(opts);
  try {
    await emu.start();
  } catch (e) {
    process.stderr.write(`failed to start: ${e.message}\n`);
    process.exit(1);
  }
  let signals = 0;
  const shutdown = async (sig) => {
    signals++;
    if (signals > 1) {
      emu.procs.killAll('SIGKILL');
      process.exit(130);
    }
    emu.log(`received ${sig}`);
    await emu.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  const crash = (e) => {
    process.stderr.write(redact(`fatal: ${e?.stack || e}\n`));
    emu.procs.killAll('SIGKILL'); // never leave git children behind
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
