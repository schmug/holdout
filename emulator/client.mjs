// client.mjs: an Artifacts Workers-binding look-alike that talks to the local
// emulator's REST API. Fetch-only (no node: imports), so it runs in workerd and Node.
//
//   import { EmulatorArtifacts } from './client.mjs';
//   const artifacts = new EmulatorArtifacts({
//     baseUrl: 'http://127.0.0.1:8790',
//     accountId: '0123456789abcdef0123456789abcdef',
//     namespace: 'default',
//     apiToken: 'local-dev-token',
//   });
//   const { remote, token } = await artifacts.create('my-repo');
//   const repo = await artifacts.get('my-repo');
//   const readToken = await repo.createToken('read', 3600);
//
// Field names follow the binding (camelCase); the REST API's snake_case is mapped.

const TOKEN_ID_SALT = 'artifacts-emulator/token-id/v1:';
const DISPOSE = typeof Symbol.dispose === 'symbol' ? Symbol.dispose : Symbol.for('Symbol.dispose');

// Emulator REST numeric error codes -> binding error codes.
const CODE_MAP = {
  10000: 'UNAUTHORIZED',
  9109: 'FORBIDDEN',
  10001: 'INVALID_INPUT',
  10002: 'INVALID_REPO_NAME',
  10003: 'INVALID_TTL',
  10004: 'NOT_FOUND',
  10005: 'ALREADY_EXISTS',
  10006: 'FORBIDDEN',
  10007: 'IMPORT_FAILED',
  10405: 'INVALID_INPUT',
  10500: 'INTERNAL_ERROR',
  7000: 'INTERNAL_ERROR',
};

const STATUS_MAP = { 400: 'INVALID_INPUT', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'ALREADY_EXISTS' };

