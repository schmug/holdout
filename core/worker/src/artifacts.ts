// Artifacts adapter. The Worker codes against the REAL binding's types (`Artifacts`, `ArtifactsRepo`,
// `ArtifactsError` from @cloudflare/workers-types). Two implementations sit behind artifacts(env):
//
//   real      env.ARTIFACTS: the Workers binding (in local dev a wrangler remote binding, see
//             wrangler.real.jsonc). Wrapped with a repo-name guard (REPO_PREFIX), operation metering
//             and an optional hard cap (MAX_OPS), and retries while a repo is still being created or
//             forked (`*_IN_PROGRESS`: real forks are asynchronous).
//   emulator  ../../emulator/client.mjs over the emulator's REST API, normalized to the binding's
//             documented shapes and error codes (test/conformance.test.mjs runs the same contract
//             against it; docs/real-artifacts.md lists every real-vs-emulator difference).
//
// Never read metadata as properties of a repo handle: a real handle is an RPC stub, and metadata is
// only available through info() (or the create/fork result). Dispose handles (withRepo()).
import { EmulatorArtifacts } from "../../../emulator/client.mjs";
import { ledger, type Env } from "./env";
import { errMsg, log, sleep } from "./lib/util";

// ---------------------------------------------------------------------------------------------
// errors

/** Codes of the real binding (ArtifactsErrorCode) with the REST `errors[].code` numbers from the docs. */
export const REAL_ERROR_CODES: Record<ArtifactsErrorCode, number | null> = {
  INVALID_INPUT: 10100,
  INVALID_REPO_NAME: 10101,
  INVALID_TTL: 10103,
  INVALID_URL: 10104,
  REMOTE_AUTH_REQUIRED: 10106,
  NOT_FOUND: 10200,
  ALREADY_EXISTS: 10201,
  CREATE_IN_PROGRESS: null, // in the binding's types, not in the docs' error table
  IMPORT_IN_PROGRESS: 10302,
  FORK_IN_PROGRESS: 10303,
  INTERNAL_ERROR: 10400,
  UPSTREAM_UNAVAILABLE: 10401,
  MEMORY_LIMIT: 10402,
};

/** Codes only the emulator produces (its REST API has auth; the binding is pre-authorized). */
export type EmulatorOnlyCode = "UNAUTHORIZED" | "FORBIDDEN" | "IMPORT_FAILED";
export type AnyArtifactsCode = ArtifactsErrorCode | EmulatorOnlyCode | "OP_BUDGET_EXCEEDED" | "REPO_NOT_ALLOWED";

const CODE_NAMES = [...Object.keys(REAL_ERROR_CODES), "UNAUTHORIZED", "FORBIDDEN", "IMPORT_FAILED", "OP_BUDGET_EXCEEDED", "REPO_NOT_ALLOWED"] as AnyArtifactsCode[];
const CODE_BY_NUMBER = new Map<number, ArtifactsErrorCode>(
  Object.entries(REAL_ERROR_CODES).filter(([, n]) => n !== null).map(([c, n]) => [n as number, c as ArtifactsErrorCode]),
);

/** Error type the adapter throws (same shape as the binding's ArtifactsError). */
export class HoldoutArtifactsError extends Error {
  override readonly name = "ArtifactsError";
  constructor(
    readonly code: AnyArtifactsCode,
    message: string,
    readonly numericCode: number = (REAL_ERROR_CODES as Record<string, number | null>)[code] ?? 0,
  ) {
    super(message);
  }
}

/**
 * The code of an Artifacts error, however it arrived: `.code` (binding), `.numericCode` (binding,
 * REST numbers), or the message text (an error that crossed an RPC or remote-binding proxy can lose
 * its own properties). Null when it is not recognizably an Artifacts error.
 */
