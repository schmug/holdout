// Issues (docs/issues.md): non-executable work items in LedgerDO's SQLite store. Zero Artifacts
// operations: nothing here touches the Artifacts binding or git. Shared by REST (/issues) and MCP.
//
//   POST /issues                {project, title, body | task/pointers/constraints/acceptance/outOfScope, labels?, promote?}
//   GET  /issues?project&status&label
//   GET  /issues/export?project operator
//   POST /issues/import         operator; an export document
//   GET  /issues/:id            issue + events
//   POST /issues/:id/claim      {agentId?, ttlMinutes?} -> 409 when someone else holds it
//   POST /issues/:id/comment    {body}
//   POST /issues/:id/close      {reason, commit?, intentId?}
//   POST /issues/:id/promote    operator; POST /intents body (title, goal default from the issue)
//
// Invariant: no output here carries an intent's tests or hidden-test counts; an issue knows its
// intent only by id. Promotion forwards hidden tests to TrunkDO and never stores them.
import { ledger, radar, type Env } from "./env";
import type { IssueResult } from "./do/ledger";
import { createIntent, type IntentInput } from "./intent-create";
import { HttpError, errMsg, log, readJson, reply, type Reply } from "./lib/util";

export interface Caller {
  /** "operator" for the operator; the agent's self-declared id otherwise (REVIEW #16) */
  actor: string;
  operator: boolean;
}

const LABEL_RE = /^[\w.:/-]{1,40}$/;
const ID_RE = /^iss_\d+$/;
const STATUSES = ["open", "claimed", "closed"];
const DEFAULT_CLAIM_MINUTES = 30;

export function callerOf(request: Request): Caller {
  const agent = request.headers.get("x-agent-id");
  return agent ? { actor: agent, operator: false } : { actor: "operator", operator: true };
}

export function validateLabels(labels: unknown): string[] {
  if (labels === undefined || labels === null) return [];
  if (!Array.isArray(labels)) throw new HttpError(400, "labels must be a list of strings");
  if (labels.length > 20) throw new HttpError(400, "at most 20 labels");
  for (const l of labels) if (typeof l !== "string" || !LABEL_RE.test(l)) throw new HttpError(400, `label ${JSON.stringify(l)}: 1-40 chars of [A-Za-z0-9_.:/-]`);
  return [...new Set(labels as string[])];
}

const SECTIONS: [string, string][] = [["pointers", "Pointers"], ["constraints", "Constraints"], ["acceptance", "Acceptance"], ["outOfScope", "Out of scope"]];

/** The prompt shape (task, path:line pointers, constraints, acceptance, out of scope), or `body` as given. */
export function renderIssueBody(b: { body?: unknown; task?: unknown; pointers?: unknown; constraints?: unknown; acceptance?: unknown; outOfScope?: unknown }): string {
  if (typeof b.body === "string") return b.body;
  const out: string[] = [];
  if (typeof b.task === "string" && b.task) out.push("## Task", b.task);
  for (const [k, title] of SECTIONS) {
    const v = (b as Record<string, unknown>)[k];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new HttpError(400, `${k} must be a list of strings`);
    if (!v.length) continue;
    if (out.length) out.push("");
    out.push(`## ${title}`, ...v.map((x) => `- ${x}`));
  }
  return out.join("\n");
}

function claimTtlMs(env: Env, minutes: unknown): number {
  const dflt = Number(env.ISSUE_CLAIM_MINUTES) || DEFAULT_CLAIM_MINUTES;
  const m = minutes === undefined ? dflt : Number(minutes);
  if (!Number.isFinite(m) || m <= 0) throw new HttpError(400, "ttlMinutes must be a positive number");
  return Math.round(Math.min(m, 24 * 60) * 60_000);
}

function text(v: unknown, field: string, max: number, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new HttpError(400, `${field} is required`);
    return "";
  }
  if (typeof v !== "string") throw new HttpError(400, `${field} must be a string`);
  if (required && !v.trim()) throw new HttpError(400, `${field} is required`);
  if (v.length > max) throw new HttpError(400, `${field}: at most ${max} chars`);
  return v;
}

function checkId(id: string): void {
  if (!ID_RE.test(id)) throw new HttpError(404, `unknown issue ${id}`);
}