export class ArtifactsError extends Error {
  constructor(code, message, { status, errors, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ArtifactsError';
    this.code = code;
    if (status !== undefined) this.status = status;
    if (errors !== undefined) this.errors = errors;
  }
}

function toArtifactsError(status, envelope) {
  const errors = Array.isArray(envelope?.errors) ? envelope.errors : [];
  const first = errors[0];
  let code = (first && CODE_MAP[first.code]) || STATUS_MAP[status] || 'INTERNAL_ERROR';
  if (first?.code === 7000) code = 'INTERNAL_ERROR';
  let message = first?.message || `HTTP ${status}`;
  if (first?.code === 7000) message += ' (no such emulator route; check baseUrl/accountId)';
  return new ArtifactsError(code, message, { status, errors });
}

function camelKey(k) {
  return k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

function camelize(v) {
  if (Array.isArray(v)) return v.map(camelize);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[camelKey(k)] = camelize(val);
    return out;
  }
  return v;
}

function dropUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

/** Same derivation as server.mjs deriveTokenId (emulator-only; real ids are opaque). */
export async function deriveTokenId(secret) {
  const data = new TextEncoder().encode(TOKEN_ID_SALT + secret);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  let n = 0n;
  for (let i = 0; i < 16; i++) n = (n << 8n) | BigInt(d[i]);
  return (n % 36n ** 16n).toString(36).padStart(16, '0');
}

/** Splits a plaintext token "art_v1_<hex>?expires=<unix>" into its parts. */
export function parseToken(plaintext) {
  const m = /^(art_v1_[0-9a-f]{40})(?:\?expires=(\d+))?$/.exec(String(plaintext));
  if (!m) return null;
  return { secret: m[1], expiresAt: m[2] ? Number(m[2]) : null };
}

const MIME_BY_EXT = {
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  json: 'application/json', jsonl: 'application/jsonl', map: 'application/json',
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', jsx: 'text/javascript',
  ts: 'text/typescript', mts: 'text/typescript', cts: 'text/typescript', tsx: 'text/typescript',
  html: 'text/html', htm: 'text/html', css: 'text/css', csv: 'text/csv', tsv: 'text/tab-separated-values',
  xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml',
  sh: 'text/x-shellscript', py: 'text/x-python', rb: 'text/x-ruby', rs: 'text/x-rust', go: 'text/x-go',
  c: 'text/x-c', h: 'text/x-c', cc: 'text/x-c++', cpp: 'text/x-c++', hpp: 'text/x-c++', java: 'text/x-java',
  kt: 'text/x-kotlin', swift: 'text/x-swift', sql: 'application/sql', zig: 'text/x-zig',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', pdf: 'application/pdf', wasm: 'application/wasm',
  zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip', tar: 'application/x-tar',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', woff: 'font/woff', woff2: 'font/woff2',
};
const TEXT_BASENAMES = new Set(['readme', 'license', 'licence', 'copying', 'makefile', 'dockerfile', 'changelog', 'authors', 'notice', '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.env']);

function looksLikeUtf8Text(bytes) {
  const sample = bytes.subarray(0, 8192);
  if (sample.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.length < bytes.length ? sample.subarray(0, Math.max(0, sample.length - 4)) : sample);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort MIME type for a repo path (plus content sniffing for unknown names). */
export function guessMimeType(path, bytes) {
  const base = String(path).split('/').pop().toLowerCase();
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  let type = MIME_BY_EXT[ext];
  if (!type && (TEXT_BASENAMES.has(base) || TEXT_BASENAMES.has(dot > 0 ? base.slice(0, dot) : base))) type = 'text/plain';
  if (!type) type = bytes && looksLikeUtf8Text(bytes) ? 'text/plain' : 'application/octet-stream';
  if (type.startsWith('text/')) type += ';charset=utf-8';
  return type;
}

class RestTransport {
  constructor({ baseUrl, accountId, namespace, apiToken, fetch: fetchImpl }) {
    if (!baseUrl) throw new ArtifactsError('INVALID_INPUT', 'baseUrl is required');
    if (!accountId) throw new ArtifactsError('INVALID_INPUT', 'accountId is required');
    if (!namespace) throw new ArtifactsError('INVALID_INPUT', 'namespace is required');
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.accountId = accountId;
    this.namespace = namespace;
    this.apiToken = apiToken ?? 'local-dev-token';
    this.fetchImpl = fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.prefix = `${this.baseUrl}/client/v4/accounts/${encodeURIComponent(accountId)}/artifacts/namespaces/${encodeURIComponent(namespace)}`;
  }

  async request(method, path, { query, body, raw = false } = {}) {
    const url = new URL(this.prefix + path);
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const headers = { authorization: `Bearer ${this.apiToken}`, accept: 'application/json' };
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await this.fetchImpl(url.toString(), { method, headers, body: payload });
    } catch (e) {
      throw new ArtifactsError('INTERNAL_ERROR', `request to Artifacts emulator failed: ${e?.message || e}`, { cause: e });
    }
    if (raw && res.ok) return res;
    const ct = res.headers.get('content-type') || '';
    let envelope = null;
    if (ct.includes('application/json')) {
      try {
        envelope = await res.json();
      } catch {
        envelope = null;
      }
    } else {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    }
    if (!res.ok || !envelope || envelope.success === false) throw toArtifactsError(res.status, envelope);
    return envelope;
  }
}

function createResult(r) {
  const out = {
    id: r.id,
    name: r.name,
    description: r.description,
    defaultBranch: r.default_branch,
    remote: r.remote,
    token: r.token,
  };
  if (r.objects !== undefined) out.objects = r.objects;
  return out;
}

function tokenResult(t) {
  return { id: t.id, plaintext: t.plaintext, scope: t.scope, expiresAt: t.expires_at };
}

export class EmulatorArtifacts {
  /**
   * @param {{baseUrl: string, accountId: string, namespace: string, apiToken?: string, fetch?: typeof fetch}} opts
   */
  constructor(opts = {}) {
    this._t = new RestTransport(opts);
  }

  get namespace() {
    return this._t.namespace;
  }

  /** create(name, {description, readOnly, setDefaultBranch}) -> {id, name, description, defaultBranch, remote, token} */
  async create(name, opts = {}) {
    const env = await this._t.request('POST', '/repos', {
      body: dropUndefined({
        name,
        description: opts.description,
        read_only: opts.readOnly,
        default_branch: opts.setDefaultBranch ?? opts.defaultBranch,
      }),
    });
    return createResult(env.result);
  }

  /** get(name) -> EmulatorRepo (throws ArtifactsError NOT_FOUND if the repo does not exist) */
  async get(name) {
    const env = await this._t.request('GET', `/repos/${encodeURIComponent(name)}`);
    return new EmulatorRepo(this._t, env.result);
  }

  /** import({source: {url, branch, depth}, target: {name, opts}}) -> like create() */
  async import({ source = {}, target = {} } = {}) {
    if (!target.name) throw new ArtifactsError('INVALID_INPUT', 'target.name is required');
    const o = target.opts || {};
    const env = await this._t.request('POST', `/repos/${encodeURIComponent(target.name)}/import`, {
      body: dropUndefined({
        url: source.url,
        branch: source.branch,
        depth: source.depth,
        description: o.description,
        read_only: o.readOnly,
        default_branch: o.setDefaultBranch ?? o.defaultBranch,
      }),
    });
    return createResult(env.result);
  }