/** Messages the real binding sends without a code (measured 2026-10-03; the in-progress ones are guesses). */
const REAL_MESSAGES: [RegExp, AnyArtifactsCode][] = [
  [/\balready exists\b/i, "ALREADY_EXISTS"],
  [/\binvalid repo name\b/i, "INVALID_REPO_NAME"],
  [/\bnot found\b/i, "NOT_FOUND"],
  [/\binvalid ttl\b/i, "INVALID_TTL"],
  [/\binvalid tokenOrId\b/i, "INVALID_INPUT"],
  [/\bfork\w*\b.*\bin progress\b|\bstill forking\b/i, "FORK_IN_PROGRESS"],
  [/\bimport\w*\b.*\bin progress\b/i, "IMPORT_IN_PROGRESS"],
  [/\bin progress\b/i, "CREATE_IN_PROGRESS"],
];

export function artifactsErrorCode(e: unknown): AnyArtifactsCode | null {
  if (!e || typeof e !== "object") return null;
  const o = e as { code?: unknown; numericCode?: unknown; message?: unknown; name?: unknown };
  if (typeof o.code === "string" && (CODE_NAMES as string[]).includes(o.code)) return o.code as AnyArtifactsCode;
  if (typeof o.numericCode === "number" && CODE_BY_NUMBER.has(o.numericCode)) return CODE_BY_NUMBER.get(o.numericCode)!;
  const msg = typeof o.message === "string" ? o.message : "";
  const named = new RegExp(`\\b(${CODE_NAMES.join("|")})\\b`).exec(msg);
  if (named) return named[1] as AnyArtifactsCode;
  if (o.name === "ArtifactsError" || /artifacts/i.test(msg)) {
    const num = /\b(10[1-4]\d\d)\b/.exec(msg);
    if (num && CODE_BY_NUMBER.has(Number(num[1]))) return CODE_BY_NUMBER.get(Number(num[1]))!;
    // The real remote binding (2026-10-03) keeps only name and message: no .code, no .numericCode.
    for (const [re, c] of REAL_MESSAGES) if (re.test(msg)) return c;
  }
  return null;
}

export function isArtifactsError(e: unknown, code?: string): boolean {
  const c = artifactsErrorCode(e);
  return c !== null && (!code || c === code);
}

const IN_PROGRESS = new Set<AnyArtifactsCode>(["FORK_IN_PROGRESS", "CREATE_IN_PROGRESS", "IMPORT_IN_PROGRESS"]);

// ---------------------------------------------------------------------------------------------
// configuration

export type ArtifactsMode = "real" | "emulator";

export function artifactsMode(env: Env): ArtifactsMode {
  return env.ARTIFACTS ? "real" : "emulator";
}

/** REPO_PREFIX: every repo the Worker touches must start with it ("*" = no restriction). Real mode requires it. */
export function repoPrefix(env: Env): string | null {
  const p = (env.REPO_PREFIX ?? "").trim();
  if (p === "*") return null;
  return p || null;
}

export function checkRepoName(env: Env, name: string): void {
  const p = repoPrefix(env);
  if (artifactsMode(env) === "real" && !p && (env.REPO_PREFIX ?? "").trim() !== "*") {
    throw new HoldoutArtifactsError("REPO_NOT_ALLOWED", "real Artifacts mode needs REPO_PREFIX (a run prefix, or \"*\" for a dedicated namespace)");
  }
  if (p && !name.startsWith(p)) throw new HoldoutArtifactsError("REPO_NOT_ALLOWED", `repo ${name} is outside this run's prefix ${p}`);
}

export function numVar(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : dflt;
}

// ---------------------------------------------------------------------------------------------
// operation metering (an upper bound: every binding call and every git HTTP request counts as one)

export interface OpMeter {
  /** Record `n` operations of `kind`; throws OP_BUDGET_EXCEEDED when the hard cap (MAX_OPS) forbids it. */
  charge(kind: string, n?: number, o?: { cleanup?: boolean }): Promise<void>;
}