async function publish(env: Env, type: string, project: string, data: Record<string, unknown>): Promise<void> {
  try {
    await radar(env).publish(type, project, data);
  } catch (e) {
    log("issues", `publish ${type} failed: ${errMsg(e)}`);
  }
}

function fromResult(r: IssueResult): Reply {
  if ("error" in r) return reply(r.status, { error: r.error, ...(r.issue ? { issue: r.issue } : {}) });
  return reply(r.status, { issue: r.issue });
}

export async function createIssue(env: Env, caller: Caller, b: Record<string, unknown>): Promise<Reply> {
  const project = text(b.project, "project", 64, true);
  if (!(await ledger(env).projects()).some((p) => p.name === project)) throw new HttpError(404, `unknown project ${project}`);
  const title = text(b.title, "title", 200, true).trim();
  const body = text(renderIssueBody(b), "body", 20_000);
  const labels = validateLabels(b.labels);
  if (b.promote !== undefined && !caller.operator) throw new HttpError(403, "promotion is operator-only");
  if (b.promote !== undefined && (typeof b.promote !== "object" || b.promote === null)) throw new HttpError(400, "promote must be an intent body (visibleTests, hiddenTests, ...)");
  const issue = await ledger(env).createIssue({ project, title, body, labels, actor: caller.actor, now: Date.now() });
  await publish(env, "issue.created", project, { issueId: issue.id, title, actor: caller.actor, labels });
  if (b.promote !== undefined) {
    // automatic promotion: the operator filed the issue with tests attached. On failure the issue
    // stays open and unpromoted; the error names it so the operator can retry /promote.
    let r: Reply;
    try {
      r = await promoteIssue(env, caller, issue.id, b.promote as IntentInput);
    } catch (e) {
      if (e instanceof HttpError) throw new HttpError(e.status, `${issue.id} filed, promotion failed: ${e.message}`, { issue });
      throw e;
    }
    return r.status === 201 ? r : reply(r.status, { ...(r.body as Record<string, unknown>), issue });
  }
  return reply(201, { issue });
}

export async function listIssues(env: Env, q: { project?: string; status?: string; label?: string }): Promise<Reply> {
  if (q.status && !STATUSES.includes(q.status)) throw new HttpError(400, `status: ${STATUSES.join(", ")}`);
  return reply(200, { issues: await ledger(env).listIssues({ ...q, now: Date.now() }) });
}

export async function getIssue(env: Env, id: string): Promise<Reply> {
  checkId(id);
  const r = await ledger(env).getIssue(id, Date.now());
  return r ? reply(200, r) : reply(404, { error: `unknown issue ${id}` });
}

export async function claimIssue(env: Env, caller: Caller, id: string, b: { ttlMinutes?: unknown }): Promise<Reply> {
  checkId(id);
  const r = await ledger(env).claimIssue({ id, actor: caller.actor, now: Date.now(), ttlMs: claimTtlMs(env, b.ttlMinutes) });
  if (r.status === 200) await publish(env, "issue.claimed", r.issue.project, { issueId: id, title: r.issue.title, actor: caller.actor, expiresAt: r.issue.claimExpiresAt });
  return fromResult(r);
}

export async function commentIssue(env: Env, caller: Caller, id: string, b: { body?: unknown }): Promise<Reply> {
  checkId(id);
  const body = text(b.body, "body", 10_000, true);
  const r = await ledger(env).commentIssue({ id, actor: caller.actor, body, now: Date.now(), ttlMs: claimTtlMs(env, undefined) });
  if (r.status === 200) await publish(env, "issue.commented", r.issue.project, { issueId: id, title: r.issue.title, actor: caller.actor, excerpt: body.slice(0, 120) });
  return fromResult(r);
}

export async function closeIssue(env: Env, caller: Caller, id: string, b: { reason?: unknown; commit?: unknown; intentId?: unknown }): Promise<Reply> {
  checkId(id);
  const reason = text(b.reason, "reason", 500, true).replace(/[\r\n]+/g, " ").trim();
  if (b.commit !== undefined && !(typeof b.commit === "string" && /^[0-9a-f]{40}$/.test(b.commit))) throw new HttpError(400, "commit must be a 40-hex object id");
  if (b.intentId !== undefined && !(typeof b.intentId === "string" && /^int_[0-9a-f]+$/.test(b.intentId))) throw new HttpError(400, "intentId must look like int_<hex>");
  const r = await ledger(env).closeIssue({ id, actor: caller.actor, operator: caller.operator, reason, commit: (b.commit as string) ?? null, intentId: (b.intentId as string) ?? null, now: Date.now() });
  if (r.status === 200) await publish(env, "issue.closed", r.issue.project, { issueId: id, title: r.issue.title, actor: caller.actor, reason });
  return fromResult(r);
}

