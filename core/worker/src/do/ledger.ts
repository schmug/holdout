// LedgerDO (one per deployment, SQLite): who landed what, on whose authority.
//
//   landings    every commit the trunk integrator wrote (live | verified | evicted | revoked)
//   principals  agents, models and keys with a trust score and revocation state
//   crl         the certificate-revocation-list for code: revoked principals
//   renames     symbol renames from landed recipes (re-derive follows them)
//   tokens      every Artifacts token handed to an agent (id only, never the value)
//   intents     a denormalized index of intents for listing and the dashboard
//   revocations the report of each revocation (blast radius, timings, outcomes)
//   issues      non-executable work items with atomic claims (docs/issues.md); issue_events is their log
import { DurableObject } from "cloudflare:workers";
import { radar, type Env } from "../env";
import { errMsg, log } from "../lib/util";

export type LandingStatus = "live" | "verified" | "evicted" | "revoked";

export interface Landing {
  commit: string;
  seq: number;
  project: string;
  intent: string;
  intentTitle: string;
  attempt: string;
  agent: string;
  model: string;
  key: string;
  recipeHash: string;
  recipeKind: string;
  evidenceHash: string;
  evidence: Record<string, unknown> | null;
  base: string;
  rederivedFrom: string | null;
  rebuiltFrom: string | null;
  files: string[];
  liveAt: number | null;
  verifiedAt: number | null;
  status: LandingStatus;
  statusReason: string | null;
  replacedBy: string | null;
  revertedBy: string | null;
  crlId: string | null;
  kind: string;
}

export interface Principal {
  id: string;
  kind: string;
  trust: number;
  revokedAt: number | null;
  reason: string | null;
  crlId: string | null;
  wins: number;
  rejections: number;
  overfits: number;
}

export interface CrlEntry {
  id: string;
  principal: string;
  reason: string;
  createdAt: number;
}

type Row = Record<string, SqlStorageValue>;

const INITIAL_TRUST = 0.6;

export type IssueStatus = "open" | "claimed" | "closed";

export interface Issue {
  id: string;
  project: string;
  title: string;
  body: string;
  status: IssueStatus;
  labels: string[];
  claimedBy: string | null;
  claimExpiresAt: number | null;
  intentId: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  closedReason: string | null;
}

export interface IssueEvent {
  seq: number;
  issueId: string;
  ts: number;
  actor: string;
  type: string;
  data: Record<string, unknown>;
}

/** Status-coded result of an issue write (the Worker turns it into an HTTP reply). */
export type IssueResult = { status: 200 | 201; issue: Issue } | { status: 403 | 404 | 409; error: string; issue?: Issue };

export const ISSUE_EXPORT_FORMAT = "holdout.issues/v1";

function toIssue(r: Row): Issue {
  return {
    id: String(r.id),
    project: String(r.project),
    title: String(r.title),
    body: String(r.body ?? ""),
    status: String(r.status) as IssueStatus,
    labels: JSON.parse(String(r.labels ?? "[]")),
    claimedBy: (r.claimed_by as string | null) ?? null,
    claimExpiresAt: (r.claim_expires_at as number | null) ?? null,
    intentId: (r.intent_id as string | null) ?? null,
    createdBy: String(r.created_by),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    closedReason: (r.closed_reason as string | null) ?? null,
  };
}

function toIssueEvent(r: Row): IssueEvent {
  return { seq: Number(r.seq), issueId: String(r.issue_id), ts: Number(r.ts), actor: String(r.actor), type: String(r.type), data: JSON.parse(String(r.data ?? "{}")) };
}

function kindOf(principal: string): string {
  const i = principal.indexOf(":");
  return i > 0 ? principal.slice(0, i) : "unknown";
}

function toLanding(r: Row): Landing {
  return {
    commit: String(r.commit_oid),
    seq: Number(r.seq),
    project: String(r.project),
    intent: String(r.intent),
    intentTitle: String(r.intent_title ?? ""),
    attempt: String(r.attempt),
    agent: String(r.agent),
    model: String(r.model),
    key: String(r.key),
    recipeHash: String(r.recipe_hash ?? ""),
    recipeKind: String(r.recipe_kind ?? ""),
    evidenceHash: String(r.evidence_hash ?? ""),
    evidence: r.evidence ? JSON.parse(String(r.evidence)) : null,
    base: String(r.base ?? ""),
    rederivedFrom: (r.rederived_from as string | null) ?? null,
    rebuiltFrom: (r.rebuilt_from as string | null) ?? null,
    files: r.files ? JSON.parse(String(r.files)) : [],
    liveAt: (r.live_at as number | null) ?? null,
    verifiedAt: (r.verified_at as number | null) ?? null,
    status: String(r.status) as LandingStatus,
    statusReason: (r.status_reason as string | null) ?? null,
    replacedBy: (r.replaced_by as string | null) ?? null,
    revertedBy: (r.reverted_by as string | null) ?? null,
    crlId: (r.crl_id as string | null) ?? null,
    kind: String(r.kind ?? "landing"),
  };
}