/** Meter backed by the LedgerDO (global view, so the cap holds across all Durable Objects). */
export function ledgerMeter(env: Env): OpMeter {
  return {
    async charge(kind, n = 1, o = {}) {
      const r = await ledger(env).chargeOps(kind, n, !!o.cleanup);
      if (!r.ok) throw new HoldoutArtifactsError("OP_BUDGET_EXCEEDED", `Artifacts operation budget exhausted (${r.used}/${r.cap}, ${r.reserve} kept for cleanup): refusing ${kind}`);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// repo handles

export interface ReadyOptions {
  /** total time to wait while the repo is still being created/forked (default 30 s) */
  timeoutMs?: number;
  /** called after each *_IN_PROGRESS answer */
  onWait?: (code: string, attempt: number) => void;
}

/**
 * get() that waits while the repo is still being created, imported or forked. Real forks are
 * asynchronous (the fork exists with status "forking" and get() throws FORK_IN_PROGRESS); the
 * emulator forks synchronously.
 */
export async function getRepoWhenReady(A: Artifacts, name: string, o: ReadyOptions = {}): Promise<ArtifactsRepo> {
  const deadline = Date.now() + (o.timeoutMs ?? 30_000);
  const backoff = [300, 500, 800, 1200, 1600, 2000, 2500];
  for (let i = 0; ; i++) {
    try {
      return await A.get(name);
    } catch (e) {
      const code = artifactsErrorCode(e);
      if (!code || !IN_PROGRESS.has(code) || Date.now() >= deadline) throw e;
      o.onWait?.(code, i + 1);
      await sleep(Math.min(backoff[Math.min(i, backoff.length - 1)], Math.max(0, deadline - Date.now())));
    }
  }
}

/**
 * Retry `fn` while it fails with a *_IN_PROGRESS code (a handle to a fork that is still settling
 * may answer its first calls that way, even when get() already succeeded). Use for idempotent calls.
 */
export async function retryInProgress<T>(fn: () => Promise<T>, o: ReadyOptions = {}): Promise<T> {
  const deadline = Date.now() + (o.timeoutMs ?? 30_000);
  const backoff = [300, 500, 800, 1200, 1600, 2000, 2500];
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = artifactsErrorCode(e);
      if (!code || !IN_PROGRESS.has(code) || Date.now() >= deadline) throw e;
      o.onWait?.(code, i + 1);
      await sleep(Math.min(backoff[Math.min(i, backoff.length - 1)], Math.max(0, deadline - Date.now())));
    }
  }
}

export function disposeRepo(repo: unknown): void {
  try {
    const d = (repo as { [Symbol.dispose]?: () => void } | null)?.[Symbol.dispose];
    if (typeof d === "function") d.call(repo);
  } catch {
    /* already released */
  }
}

/** Run `fn` with a repo handle and release the handle (an RPC stub with the real binding) afterwards. */
export async function withRepo<T>(A: Artifacts, name: string, fn: (repo: ArtifactsRepo) => Promise<T>, o: ReadyOptions & { ready?: boolean } = {}): Promise<T> {
  const repo = o.ready === false ? await A.get(name) : await getRepoWhenReady(A, name, o);
  try {
    return await fn(repo);
  } finally {
    disposeRepo(repo);
  }
}

/** revokeToken() with retries: a token minted moments ago may not be revocable yet on the real service. */
export async function revokeWithRetry(repo: ArtifactsRepo, tokenOrId: string, tries = 3): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (await repo.revokeToken(tokenOrId)) return true;
    if (i < tries - 1) await sleep(300 * (i + 1));
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// the real binding, guarded and metered

class GuardedRepo implements ArtifactsRepo {
  constructor(
    private inner: ArtifactsRepo,
    private env: Env,
    private meter: OpMeter,
    private cleanup: boolean,
  ) {}
  private async op<T>(kind: string, fn: () => Promise<T>): Promise<T> {
    await this.meter.charge(`binding:${kind}`, 1, { cleanup: this.cleanup });
    return fn();
  }
  createToken(scope?: "write" | "read", ttl?: number) {
    return this.op("createToken", () => this.inner.createToken(scope, ttl));
  }
  listTokens() {
    return this.op("listTokens", () => this.inner.listTokens());
  }
  revokeToken(tokenOrId: string) {
    return this.op("revokeToken", () => this.inner.revokeToken(tokenOrId));
  }
  info() {
    return this.op("info", () => this.inner.info());
  }
  readBlob(hash: string) {
    return this.op("readBlob", () => this.inner.readBlob(hash));
  }
  readTree(hash: string) {
    return this.op("readTree", () => this.inner.readTree(hash));
  }
  readCommit(hash: string) {
    return this.op("readCommit", () => this.inner.readCommit(hash));
  }
  readFile(args: { ref: string; path: string }) {
    return this.op("readFile", () => this.inner.readFile(args));
  }
  log(opts?: { ref?: string; limit?: number; offset?: number }) {
    return this.op("log", () => this.inner.log(opts));
  }
  async fork(name: string, opts?: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean }) {
    checkRepoName(this.env, name);
    return this.op("fork", () => this.inner.fork(name, opts));
  }
  [Symbol.dispose](): void {
    disposeRepo(this.inner);
  }
}