/** The operator reopens any closed issue; an agent only one it filed. The issue keeps its intent_id. */
export async function reopenIssue(env: Env, caller: Caller, id: string, b: { reason?: unknown }): Promise<Reply> {
  checkId(id);
  const reason = text(b.reason, "reason", 500, true).replace(/[\r\n]+/g, " ").trim();
  const r = await ledger(env).reopenIssue({ id, actor: caller.actor, operator: caller.operator, reason, now: Date.now() });
  if (r.status === 200) await publish(env, "issue.reopened", r.issue.project, { issueId: id, title: r.issue.title, actor: caller.actor, reason });
  return fromResult(r);
}

/** Operator-only. Creates the intent exactly as POST /intents does, then records its id on the issue. */
export async function promoteIssue(env: Env, caller: Caller, id: string, b: IntentInput): Promise<Reply> {
  if (!caller.operator) throw new HttpError(403, "promotion is operator-only");
  checkId(id);
  const L = ledger(env);
  const cur = await L.getIssue(id, Date.now());
  if (!cur) return reply(404, { error: `unknown issue ${id}` });
  if (cur.issue.status === "closed") return reply(409, { error: "issue is closed" });
  if (cur.issue.intentId) return reply(409, { error: `already promoted to ${cur.issue.intentId}` });
  const r = await createIntent(env, { ...b, project: cur.issue.project, title: b.title ?? cur.issue.title, goal: b.goal ?? cur.issue.body });
  if (r.status !== 201) return r;
  const intentId = String((r.body as { intentId: string }).intentId);
  const linked = await L.linkIssueIntent({ id, intentId, actor: caller.actor, now: Date.now() });
  if (linked.status !== 200) return fromResult(linked);
  await publish(env, "issue.promoted", cur.issue.project, { issueId: id, title: cur.issue.title, actor: caller.actor, intentId });
  return reply(201, { issue: linked.issue, intentId });
}

/** REST: /issues[...] (parts = path segments). */
export async function issueRoute(request: Request, env: Env, url: URL, parts: string[]): Promise<Reply> {
  const caller = callerOf(request);
  const method = request.method;
  const operatorOnly = () => {
    if (!caller.operator) throw new HttpError(403, "operator endpoint");
  };
  if (parts.length === 1) {
    if (method === "POST") return createIssue(env, caller, await readJson(request, 1 << 20));
    if (method === "GET") return listIssues(env, { project: url.searchParams.get("project") ?? undefined, status: url.searchParams.get("status") ?? undefined, label: url.searchParams.get("label") ?? undefined });
  }
  if (parts.length === 2 && parts[1] === "export" && method === "GET") {
    operatorOnly();
    return reply(200, await ledger(env).exportIssues(url.searchParams.get("project") ?? undefined));
  }
  if (parts.length === 2 && parts[1] === "import" && method === "POST") {
    operatorOnly();
    const doc = await readJson<{ format?: unknown; issues?: unknown }>(request, 16 << 20);
    try {
      return reply(200, await ledger(env).importIssues(doc));
    } catch (e) {
      throw new HttpError(400, errMsg(e));
    }
  }
  if (parts.length === 2 && method === "GET") return getIssue(env, parts[1]);
  if (parts.length === 3 && method === "POST") {
    const id = parts[1];
    const body = await readJson<Record<string, unknown>>(request, parts[2] === "promote" ? 8 << 20 : 1 << 20);
    if (parts[2] === "claim") return claimIssue(env, caller, id, body);
    if (parts[2] === "comment") return commentIssue(env, caller, id, body);
    if (parts[2] === "close") return closeIssue(env, caller, id, body);
    if (parts[2] === "reopen") return reopenIssue(env, caller, id, body);
    if (parts[2] === "promote") return promoteIssue(env, caller, id, body as IntentInput);
  }
  throw new HttpError(404, `no route for ${method} ${url.pathname}`);
}