function toPrincipal(r: Row): Principal {
  return {
    id: String(r.id),
    kind: String(r.kind),
    trust: Number(r.trust),
    revokedAt: (r.revoked_at as number | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    crlId: (r.crl_id as string | null) ?? null,
    wins: Number(r.wins ?? 0),
    rejections: Number(r.rejections ?? 0),
    overfits: Number(r.overfits ?? 0),
  };
}

export class LedgerDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    const ddl = [
      `CREATE TABLE IF NOT EXISTS landings (
        commit_oid TEXT PRIMARY KEY, seq INTEGER NOT NULL, project TEXT NOT NULL, intent TEXT NOT NULL,
        intent_title TEXT, attempt TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, key TEXT NOT NULL,
        recipe_hash TEXT, recipe_kind TEXT, evidence_hash TEXT, evidence TEXT, base TEXT,
        rederived_from TEXT, rebuilt_from TEXT, files TEXT, live_at INTEGER, verified_at INTEGER,
        status TEXT NOT NULL, status_reason TEXT, replaced_by TEXT, reverted_by TEXT, crl_id TEXT, kind TEXT)`,
      `CREATE INDEX IF NOT EXISTS landings_project ON landings(project, seq)`,
      `CREATE TABLE IF NOT EXISTS principals (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, trust REAL NOT NULL, revoked_at INTEGER, reason TEXT, crl_id TEXT,
        wins INTEGER NOT NULL DEFAULT 0, rejections INTEGER NOT NULL DEFAULT 0, overfits INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS crl (id TEXT PRIMARY KEY, principal TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS renames (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, from_symbol TEXT NOT NULL, to_symbol TEXT NOT NULL, commit_oid TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS tokens (
        token_id TEXT PRIMARY KEY, attempt TEXT, intent TEXT, project TEXT, agent TEXT, model TEXT, key TEXT,
        repo TEXT, scope TEXT, expires_at INTEGER, revoked_at INTEGER, revoke_reason TEXT)`,
      `CREATE TABLE IF NOT EXISTS intents (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, key TEXT, title TEXT, status TEXT, created_at INTEGER, updated_at INTEGER, summary TEXT)`,
      `CREATE TABLE IF NOT EXISTS revocations (id TEXT PRIMARY KEY, project TEXT, report TEXT, updated_at INTEGER)`,
      `CREATE TABLE IF NOT EXISTS projects (name TEXT PRIMARY KEY, created_at INTEGER, info TEXT)`,
      `CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
      // Artifacts operation meter (upper bound: every binding call and git HTTP request) and the
      // cleanup ledger: every repo name is recorded here before the Worker creates it.
      `CREATE TABLE IF NOT EXISTS ops (kind TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, refused INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS repos (name TEXT PRIMARY KEY, kind TEXT, project TEXT, recorded_at INTEGER NOT NULL, deleted_at INTEGER)`,
      // Issues (docs/issues.md). intent_id is the only link to an intent: never its tests or counts.
      `CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        labels TEXT NOT NULL DEFAULT '[]', claimed_by TEXT, claim_expires_at INTEGER, intent_id TEXT, created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_reason TEXT)`,
      `CREATE INDEX IF NOT EXISTS issues_project ON issues(project, created_at)`,
      `CREATE INDEX IF NOT EXISTS issues_intent ON issues(intent_id)`,
      `CREATE TABLE IF NOT EXISTS issue_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, issue_id TEXT NOT NULL, ts INTEGER NOT NULL, actor TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS issue_events_issue ON issue_events(issue_id, seq)`,
    ];
    for (const s of ddl) this.sql.exec(s);
  }

  private next(name: string): number {
    return this.sql.exec<{ value: number }>(
      `INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1 RETURNING value`,
      name,
    ).one().value;
  }

  // ----- projects ---------------------------------------------------------------------------

  addProject(name: string, info: Record<string, unknown>): void {
    this.sql.exec(`INSERT OR REPLACE INTO projects (name, created_at, info) VALUES (?, ?, ?)`, name, Date.now(), JSON.stringify(info));
  }

  projects(): { name: string; createdAt: number; info: Record<string, unknown> }[] {
    return this.sql.exec<Row>(`SELECT * FROM projects ORDER BY created_at`).toArray().map((r) => ({ name: String(r.name), createdAt: Number(r.created_at), info: JSON.parse(String(r.info ?? "{}")) }));
  }

  // ----- principals + CRL -------------------------------------------------------------------

  ensurePrincipals(ids: string[]): void {
    for (const id of ids) {
      if (!id) continue;
      this.sql.exec(`INSERT OR IGNORE INTO principals (id, kind, trust) VALUES (?, ?, ?)`, id, kindOf(id), INITIAL_TRUST);
    }
  }

  principal(id: string): Principal | null {
    const r = this.sql.exec<Row>(`SELECT * FROM principals WHERE id = ?`, id).toArray()[0];
    return r ? toPrincipal(r) : null;
  }

  principals(): Principal[] {
    return this.sql.exec<Row>(`SELECT * FROM principals ORDER BY kind, id`).toArray().map(toPrincipal);
  }

  /** First revoked principal among `ids`, with its CRL entry. */
  revokedAmong(ids: string[]): { principal: string; crlId: string | null; reason: string | null } | null {
    for (const id of ids) {
      const r = this.sql.exec<Row>(`SELECT * FROM principals WHERE id = ? AND revoked_at IS NOT NULL`, id).toArray()[0];
      if (r) return { principal: id, crlId: (r.crl_id as string) ?? null, reason: (r.reason as string) ?? null };
    }
    return null;
  }

  /** revokedAmong() for several principal sets in one call (the integrator checks a whole group at once). */
  revokedAmongEach(sets: string[][]): ({ principal: string; crlId: string | null; reason: string | null } | null)[] {
    return sets.map((ids) => this.revokedAmong(ids));
  }

  /** Trust adjustments: wins raise trust a little; overfitting (Goodhart gap >= 0.25) and integrity flags lower it. */
  adjustTrust(ids: string[], delta: number, outcome: "win" | "rejection" | "overfit" | "landed" | "revoked" | "mismatch"): void {
    this.ensurePrincipals(ids);
    for (const id of ids) {
      const col = outcome === "win" ? "wins" : outcome === "overfit" ? "overfits" : outcome === "rejection" ? "rejections" : null;
      this.sql.exec(`UPDATE principals SET trust = MIN(1.0, MAX(0.0, trust + ?)) WHERE id = ?`, delta, id);
      if (col) this.sql.exec(`UPDATE principals SET ${col} = ${col} + 1 WHERE id = ?`, id);
    }
  }

  /** Trust and track record of each principal (created at the initial trust if new): the review gate's author view. */
  principalViews(ids: string[]): { id: string; trust: number; wins: number; rejections: number; overfits: number }[] {
    this.ensurePrincipals(ids);
    return ids.map((id) => {
      const p = this.principal(id);
      return { id, trust: p?.trust ?? INITIAL_TRUST, wins: p?.wins ?? 0, rejections: p?.rejections ?? 0, overfits: p?.overfits ?? 0 };
    });
  }

  trustOf(ids: string[]): number {
    this.ensurePrincipals(ids);
    let t = 1;
    for (const id of ids) {
      const p = this.principal(id);
      if (p) t = Math.min(t, p.trust);
    }
    return t;
  }

  addCrl(principal: string, reason: string): CrlEntry {
    this.ensurePrincipals([principal]);
    const existing = this.sql.exec<Row>(`SELECT * FROM principals WHERE id = ? AND revoked_at IS NOT NULL`, principal).toArray()[0];
    if (existing?.crl_id) {
      const e = this.sql.exec<Row>(`SELECT * FROM crl WHERE id = ?`, existing.crl_id).toArray()[0];
      if (e) return { id: String(e.id), principal: String(e.principal), reason: String(e.reason ?? ""), createdAt: Number(e.created_at) };
    }
    const id = `crl_${String(this.next("crl")).padStart(3, "0")}`;
    const now = Date.now();
    this.sql.exec(`INSERT INTO crl (id, principal, reason, created_at) VALUES (?, ?, ?, ?)`, id, principal, reason, now);
    this.sql.exec(`UPDATE principals SET revoked_at = ?, reason = ?, crl_id = ?, trust = 0 WHERE id = ?`, now, reason, id, principal);
    return { id, principal, reason, createdAt: now };
  }

  crl(): CrlEntry[] {
    return this.sql.exec<Row>(`SELECT * FROM crl ORDER BY created_at`).toArray().map((e) => ({ id: String(e.id), principal: String(e.principal), reason: String(e.reason ?? ""), createdAt: Number(e.created_at) }));
  }

  // ----- tokens (ids only) ------------------------------------------------------------------

  recordToken(t: { tokenId: string; attempt: string; intent: string; project: string; agent: string; model: string; key: string; repo: string; scope: string; expiresAt: number }): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO tokens (token_id, attempt, intent, project, agent, model, key, repo, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      t.tokenId, t.attempt, t.intent, t.project, t.agent, t.model, t.key, t.repo, t.scope, t.expiresAt,
    );
  }

  tokenRevoked(tokenId: string, reason: string): void {
    this.sql.exec(`UPDATE tokens SET revoked_at = ?, revoke_reason = ? WHERE token_id = ? AND revoked_at IS NULL`, Date.now(), reason, tokenId);
  }

  activeTokensFor(principal: string): { tokenId: string; attempt: string; intent: string; repo: string }[] {
    return this.sql
      .exec<Row>(`SELECT * FROM tokens WHERE revoked_at IS NULL AND expires_at > ? AND (agent = ? OR model = ? OR key = ?)`, Date.now(), principal, principal, principal)
      .toArray()
      .map((r) => ({ tokenId: String(r.token_id), attempt: String(r.attempt), intent: String(r.intent), repo: String(r.repo) }));
  }

  tokens(): Row[] {
    return this.sql.exec<Row>(`SELECT token_id, attempt, intent, agent, model, key, repo, scope, expires_at, revoked_at, revoke_reason FROM tokens ORDER BY expires_at`).toArray();
  }

  // ----- landings ---------------------------------------------------------------------------

  recordLanding(l: Omit<Landing, "seq" | "verifiedAt" | "statusReason" | "replacedBy" | "revertedBy" | "crlId"> & { statusReason?: string | null }): Landing {
    const seq = this.next("landing");
    this.sql.exec(
      `INSERT OR REPLACE INTO landings (commit_oid, seq, project, intent, intent_title, attempt, agent, model, key, recipe_hash, recipe_kind,
        evidence_hash, evidence, base, rederived_from, rebuilt_from, files, live_at, verified_at, status, status_reason, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      l.commit, seq, l.project, l.intent, l.intentTitle, l.attempt, l.agent, l.model, l.key, l.recipeHash, l.recipeKind,
      l.evidenceHash, l.evidence ? JSON.stringify(l.evidence) : null, l.base, l.rederivedFrom, l.rebuiltFrom, JSON.stringify(l.files),
      l.liveAt, l.status, l.statusReason ?? null, l.kind,
    );
    return this.landing(l.commit)!;
  }

  /** Several landings (and their renames) in one call: a landing group is one RPC, in landing order. */
  recordLandings(list: (Parameters<LedgerDO["recordLanding"]>[0] & { renames?: { from: string; to: string | null }[] })[]): number {
    for (const l of list) {
      const { renames, ...row } = l;
      const seq = this.next("landing");
      this.sql.exec(
        `INSERT OR REPLACE INTO landings (commit_oid, seq, project, intent, intent_title, attempt, agent, model, key, recipe_hash, recipe_kind,
          evidence_hash, evidence, base, rederived_from, rebuilt_from, files, live_at, verified_at, status, status_reason, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        row.commit, seq, row.project, row.intent, row.intentTitle, row.attempt, row.agent, row.model, row.key, row.recipeHash, row.recipeKind,
        row.evidenceHash, row.evidence ? JSON.stringify(row.evidence) : null, row.base, row.rederivedFrom, row.rebuiltFrom, JSON.stringify(row.files),
        row.liveAt, row.status, row.statusReason ?? null, row.kind,
      );
      if (renames?.length) this.recordRenames(row.project, row.commit, renames);
    }
    return list.length;
  }

  landing(commit: string): Landing | null {
    const r = this.sql.exec<Row>(`SELECT * FROM landings WHERE commit_oid = ?`, commit).toArray()[0];
    return r ? toLanding(r) : null;
  }

  landingsByCommits(commits: string[]): Landing[] {
    return commits.map((c) => this.landing(c)).filter((x): x is Landing => !!x);
  }

  landings(project: string, opts: { limit?: number; statuses?: LandingStatus[] } = {}): Landing[] {
    const limit = opts.limit ?? 500;
    const rows = this.sql.exec<Row>(`SELECT * FROM landings WHERE project = ? ORDER BY seq DESC LIMIT ?`, project, limit).toArray().map(toLanding);
    return opts.statuses ? rows.filter((r) => opts.statuses!.includes(r.status)) : rows;
  }

  markVerified(commits: string[], at: number): number {
    let n = 0;
    for (const c of commits) {
      const cur = this.sql.exec(`UPDATE landings SET status = 'verified', verified_at = ? WHERE commit_oid = ? AND status = 'live'`, at, c);
      n += cur.rowsWritten;
    }
    return n;
  }

  setStatus(commit: string, status: LandingStatus, fields: { reason?: string; replacedBy?: string; revertedBy?: string; crlId?: string } = {}): void {
    this.sql.exec(
      `UPDATE landings SET status = ?, status_reason = COALESCE(?, status_reason), replaced_by = COALESCE(?, replaced_by),
         reverted_by = COALESCE(?, reverted_by), crl_id = COALESCE(?, crl_id) WHERE commit_oid = ?`,
      status, fields.reason ?? null, fields.replacedBy ?? null, fields.revertedBy ?? null, fields.crlId ?? null, commit,
    );
  }

  /**
   * Blast radius of a set of principals in one project: landed commits (live or verified)
   * naming one of them, plus everything re-derived or rebuilt from those commits, transitively.
   */
  blast(project: string, principals: string[]): Landing[] {
    const set = new Set(principals);
    const rows = this.landings(project, { limit: 10_000, statuses: ["live", "verified"] });
    const hit = new Map<string, Landing>();
    for (const r of rows) if (set.has(r.agent) || set.has(r.model) || set.has(r.key)) hit.set(r.commit, r);
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of rows) {
        if (hit.has(r.commit)) continue;
        if ((r.rederivedFrom && hit.has(r.rederivedFrom)) || (r.rebuiltFrom && hit.has(r.rebuiltFrom))) {
          hit.set(r.commit, r);
          grew = true;
        }
      }
    }
    return [...hit.values()].sort((a, b) => a.seq - b.seq);
  }

  // ----- renames (symbol tracking for re-derive) --------------------------------------------

  /** A rename to null (the symbol was deleted) is stored as "" (makeResolver treats it as deleted). */
  recordRenames(project: string, commit: string, renames: { from: string; to: string | null }[]): void {
    for (const r of renames) {
      if (!r?.from || r.from === r.to) continue;
      this.sql.exec(`INSERT INTO renames (project, from_symbol, to_symbol, commit_oid) VALUES (?, ?, ?, ?)`, project, r.from, r.to ?? "", commit);
    }
  }

  /** Renames from commits that are still on the trunk (live or verified), oldest first. */
  renames(project: string): { from: string; to: string; commit: string }[] {
    return this.sql
      .exec<Row>(
        `SELECT r.from_symbol, r.to_symbol, r.commit_oid FROM renames r JOIN landings l ON l.commit_oid = r.commit_oid
         WHERE r.project = ? AND l.status IN ('live', 'verified') ORDER BY l.seq, r.id`,
        project,
      )
      .toArray()
      .map((r) => ({ from: String(r.from_symbol), to: String(r.to_symbol), commit: String(r.commit_oid) }));
  }

  /**
   * Renames at `base`: those of trunk landings at or before the landing whose commit is `base`.
   * The integrator is the only writer of live and lands (and rebuilds) in seq order, so among rows
   * still on the trunk, seq order is history order. Null when `base` is not a landing on the trunk
   * (the seed, a commit from before a rewrite, a landing not recorded yet): the caller walks git.
   */
  renamesAtBase(project: string, base: string): { from: string; to: string; commit: string }[] | null {
    const row = this.sql.exec<Row>(`SELECT seq FROM landings WHERE project = ? AND commit_oid = ? AND status IN ('live', 'verified')`, project, base).toArray()[0];
    if (!row) return null;
    return this.sql
      .exec<Row>(
        `SELECT r.from_symbol, r.to_symbol, r.commit_oid FROM renames r JOIN landings l ON l.commit_oid = r.commit_oid
         WHERE r.project = ? AND l.status IN ('live', 'verified') AND l.seq <= ? ORDER BY l.seq, r.id`,
        project,
        row.seq,
      )
      .toArray()
      .map((r) => ({ from: String(r.from_symbol), to: String(r.to_symbol), commit: String(r.commit_oid) }));
  }

  /** Move renames to a rebuilt commit (eviction rebuilds live with new commit ids). */
  moveRenames(fromCommit: string, toCommit: string): void {
    this.sql.exec(`UPDATE renames SET commit_oid = ? WHERE commit_oid = ?`, toCommit, fromCommit);
  }

  // ----- intents index ----------------------------------------------------------------------

  /**
   * Also closes the issues promoted to this intent when it moves into live or verified from any
   * other status. live -> verified, or a repeated live upsert, closes nothing, so an issue
   * reopened after its intent landed stays open.
   */
  async upsertIntent(i: { id: string; project: string; key?: string | null; title: string; status: string; createdAt: number; summary: Record<string, unknown> }): Promise<void> {
    const landed = (s: unknown) => s === "live" || s === "verified";
    const prev = this.sql.exec<Row>(`SELECT status FROM intents WHERE id = ?`, i.id).toArray()[0]?.status;
    this.sql.exec(
      `INSERT INTO intents (id, project, key, title, status, created_at, updated_at, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, title = excluded.title, updated_at = excluded.updated_at, summary = excluded.summary`,
      i.id, i.project, i.key ?? null, i.title, i.status, i.createdAt, Date.now(), JSON.stringify(i.summary),
    );
    if (!landed(i.status) || landed(prev)) return;
    const now = Date.now();
    const reason = `intent ${i.id} reached ${i.status}`;
    const closed = this.sql
      .exec<Row>(
        `UPDATE issues SET status = 'closed', closed_reason = ?, claim_expires_at = NULL, updated_at = ? WHERE intent_id = ? AND status != 'closed' RETURNING *`,
        reason, now, i.id,
      )
      .toArray()
      .map(toIssue);
    for (const iss of closed) {
      this.issueEvent(iss.id, now, "holdout", "closed", { reason, intentId: i.id });
      try {
        await radar(this.env).publish("issue.closed", iss.project, { issueId: iss.id, title: iss.title, actor: "holdout", reason, intentId: i.id });
      } catch (e) {
        log("ledger", `publish issue.closed failed: ${errMsg(e)}`);
      }
    }
  }

  intents(project?: string, status?: string): { id: string; project: string; key: string | null; title: string; status: string; createdAt: number; updatedAt: number; summary: Record<string, unknown> }[] {
    const where: string[] = [];
    const args: string[] = [];
    if (project) {
      where.push("project = ?");
      args.push(project);
    }
    if (status) {
      where.push("status = ?");
      args.push(status);
    }
    return this.sql
      .exec<Row>(`SELECT * FROM intents ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at`, ...args)
      .toArray()
      .map((r) => ({
        id: String(r.id),
        project: String(r.project),
        key: (r.key as string | null) ?? null,
        title: String(r.title),
        status: String(r.status),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
        summary: JSON.parse(String(r.summary ?? "{}")),
      }));
  }

  // ----- revocation reports -----------------------------------------------------------------

  saveRevocation(id: string, project: string, report: Record<string, unknown>): void {
    // Review fix: one CRL entry is quarantined per project (a revoke without `project` runs in every
    // project), so the row key is crl id + project; keyed by crl id alone, the projects' reports
    // overwrote each other and only the last writer's survived. The report itself keeps `id`.
    this.sql.exec(`INSERT OR REPLACE INTO revocations (id, project, report, updated_at) VALUES (?, ?, ?, ?)`, `${id}@${project}`, project, JSON.stringify(report), Date.now());
  }

  revocations(project?: string): Record<string, unknown>[] {
    return this.sql
      .exec<Row>(project ? `SELECT report FROM revocations WHERE project = ? ORDER BY updated_at` : `SELECT report FROM revocations ORDER BY updated_at`, ...(project ? [project] : []))
      .toArray()
      .map((r) => JSON.parse(String(r.report)));
  }

  // ----- Artifacts operation budget ---------------------------------------------------------

  private opsLimits(): { cap: number; reserve: number } {
    const cap = Math.max(0, Number(this.env.MAX_OPS ?? 0) || 0);
    const r = Number(this.env.OPS_RESERVE);
    const reserve = cap ? (Number.isFinite(r) && this.env.OPS_RESERVE ? Math.max(0, Math.min(r, cap)) : Math.min(cap, Math.max(20, Math.ceil(cap * 0.1)))) : 0;
    return { cap, reserve };
  }

  private opsUsed(): number {
    return Number(this.sql.exec<{ t: number }>(`SELECT COALESCE(SUM(n), 0) AS t FROM ops`).one().t);
  }

  /**
   * Charge `n` operations of `kind` against MAX_OPS. Normal work may use the cap minus the cleanup
   * reserve; cleanup (deletes, revocations, listings) may use all of it. Refusals are counted.
   */
  chargeOps(kind: string, n: number, cleanup: boolean): { ok: boolean; used: number; cap: number; reserve: number } {
    const { cap, reserve } = this.opsLimits();
    const used = this.opsUsed();
    const limit = cleanup ? cap : cap - reserve;
    if (cap > 0 && used + n > limit) {
      this.sql.exec(`INSERT INTO ops (kind, n, refused) VALUES (?, 0, 1) ON CONFLICT(kind) DO UPDATE SET refused = refused + 1`, kind);
      return { ok: false, used, cap, reserve };
    }
    this.sql.exec(`INSERT INTO ops (kind, n) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET n = n + excluded.n`, kind, n);
    return { ok: true, used: used + n, cap, reserve };
  }

  opsReport(): { total: number; byKind: Record<string, number>; refused: Record<string, number>; cap: number; reserve: number } {
    const rows = this.sql.exec<Row>(`SELECT kind, n, refused FROM ops ORDER BY kind`).toArray();
    const byKind: Record<string, number> = {};
    const refused: Record<string, number> = {};
    for (const r of rows) {
      if (Number(r.n)) byKind[String(r.kind)] = Number(r.n);
      if (Number(r.refused)) refused[String(r.kind)] = Number(r.refused);
    }
    return { total: this.opsUsed(), byKind, refused, ...this.opsLimits() };
  }

  // ----- cleanup ledger (repo names, recorded before creation) -------------------------------

  recordRepo(name: string, kind: string, project: string | null): void {
    this.sql.exec(`INSERT OR IGNORE INTO repos (name, kind, project, recorded_at) VALUES (?, ?, ?, ?)`, name, kind, project, Date.now());
  }

  repoDeleted(name: string): void {
    this.sql.exec(`UPDATE repos SET deleted_at = ? WHERE name = ? AND deleted_at IS NULL`, Date.now(), name);
  }

  repos(o: { prefix?: string; includeDeleted?: boolean } = {}): { name: string; kind: string; project: string | null; recordedAt: number; deletedAt: number | null }[] {
    return this.sql
      .exec<Row>(`SELECT * FROM repos ORDER BY recorded_at`)
      .toArray()
      .map((r) => ({ name: String(r.name), kind: String(r.kind ?? ""), project: (r.project as string | null) ?? null, recordedAt: Number(r.recorded_at), deletedAt: (r.deleted_at as number | null) ?? null }))
      .filter((r) => (!o.prefix || r.name.startsWith(o.prefix)) && (o.includeDeleted || r.deletedAt === null));
  }

  /** Agent tokens not yet revoked (cleanup revokes them before deleting their repos). */
  openTokens(): { tokenId: string; repo: string; attempt: string }[] {
    return this.sql
      .exec<Row>(`SELECT token_id, repo, attempt FROM tokens WHERE revoked_at IS NULL`)
      .toArray()
      .map((r) => ({ tokenId: String(r.token_id), repo: String(r.repo), attempt: String(r.attempt) }));
  }

  // ----- issues (docs/issues.md) ------------------------------------------------------------

  private issueEvent(issueId: string, ts: number, actor: string, type: string, data: Record<string, unknown> = {}): void {
    this.sql.exec(`INSERT INTO issue_events (issue_id, ts, actor, type, data) VALUES (?, ?, ?, ?, ?)`, issueId, ts, actor, type, JSON.stringify(data));
  }

  private issueRow(id: string): Issue | null {
    const r = this.sql.exec<Row>(`SELECT * FROM issues WHERE id = ?`, id).toArray()[0];
    return r ? toIssue(r) : null;
  }

  /** Lazy expiry: claims past their deadline go back to open, with a claim.expired event each. */
  private sweepClaims(now: number): void {
    const rows = this.sql.exec<Row>(`SELECT id, claimed_by FROM issues WHERE status = 'claimed' AND claim_expires_at <= ?`, now).toArray();
    for (const r of rows) {
      this.sql.exec(`UPDATE issues SET status = 'open', claimed_by = NULL, claim_expires_at = NULL, updated_at = ? WHERE id = ?`, now, r.id);
      this.issueEvent(String(r.id), now, "holdout", "claim.expired", { holder: (r.claimed_by as string | null) ?? null });
    }
  }

  createIssue(i: { project: string; title: string; body: string; labels: string[]; actor: string; now: number }): Issue {
    const id = `iss_${this.next("issue")}`;
    this.sql.exec(
      `INSERT INTO issues (id, project, title, body, status, labels, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)`,
      id, i.project, i.title, i.body, JSON.stringify(i.labels), i.actor, i.now, i.now,
    );
    this.issueEvent(id, i.now, i.actor, "created", { title: i.title, labels: i.labels });
    return this.issueRow(id)!;
  }

  listIssues(o: { project?: string; status?: string; label?: string; now: number }): Issue[] {
    this.sweepClaims(o.now);
    const where: string[] = [];
    const args: string[] = [];
    if (o.project) {
      where.push("project = ?");
      args.push(o.project);
    }
    if (o.status) {
      where.push("status = ?");
      args.push(o.status);
    }
    if (o.label) {
      where.push("EXISTS (SELECT 1 FROM json_each(issues.labels) WHERE json_each.value = ?)");
      args.push(o.label);
    }
    return this.sql
      .exec<Row>(`SELECT * FROM issues ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY created_at, id`, ...args)
      .toArray()
      .map(toIssue);
  }

  getIssue(id: string, now: number): { issue: Issue; events: IssueEvent[] } | null {
    this.sweepClaims(now);
    const issue = this.issueRow(id);
    if (!issue) return null;
    const events = this.sql.exec<Row>(`SELECT * FROM issue_events WHERE issue_id = ? ORDER BY seq`, id).toArray().map(toIssueEvent);
    return { issue, events };
  }

  /** Atomic: one conditional UPDATE in a single-threaded object. The holder may renew its claim. */
  claimIssue(c: { id: string; actor: string; now: number; ttlMs: number }): IssueResult {
    this.sweepClaims(c.now);
    const r = this.sql
      .exec<Row>(
        `UPDATE issues SET status = 'claimed', claimed_by = ?, claim_expires_at = ?, updated_at = ?
         WHERE id = ? AND (status = 'open' OR (status = 'claimed' AND claimed_by = ?)) RETURNING *`,
        c.actor, c.now + c.ttlMs, c.now, c.id, c.actor,
      )
      .toArray()[0];
    if (!r) {
      const cur = this.issueRow(c.id);
      if (!cur) return { status: 404, error: `unknown issue ${c.id}` };
      return { status: 409, error: cur.status === "closed" ? "issue is closed" : `issue is claimed by ${cur.claimedBy}`, issue: cur };
    }
    this.issueEvent(c.id, c.now, c.actor, "claimed", { expiresAt: c.now + c.ttlMs });
    return { status: 200, issue: toIssue(r) };
  }

  /** A comment by the holder of a live claim extends it. */
  commentIssue(c: { id: string; actor: string; body: string; now: number; ttlMs: number }): IssueResult {
    this.sweepClaims(c.now);
    const cur = this.issueRow(c.id);
    if (!cur) return { status: 404, error: `unknown issue ${c.id}` };
    if (cur.status === "claimed" && cur.claimedBy === c.actor) {
      this.sql.exec(`UPDATE issues SET claim_expires_at = ?, updated_at = ? WHERE id = ?`, c.now + c.ttlMs, c.now, c.id);
    } else {
      this.sql.exec(`UPDATE issues SET updated_at = ? WHERE id = ?`, c.now, c.id);
    }
    this.issueEvent(c.id, c.now, c.actor, "commented", { body: c.body });
    return { status: 200, issue: this.issueRow(c.id)! };
  }

  /** The operator closes any issue; an agent only one it holds or filed. */
  closeIssue(c: { id: string; actor: string; operator: boolean; reason: string; commit?: string | null; intentId?: string | null; now: number }): IssueResult {
    this.sweepClaims(c.now);
    const cur = this.issueRow(c.id);
    if (!cur) return { status: 404, error: `unknown issue ${c.id}` };
    if (cur.status === "closed") return { status: 409, error: "issue is closed", issue: cur };
    if (!c.operator && cur.claimedBy !== c.actor && cur.createdBy !== c.actor) return { status: 403, error: "agents close only issues they claimed or filed" };
    this.sql.exec(`UPDATE issues SET status = 'closed', closed_reason = ?, claim_expires_at = NULL, updated_at = ? WHERE id = ?`, c.reason, c.now, c.id);
    this.issueEvent(c.id, c.now, c.actor, "closed", { reason: c.reason, ...(c.commit ? { commit: c.commit } : {}), ...(c.intentId ? { intentId: c.intentId } : {}) });
    return { status: 200, issue: this.issueRow(c.id)! };
  }

  /** The operator reopens any closed issue; an agent only one it filed. Keeps intent_id. */
  reopenIssue(c: { id: string; actor: string; operator: boolean; reason: string; now: number }): IssueResult {
    this.sweepClaims(c.now);
    const cur = this.issueRow(c.id);
    if (!cur) return { status: 404, error: `unknown issue ${c.id}` };
    if (cur.status !== "closed") return { status: 409, error: `issue is ${cur.status}`, issue: cur };
    if (!c.operator && cur.createdBy !== c.actor) return { status: 403, error: "agents reopen only issues they filed" };
    this.sql.exec(`UPDATE issues SET status = 'open', claimed_by = NULL, claim_expires_at = NULL, closed_reason = NULL, updated_at = ? WHERE id = ?`, c.now, c.id);
    this.issueEvent(c.id, c.now, c.actor, "reopened", { reason: c.reason });
    return { status: 200, issue: this.issueRow(c.id)! };
  }

  /** Record the intent an issue was promoted to (the issue closes when that intent reaches live). */
  linkIssueIntent(c: { id: string; intentId: string; actor: string; now: number }): IssueResult {
    const cur = this.issueRow(c.id);
    if (!cur) return { status: 404, error: `unknown issue ${c.id}` };
    this.sql.exec(`UPDATE issues SET intent_id = ?, updated_at = ? WHERE id = ?`, c.intentId, c.now, c.id);
    this.issueEvent(c.id, c.now, c.actor, "promoted", { intentId: c.intentId });
    return { status: 200, issue: this.issueRow(c.id)! };
  }

  /** One-way export: issues with their events (event seq is a local ordering key and is left out). */
  exportIssues(project?: string): { format: string; issues: (Issue & { events: Omit<IssueEvent, "seq" | "issueId">[] })[] } {
    const rows = this.sql
      .exec<Row>(project ? `SELECT * FROM issues WHERE project = ? ORDER BY created_at, id` : `SELECT * FROM issues ORDER BY created_at, id`, ...(project ? [project] : []))
      .toArray()
      .map(toIssue);
    return {
      format: ISSUE_EXPORT_FORMAT,
      issues: rows.map((i) => ({
        ...i,
        events: this.sql.exec<Row>(`SELECT * FROM issue_events WHERE issue_id = ? ORDER BY seq`, i.id).toArray().map(toIssueEvent).map(({ ts, actor, type, data }) => ({ ts, actor, type, data })),
      })),
    };
  }

  /** Upsert an export document by issue id (events replaced as a whole). Idempotent. */
  importIssues(doc: { format?: unknown; issues?: unknown }): { imported: number } {
    if (doc?.format !== ISSUE_EXPORT_FORMAT) throw new Error(`format must be ${ISSUE_EXPORT_FORMAT}`);
    if (!Array.isArray(doc.issues)) throw new Error("issues must be a list");
    const list = doc.issues as (Issue & { events?: { ts: number; actor: string; type: string; data: Record<string, unknown> }[] })[];
    for (const i of list) {
      if (!/^iss_\d+$/.test(String(i?.id)) || typeof i.project !== "string" || typeof i.title !== "string" || !["open", "claimed", "closed"].includes(i.status)) {
        throw new Error(`invalid issue ${JSON.stringify(i?.id)}`);
      }
    }
    for (const i of list) {
      this.sql.exec(
        `INSERT OR REPLACE INTO issues (id, project, title, body, status, labels, claimed_by, claim_expires_at, intent_id, created_by, created_at, updated_at, closed_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        i.id, i.project, i.title, String(i.body ?? ""), i.status, JSON.stringify(Array.isArray(i.labels) ? i.labels : []), i.claimedBy ?? null, i.claimExpiresAt ?? null,
        i.intentId ?? null, String(i.createdBy ?? "import"), Number(i.createdAt), Number(i.updatedAt), i.closedReason ?? null,
      );
      this.sql.exec(`DELETE FROM issue_events WHERE issue_id = ?`, i.id);
      for (const e of i.events ?? []) this.issueEvent(i.id, Number(e.ts), String(e.actor), String(e.type), e.data ?? {});
      const n = Number(i.id.slice(4));
      this.sql.exec(`INSERT INTO counters (name, value) VALUES ('issue', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)`, n);
    }
    return { imported: list.length };
  }

  // ----- dashboard snapshot -----------------------------------------------------------------

  snapshot(project: string) {
    return {
      intents: this.intents(project),
      landings: this.landings(project, { limit: 200 }),
      principals: this.principals(),
      crl: this.crl(),
      revocations: this.revocations(project),
      projects: this.projects().map((p) => p.name),
    };
  }
}