class GuardedArtifacts implements Artifacts {
  constructor(
    private inner: Artifacts,
    private env: Env,
    private meter: OpMeter,
    private cleanup = false,
  ) {}
  private async op<T>(kind: string, fn: () => Promise<T>): Promise<T> {
    await this.meter.charge(`binding:${kind}`, 1, { cleanup: this.cleanup });
    return fn();
  }
  async create(name: string, opts?: { readOnly?: boolean; description?: string; setDefaultBranch?: string }) {
    checkRepoName(this.env, name);
    return this.op("create", () => this.inner.create(name, opts));
  }
  async get(name: string): Promise<ArtifactsRepo> {
    checkRepoName(this.env, name);
    const repo = await this.op("get", () => this.inner.get(name));
    return new GuardedRepo(repo, this.env, this.meter, this.cleanup);
  }
  async import(params: Parameters<Artifacts["import"]>[0]) {
    checkRepoName(this.env, params.target.name);
    return this.op("import", () => this.inner.import(params));
  }
  async list(opts?: { limit?: number; cursor?: string }) {
    return this.op("list", () => this.inner.list(opts));
  }
  async delete(name: string) {
    checkRepoName(this.env, name);
    return this.op("delete", () => this.inner.delete(name));
  }
}

// ---------------------------------------------------------------------------------------------
// the emulator client, normalized to the binding's shapes

type EmuError = { name?: string; code?: string; message?: string; status?: number };

function normalizeEmulatorError(e: unknown): unknown {
  const x = e as EmuError;
  if (!x || x.name !== "ArtifactsError" || typeof x.code !== "string") return e;
  const code = (CODE_NAMES as string[]).includes(x.code) ? (x.code as AnyArtifactsCode) : "INTERNAL_ERROR";
  return new HoldoutArtifactsError(code, x.message ?? code);
}

async function emu<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw normalizeEmulatorError(e);
  }
}

async function emuOrNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (artifactsErrorCode(normalizeEmulatorError(e)) === "NOT_FOUND") return null;
    throw normalizeEmulatorError(e);
  }
}

interface EmuCreate { id: string; name: string; description: string | null; defaultBranch: string; remote: string; token: string }

function createResult(r: EmuCreate): ArtifactsCreateRepoResult {
  return { id: r.id, name: r.name, description: r.description ?? null, defaultBranch: r.defaultBranch, remote: r.remote, token: r.token };
}

function repoInfo(r: Record<string, unknown>): ArtifactsRepoInfo {
  return {
    id: String(r.id), name: String(r.name), description: (r.description as string | null) ?? null, defaultBranch: String(r.defaultBranch),
    createdAt: String(r.createdAt), updatedAt: String(r.updatedAt), lastPushAt: (r.lastPushAt as string | null) ?? null,
    source: (r.source as string | null) ?? null, readOnly: !!r.readOnly, remote: String(r.remote),
  };
}

