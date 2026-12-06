// Tiny HTTP client for the holdout Worker API, as used by scripted agents (they identify themselves
// with X-Agent-Id; the Worker then serves the agent-facing, redacted views).

export class HoldoutClient {
  constructor(base, { agentId = null, timeoutMs = 30_000 } = {}) {
    this.base = String(base).replace(/\/+$/, '');
    this.agentId = agentId;
    this.timeoutMs = timeoutMs;
    /** attempt id -> attempt secret from the claim (REVIEW S6): sent as X-Attempt-Secret, never logged */
    this.secrets = new Map();
  }

  /** Use an attempt claimed through another client (the claim response's attemptSecret). */
  rememberAttempt(attemptId, secret) {
    if (attemptId && secret) this.secrets.set(attemptId, secret);
  }

  async call(method, path, body, { allow = [], timeoutMs = this.timeoutMs, headers: extra = {} } = {}) {
    const headers = { accept: 'application/json', ...extra };
    if (this.agentId) headers['x-agent-id'] = this.agentId;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    const out = { status: res.status, body: json, retryAfter: Number(res.headers.get('retry-after') ?? 0) || null };
    if (!res.ok && !allow.includes(res.status)) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${json?.error ?? text.slice(0, 200)}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return out;
  }

  listIntents(project, status = 'open') {
    return this.call('GET', `/intents?project=${encodeURIComponent(project)}${status ? `&status=${status}` : ''}`).then((r) => r.body.intents);
  }
  intent(id) {
    return this.call('GET', `/intents/${id}`).then((r) => r.body);
  }
  claim(intentId, { agentId, model, keyId }) {
    // A claim forks the trunk; real forks are asynchronous and can take seconds, so wait longer
    // than for other calls (a claim that times out here would leave an attempt the agent never got).
    return this.call('POST', `/intents/${intentId}/claim`, { agentId, model, keyId }, { allow: [403, 409, 429, 503], timeoutMs: Math.max(this.timeoutMs, 120_000) }).then((r) => {
      if (r.status === 200) this.rememberAttempt(r.body?.attemptId, r.body?.attemptSecret);
      return r;
    });
  }
  attemptHeaders(id) {
    const secret = this.secrets.get(id);
    return secret ? { 'x-attempt-secret': secret } : {};
  }
  attempt(id) {
    return this.call('GET', `/attempts/${id}`, undefined, { headers: this.attemptHeaders(id) }).then((r) => r.body);
  }
  /** Push receipt: the Worker verifies `commit` against the fork's refs (ls-refs) before evaluating. */
  pushed(attemptId, commit, pushedAt = Date.now()) {
    return this.call('POST', `/attempts/${attemptId}/pushed`, { commit, pushedAt }, { allow: [400, 404, 409, 503], timeoutMs: Math.max(this.timeoutMs, 60_000), headers: this.attemptHeaders(attemptId) });
  }
  trunk(project) {
    return this.call('GET', `/trunk/${project}`).then((r) => r.body);
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send a push receipt, retrying briefly while the fork's refs do not show the push yet (409 with
 * Retry-After) or the Worker is busy (503). Returns the last response.
 */
export async function sendReceipt(client, attemptId, commit, { pushedAt = Date.now(), tries = 4 } = {}) {
  let r = null;
  for (let i = 0; i < tries; i++) {
    r = await client.pushed(attemptId, commit, pushedAt).catch((e) => ({ status: 0, body: { error: String(e?.message ?? e) } }));
    const retryable = r.status === 503 || r.status === 0 || (r.status === 409 && r.body?.verified === false && !r.body?.tip);
    if (!retryable) return r;
    await sleep(Math.max(250, (r.retryAfter ?? 0.5) * 1000) * (i + 1));
  }
  return r;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Check a fork remote before any token is sent to it: a valid URL without credentials, https (http
 * only on loopback, i.e. the emulator), and, when HOLDOUT_ARTIFACTS_ORIGIN (or `origin`) is set, exactly
 * that origin (https://<account id>.artifacts.cloudflare.net for real Artifacts).
 */
export function checkRemote(remote, { origin = process.env.HOLDOUT_ARTIFACTS_ORIGIN } = {}) {
  let u;
  try {
    u = new URL(remote);
  } catch {
    throw new Error('claim returned a remote that is not a URL');
  }
  if (u.username || u.password) throw new Error('claim returned a remote with credentials in it');
  if (origin && u.origin !== origin.replace(/\/+$/, '')) throw new Error(`remote origin ${u.origin} is not the expected Artifacts origin ${origin}`);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) throw new Error(`refusing to send a token over ${u.protocol} to ${u.host}`);
  return u;
}

/**
 * git environment entries that send `Authorization: Bearer <token>` to the remote's origin only
 * (http.<origin>/.extraHeader through GIT_CONFIG_COUNT: never in argv, a URL or a config file).
 */
export function scopedBearerEnv(remote, token, base = {}) {
  const u = checkRemote(remote);
  const n = Number.parseInt(base.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  return {
    ...base,
    [`GIT_CONFIG_KEY_${n}`]: `http.${u.origin}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Bearer ${token}`,
    GIT_CONFIG_COUNT: String(n + 1),
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** Pass an HTTP(S) proxy and CA settings through to git (real Artifacts from a network that needs them). */
export function withNetworkEnv(gitEnv) {
  const out = { ...gitEnv };
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'GIT_SSL_CAINFO', 'SSL_CERT_FILE']) {
    if (process.env[k] && out[k] === undefined) out[k] = process.env[k];
  }
  return out;
}

/** Poll an attempt until it is decided (not claimed/pushed/evaluating). */
export async function waitForVerdict(client, attemptId, { timeoutMs = 120_000, intervalMs = 150 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const a = await client.attempt(attemptId);
    if (!['claimed', 'pushed', 'evaluating', 'passed'].includes(a.status)) return a;
    if (Date.now() - t0 > timeoutMs) return { ...a, timedOut: true };
    await sleep(intervalMs);
  }
}