  /** list({limit, cursor}) -> {repos, total, cursor} */
  async list({ limit, cursor } = {}) {
    const env = await this._t.request('GET', '/repos', { query: { limit, cursor } });
    return {
      repos: camelize(env.result),
      total: env.result_info?.total_count ?? env.result.length,
      cursor: env.result_info?.cursor ?? null,
    };
  }

  /** delete(name) -> true if deleted, false if it did not exist */
  async delete(name) {
    try {
      await this._t.request('DELETE', `/repos/${encodeURIComponent(name)}`);
      return true;
    } catch (e) {
      if (e instanceof ArtifactsError && e.code === 'NOT_FOUND') return false;
      throw e;
    }
  }
}

export class EmulatorRepo {
  constructor(transport, info) {
    this._t = transport;
    this.name = info.name;
    this.id = info.id;
    this._info = camelize(info);
  }

  get remote() {
    return this._info.remote;
  }

  get defaultBranch() {
    return this._info.defaultBranch;
  }

  _path(suffix = '') {
    return `/repos/${encodeURIComponent(this.name)}${suffix}`;
  }

  /** info() -> {id, name, description, defaultBranch, createdAt, updatedAt, lastPushAt, source, readOnly, remote} */
  async info() {
    const env = await this._t.request('GET', this._path());
    this._info = camelize(env.result);
    return this._info;
  }

  /** createToken(scope = 'write', ttl = 86400) -> {id, plaintext, scope, expiresAt} */
  async createToken(scope = 'write', ttl = 86400) {
    const env = await this._t.request('POST', '/tokens', { body: { repo: this.name, scope, ttl } });
    return tokenResult(env.result);
  }

  /** listTokens(state = 'active' | 'expired' | 'revoked' | 'all') -> [{id, scope, state, createdAt, expiresAt, revokedAt}] */
  async listTokens(state) {
    const s = typeof state === 'object' && state !== null ? state.state : state;
    const env = await this._t.request('GET', this._path('/tokens'), { query: { state: s } });
    return camelize(env.result);
  }

  /** revokeToken(tokenOrId) -> true if revoked (or already revoked), false if unknown */
  async revokeToken(tokenOrId) {
    const parsed = parseToken(tokenOrId);
    const id = parsed ? await deriveTokenId(parsed.secret) : String(tokenOrId);
    try {
      await this._t.request('DELETE', `/tokens/${encodeURIComponent(id)}`, { query: { repo: this.name } });
      return true;
    } catch (e) {
      if (e instanceof ArtifactsError && e.code === 'NOT_FOUND') return false;
      throw e;
    }
  }

  /** fork(name, {description, readOnly, defaultBranchOnly = true}) -> like create() plus objects */
  async fork(name, opts = {}) {
    const env = await this._t.request('POST', this._path('/fork'), {
      body: dropUndefined({
        name,
        description: opts.description,
        read_only: opts.readOnly,
        default_branch_only: opts.defaultBranchOnly,
      }),
    });
    return createResult(env.result);
  }

  /** log({ref, limit, offset}) -> [{hash, treeHash, message, author, committer, parents, authoredAt, committedAt}] (first-parent, newest first) */
  async log({ ref, limit, offset } = {}) {
    const env = await this._t.request('GET', this._path('/log'), { query: { ref, limit, offset } });
    return env.result;
  }

  /** readFile({ref, path}) -> Blob | null */
  async readFile({ ref, path } = {}) {
    if (!path) throw new ArtifactsError('INVALID_INPUT', 'path is required');
    let res;
    try {
      res = await this._t.request('GET', this._path('/file'), { query: { ref, path }, raw: true });
    } catch (e) {
      if (e instanceof ArtifactsError && e.code === 'NOT_FOUND') return null;
      throw e;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    return new Blob([bytes], { type: guessMimeType(path, bytes) });
  }

  /** readCommit(hash) -> {hash, treeHash, message, author, committer, parents, authoredAt, committedAt} */
  async readCommit(hash) {
    const env = await this._t.request('GET', this._path(`/commit/${encodeURIComponent(hash)}`));
    return env.result;
  }

  /** readTree(hash) -> {hash, entries: [{name, mode, hash, type: tree|blob|symlink|gitlink|exec}]} (commit hashes resolve to their tree) */
  async readTree(hash) {
    const env = await this._t.request('GET', this._path(`/tree/${encodeURIComponent(hash)}`));
    return env.result;
  }

  /** readBlob(hash) -> Blob (application/octet-stream) */
  async readBlob(hash) {
    const res = await this._t.request('GET', this._path(`/blob/${encodeURIComponent(hash)}`), { raw: true });
    return new Blob([new Uint8Array(await res.arrayBuffer())], { type: 'application/octet-stream' });
  }

  [DISPOSE]() {}
}