interface EmulatorRepoLike {
  info(): Promise<Record<string, unknown>>;
  createToken(scope?: string, ttl?: number): Promise<ArtifactsCreateTokenResult>;
  listTokens(state?: string): Promise<Record<string, unknown>[]>;
  revokeToken(tokenOrId: string): Promise<boolean>;
  fork(name: string, opts?: Record<string, unknown>): Promise<EmuCreate>;
  log(opts?: Record<string, unknown>): Promise<ArtifactsCommitMetadata[]>;
  readFile(opts: { ref: string; path: string }): Promise<Blob | null>;
  readCommit(hash: string): Promise<ArtifactsCommitMetadata>;
  readTree(hash: string): Promise<{ hash: string; entries: ArtifactsTreeEntry[] }>;
  readBlob(hash: string): Promise<Blob>;
}

/**
 * Commit metadata as the binding returns it: one trailing newline removed from the message (the
 * emulator keeps it) and authoredAt/committedAt in Unix seconds (the emulator sends ISO strings).
 */
function commitMeta(c: ArtifactsCommitMetadata): ArtifactsCommitMetadata {
  if (!c || typeof c !== "object") return c;
  const secs = (v: unknown) => (typeof v === "string" ? Math.floor(Date.parse(v) / 1000) : (v as number));
  const message = typeof c.message === "string" && c.message.endsWith("\n") ? c.message.slice(0, -1) : c.message;
  return { ...c, message, authoredAt: secs(c.authoredAt), committedAt: secs(c.committedAt) };
}

class EmulatorRepoBinding implements ArtifactsRepo {
  constructor(private r: EmulatorRepoLike) {}
  async createToken(scope: "write" | "read" = "write", ttl = 86400): Promise<ArtifactsCreateTokenResult> {
    const t = await emu(() => this.r.createToken(scope, ttl));
    return { id: t.id, plaintext: t.plaintext, scope: t.scope, expiresAt: t.expiresAt };
  }
  async listTokens(): Promise<ArtifactsTokenListResult> {
    // the emulator lists active tokens by default; the binding returns every token with its state
    const all = await emu(() => this.r.listTokens("all"));
    const tokens = all.map((t) => ({ id: String(t.id), scope: t.scope as "read" | "write", state: t.state as "active" | "expired" | "revoked", createdAt: String(t.createdAt), expiresAt: String(t.expiresAt) }));
    return { tokens, total: tokens.length };
  }
  revokeToken(tokenOrId: string): Promise<boolean> {
    if (!tokenOrId) return Promise.reject(new HoldoutArtifactsError("INVALID_INPUT", "tokenOrId is required"));
    return emu(() => this.r.revokeToken(tokenOrId));
  }
  async info(): Promise<ArtifactsRepoInfo> {
    return repoInfo(await emu(() => this.r.info()));
  }
  readBlob(hash: string): Promise<Blob | null> {
    return emuOrNull(() => this.r.readBlob(hash));
  }
  async readTree(hash: string): Promise<ArtifactsTreeEntry[] | null> {
    const t = await emuOrNull(() => this.r.readTree(hash));
    return t ? t.entries : null;
  }
  async readCommit(hash: string): Promise<ArtifactsCommitMetadata | null> {
    const c = await emuOrNull(() => this.r.readCommit(hash));
    return c ? commitMeta(c) : null;
  }
  readFile(args: { ref: string; path: string }): Promise<Blob | null> {
    if (!args?.ref || !args?.path) return Promise.reject(new HoldoutArtifactsError("INVALID_INPUT", "ref and path are required"));
    return emu(() => this.r.readFile(args));
  }
  async log(opts?: { ref?: string; limit?: number; offset?: number }): Promise<ArtifactsCommitMetadata[]> {
    // the binding returns [] for a ref it cannot resolve; the emulator answers NOT_FOUND
    return ((await emuOrNull(() => this.r.log(opts ?? {}))) ?? []).map(commitMeta);
  }
  async fork(name: string, opts?: { description?: string; readOnly?: boolean; defaultBranchOnly?: boolean }): Promise<ArtifactsCreateRepoResult> {
    return createResult(await emu(() => this.r.fork(name, opts ?? {})));
  }
  [Symbol.dispose](): void {}
}

interface EmulatorClientLike {
  create(name: string, opts?: Record<string, unknown>): Promise<EmuCreate>;
  get(name: string): Promise<EmulatorRepoLike>;
  import(params: Record<string, unknown>): Promise<EmuCreate>;
  list(opts?: Record<string, unknown>): Promise<{ repos: Record<string, unknown>[]; total: number; cursor: string | null }>;
  delete(name: string): Promise<boolean>;
}

/** The emulator client wrapped into the binding's interface (exported for the conformance test). */
export class EmulatorBinding implements Artifacts {
  constructor(private c: EmulatorClientLike) {}
  async create(name: string, opts?: { readOnly?: boolean; description?: string; setDefaultBranch?: string }) {
    return createResult(await emu(() => this.c.create(name, opts ?? {})));
  }
  async get(name: string): Promise<ArtifactsRepo> {
    return new EmulatorRepoBinding(await emu(() => this.c.get(name)));
  }
  async import(params: Parameters<Artifacts["import"]>[0]) {
    return createResult(await emu(() => this.c.import(params as unknown as Record<string, unknown>)));
  }
  async list(opts?: { limit?: number; cursor?: string }): Promise<ArtifactsRepoListResult> {
    const r = await emu(() => this.c.list(opts ?? {}));
    const repos = r.repos.map((x) => {
      const { remote: _remote, ...rest } = repoInfo({ ...x, remote: "" });
      return rest;
    });
    return { repos, total: r.total, ...(r.cursor ? { cursor: r.cursor } : {}) };
  }
  delete(name: string): Promise<boolean> {
    return emu(() => this.c.delete(name));
  }
}

// ---------------------------------------------------------------------------------------------
// factory

const emulatorCache = new Map<string, Artifacts>();
const NOOP_METER: OpMeter = { charge: async () => {} };

export function artifacts(env: Env, o: { cleanup?: boolean; meter?: OpMeter } = {}): Artifacts {
  const meter = o.meter ?? (env.LEDGER ? ledgerMeter(env) : NOOP_METER);
  if (env.ARTIFACTS) return new GuardedArtifacts(env.ARTIFACTS, env, meter, !!o.cleanup);
  const key = `${env.EMULATOR_URL}|${env.ACCOUNT_ID}|${env.NAMESPACE}`;
  let base = emulatorCache.get(key);
  if (!base) {
    base = new EmulatorBinding(
      new EmulatorArtifacts({
        baseUrl: env.EMULATOR_URL,
        accountId: env.ACCOUNT_ID,
        namespace: env.NAMESPACE,
        apiToken: env.ARTIFACTS_API_TOKEN ?? "local-dev-token",
      }) as unknown as EmulatorClientLike,
    );
    emulatorCache.set(key, base);
  }
  // Same guard and meter in emulator mode, so op counts measured offline match a real run.
  return new GuardedArtifacts(base, env, meter, !!o.cleanup);
}

// ---------------------------------------------------------------------------------------------
// git remotes

const REAL_ORIGIN_RE = /^https:\/\/[0-9a-f]{32}\.artifacts\.cloudflare\.net$/;

/** Origin of the git smart-HTTP server for this namespace (scheme://host[:port], no path). */
export function gitOrigin(env: Env): string {
  if (env.ARTIFACTS_GIT_ORIGIN) return env.ARTIFACTS_GIT_ORIGIN.replace(/\/+$/, "");
  if (artifactsMode(env) === "real") return `https://${env.ACCOUNT_ID}.artifacts.cloudflare.net`;
  return env.EMULATOR_URL.replace(/\/+$/, "");
}

/** Git smart-HTTP URL of a repo in the bound namespace. Real: https://<account>.artifacts.cloudflare.net/git/<ns>/<repo>.git */
export function gitUrl(env: Env, repo: string): string {
  return `${gitOrigin(env)}/git/${env.NAMESPACE}/${repo}.git`;
}

/**
 * Tokens may only travel to this namespace's git origin. Real mode also requires the documented
 * https://<32 hex>.artifacts.cloudflare.net shape (an unexpected remote from the service stops us
 * before a token is sent anywhere else).
 */
export function assertGitOrigin(env: Env, url: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("git remote is not a valid URL");
  }
  if (u.username || u.password) throw new Error("git remote must not carry credentials");
  const origin = gitOrigin(env);
  if (u.origin !== origin) throw new Error(`git remote origin ${u.origin} is not this namespace's Artifacts origin ${origin}`);
  if (artifactsMode(env) === "real" && !env.ARTIFACTS_GIT_ORIGIN && !REAL_ORIGIN_RE.test(u.origin)) {
    throw new Error(`git remote origin ${u.origin} does not look like https://<account id>.artifacts.cloudflare.net`);
  }
}

/** The remote a create/fork result reports, checked against the expected one (logged, never fatal: the binding is authoritative). */
export function checkedRemote(env: Env, repo: string, reported: string | undefined): string {
  const expected = gitUrl(env, repo);
  if (!reported) return expected;
  if (reported.replace(/\.git$/, "") !== expected.replace(/\.git$/, "")) {
    log("artifacts", `remote for ${repo} differs from the expected form: ${reported} (expected ${expected})`);
  }
  assertGitOrigin(env, reported);
  return reported;
}

// ---------------------------------------------------------------------------------------------
// the Worker's own short-lived tokens

/**
 * Short-lived repo tokens held by the Worker itself (integrator write tokens, evaluator read
 * tokens). Values stay in memory only, are never logged, and are refreshed before expiry.
 * Revocation uses the plaintext (works even when a fresh token id is not revocable yet).
 */
export class TokenCache {
  private tokens = new Map<string, { plaintext: string; id: string; expiresAt: number }>();
  constructor(private env: Env, private meter?: OpMeter) {}

  async get(repo: string, scope: "read" | "write", ttlSec = 3600): Promise<string> {
    const key = `${repo}|${scope}`;
    const hit = this.tokens.get(key);
    if (hit && hit.expiresAt - Date.now() > 120_000) return hit.plaintext;
    const t = await withRepo(artifacts(this.env, { meter: this.meter }), repo, (r) => r.createToken(scope, ttlSec));
    this.tokens.set(key, { plaintext: t.plaintext, id: t.id, expiresAt: Date.parse(t.expiresAt) || Date.now() + ttlSec * 1000 });
    return t.plaintext;
  }

  /** Revoke and forget a cached token (used for per-attempt read tokens). */
  async drop(repo: string, scope: "read" | "write"): Promise<void> {
    const key = `${repo}|${scope}`;
    const hit = this.tokens.get(key);
    if (!hit) return;
    this.tokens.delete(key);
    try {
      await withRepo(artifacts(this.env), repo, (r) => r.revokeToken(hit.plaintext), { ready: false });
    } catch (e) {
      if (!isArtifactsError(e, "NOT_FOUND")) log("artifacts", `revoking a cached ${scope} token for ${repo} failed: ${errMsg(e)}`);
    }
  }

  /** Revoke every cached token (cleanup). */
  async dropAll(): Promise<number> {
    let n = 0;
    for (const key of [...this.tokens.keys()]) {
      const [repo, scope] = key.split("|");
      await this.drop(repo, scope as "read" | "write");
      n++;
    }
    return n;
  }
}
