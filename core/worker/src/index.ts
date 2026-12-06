// holdout Worker: the control plane of an agent-first git platform (offline spike).
//
// Routes (DESIGN.md "HTTP API"); the Worker answers only on localhost (no auth in the spike):
//   GET  /                         dashboard (one HTML file)
//   GET  /health                   {ok, version, mode: emulator|real, namespace, ...}
//   POST /events                   Artifacts event webhook (emulator) -> dedupe -> IntentDO.onPush
//                                  (?via=queue: enqueue instead, so the queue() consumer routes it; tests only)
//   queue()                        Artifacts events from a Queue (production: an event subscription) -> same router
//   POST /projects                 {name, seed: {files}, config?}
//   GET  /projects                 list
//   POST /intents                  {project, title, goal, scope, budget, visibleTests, hiddenTests, key?} -> {intentId}
//   GET  /intents?project&status   (no hidden tests, ever)
//   GET  /intents/:id              scoreboard (agents sending X-Agent-Id get the redacted view)
//   POST /intents/:id/claim        {agentId, model, keyId} -> {attemptId, remote, token, tokenExpiresAt, base, intent}
//   GET  /attempts/:id[?wait=ms]   {status, feedback} (hidden holdouts as one bit); wait: long-poll until decided
//   POST /attempts/:id/abandon     {reason} the claiming agent gives the attempt back before pushing
//   POST /attempts/:id/pushed      {commit, pushedAt?} push receipt; verified with ls-refs on the fork
//   GET  /trunk/:project           {live, verified, lag, queue, batch, ...}
//   POST /trunk/:project/config    {batchSize?, batchTimerMs?, maxInFlight?}
//   GET  /why?project&path&line&ref=verified
//   POST /revoke                   {principal, reason, project?}
//   GET  /revocations?project
//   GET  /stream?project&since     Server-Sent Events from RadarDO
//   GET  /api/state?project        dashboard snapshot
//   GET  /api/events?since&type&project&limit
//   GET  /api/ledger?project
//   POST /api/caption              {text, beat?} narrate a demo beat on the dashboard
//   POST /api/check?project&ref    re-run every repo test (+ landed intents' tests) on a trunk ref
//   GET  /reviews?project&status   the review queue: changes the review gate's judge was not confident
//                                  about, and contract breaks awaiting a supersession decision
//   POST /reviews/:id/approve      {reviewer, reason, acknowledgeTruncated?} -> back through the landing pipeline (409 on a truncated patch unless acknowledged)
//   POST /reviews/:id/reject       {reviewer, reason, exclude?} -> the intent re-opens with feedback
//   GET  /api/evidence?project&commit a landing's evidence note plus its sealed hidden-test results
//   POST /api/rejudge?project&commit  re-run the judgement recorded in a commit's sealed evidence
//   GET  /api/ops                  Artifacts operations used (by kind), cap and cleanup reserve
//   GET  /api/repos?prefix         cleanup ledger: repos recorded before the Worker created them
//   POST /api/cleanup              {prefix, dryRun?} revoke open tokens, delete every repo with the prefix
//   POST /api/audit-token          {repo} short-lived read token for a trunk repo (AUDIT_TOKENS=1 only)
//   POST /api/audit-token/revoke   {repo, token}
//   POST /api/conformance          {prefix} run the adapter contract against the bound Artifacts
//   /issues[...]                   issue tracking (src/issues.ts, docs/issues.md); zero Artifacts operations
//   POST /mcp                      Model Context Protocol (Streamable HTTP, JSON responses)
import { ledger, radar, trunk, intentStub, intentIdOfAttempt, type Env } from "./env";
import { artifacts, artifactsErrorCode, artifactsMode, checkRepoName, gitUrl, isArtifactsError, repoPrefix, revokeWithRetry, withRepo } from "./artifacts";
import { consumeEventBatch, parseEventBody, routeEvent, type ArtifactsEvent } from "./events";
import { runConformance } from "./conformance";
import { errMsg, HttpError, json, jsonWithSecret, log, readJson, type Reply } from "./lib/util";
import { HARNESS_VERSION } from "./eval/harness";
import { handleMcp } from "./mcp";
import { createIntent, type IntentInput } from "./intent-create";
import { issueRoute } from "./issues";
import { normalizeReviewConfig } from "./review/gate";
import dashboard from "./dashboard.html";
import { meteredGitFetch } from "./git-engine";
import "./recipe-runner";

export { IntentDO } from "./do/intent";
export { TrunkDO } from "./do/trunk";
export { LedgerDO } from "./do/ledger";
export { RadarDO } from "./do/radar";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const PROJECT_RE = /^[a-z0-9](?:[a-z0-9]|-(?!-)){1,38}$/;
const VERSION = "holdout-worker/0.1.0";

function fromReply(r: Reply, secret = false): Response {
  return (secret ? jsonWithSecret : json)(r.body, r.status, r.headers ?? {});
}

function isAgent(request: Request): boolean {
  return request.headers.has("x-agent-id");
}

function operatorOnly(request: Request): void {
  if (isAgent(request)) throw new HttpError(403, "operator endpoint: agents (X-Agent-Id) use /intents, /intents/:id/claim and /attempts/:id");
}

async function defaultProject(env: Env, url: URL): Promise<string> {
  const p = url.searchParams.get("project");
  if (p) return p;
  const all = await ledger(env).projects();
  if (!all.length) throw new HttpError(404, "no projects yet: POST /projects first");
  return all[all.length - 1].name;
}

async function route(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const method = request.method;
  const parts = url.pathname.split("/").filter(Boolean);

  if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    return new Response(dashboard as unknown as string, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  if (method === "GET" && url.pathname === "/health") {
    return json({
      ok: true, version: VERSION, harness: HARNESS_VERSION, mode: artifactsMode(env), namespace: env.NAMESPACE,
      repoPrefix: env.REPO_PREFIX ?? null, pushPollMs: Number(env.PUSH_POLL_MS ?? 0) || 0, queue: !!env.EVENTS_QUEUE,
    });
  }

  // ----- Artifacts events (emulator webhook; production: the Queue consumer, see queue() below) -----
  if (method === "POST" && url.pathname === "/events") {
    const receivedAt = Date.now();
    const ev = parseEventBody(await readJson<ArtifactsEvent>(request));
    if (!ev) throw new HttpError(400, "not an Artifacts event envelope");
    if (url.searchParams.get("via") === "queue") {
      // Local tests: hand the envelope to the Queue, so the production consumer path routes it.
      if (!env.EVENTS_QUEUE) throw new HttpError(404, "no EVENTS_QUEUE producer binding in this configuration");
      await env.EVENTS_QUEUE.send(ev, { contentType: "json" });
      return json({ ok: true, enqueued: true }, 202);
    }
    return json(await routeEvent(env, ev, { receivedAt, via: "webhook" }));
  }

  // ----- projects -----
  if (parts[0] === "projects") {
    operatorOnly(request);
    if (method === "POST" && parts.length === 1) {
      const body = await readJson<{ name?: string; seed?: { files?: Record<string, string>; message?: string }; config?: { batchSize?: number; batchTimerMs?: number; maxInFlight?: number; review?: unknown } }>(request, 16 << 20);
      const name = String(body.name ?? "");
      if (!PROJECT_RE.test(name)) throw new HttpError(400, "name: 2-39 chars of [a-z0-9-], no '--'");
      const files = body.seed?.files;
      if (!files || typeof files !== "object" || !Object.keys(files).length) throw new HttpError(400, "seed.files is required");
      const c = body.config ?? {};
      for (const k of ["batchSize", "batchTimerMs", "maxInFlight"] as const) if (c[k] !== undefined && typeof c[k] !== "number") throw new HttpError(400, `config.${k} must be a number`);
      // the review config is validated before anything is recorded or created (TrunkDO re-checks it)
      const rv = normalizeReviewConfig(c.review);
      if (rv.errors.length) throw new HttpError(400, `config: ${rv.errors.join("; ")}`);
      try {
        checkRepoName(env, name);
      } catch (e) {
        throw new HttpError(403, errMsg(e));
      }
      // Cleanup ledger: the trunk and oracle names are recorded before TrunkDO creates them.
      await ledger(env).recordRepo(name, "trunk", name);
      await ledger(env).recordRepo(`${name}--oracle`, "oracle", name);
      return fromReply(await trunk(env, name).createProject({ name, seed: { files, message: body.seed?.message }, config: c }));
    }
    if (method === "GET" && parts.length === 1) return json({ projects: await ledger(env).projects() });
    if (method === "GET" && parts.length === 2) {
      const st = await trunk(env, parts[1]).state();
      return st ? json(st) : json({ error: "unknown project" }, 404);
    }
  }

  // ----- intents -----
  if (parts[0] === "intents") {
    if (method === "POST" && parts.length === 1) {
      operatorOnly(request);
      return fromReply(await createIntent(env, await readJson<IntentInput>(request, 8 << 20)));
    }
    if (method === "GET" && parts.length === 1) {
      const project = url.searchParams.get("project") ?? undefined;
      const status = url.searchParams.get("status") ?? undefined;
      const list = await ledger(env).intents(project, status);
      return json({
        intents: list.map((i) => ({
          id: i.id, key: i.key, project: i.project, title: i.title, status: i.status, createdAt: i.createdAt,
          round: (i.summary as { round?: number }).round, slots: (i.summary as { slots?: unknown }).slots,
          excluded: (i.summary as { excluded?: unknown }).excluded,
        })),
      });
    }
    if (parts.length >= 2) {
      const stub = intentStub(env, parts[1]);
      if (method === "GET" && parts.length === 2) return fromReply(isAgent(request) ? await stub.intentForAgent() : await stub.scoreboard());
      if (method === "POST" && parts[2] === "claim") {
        const body = await readJson<{ agentId?: string; model?: string; keyId?: string }>(request);
        if (!body.agentId) body.agentId = request.headers.get("x-agent-id") ?? undefined;
        const r = await stub.claim(body);
        return fromReply(r, r.status === 200);
      }
    }
  }

  // ----- issues (docs/issues.md): LedgerDO only, zero Artifacts operations -----
  if (parts[0] === "issues") return fromReply(await issueRoute(request, env, url, parts));

  if (parts[0] === "attempts" && parts.length === 2 && method === "GET") {
    const intentId = intentIdOfAttempt(parts[1]);
    if (!intentId) throw new HttpError(404, "unknown attempt");
    const wait = Math.max(0, Math.min(25_000, Number(url.searchParams.get("wait") ?? 0) || 0));
    return fromReply(await intentStub(env, intentId).attempt(parts[1], wait, request.headers.get("x-attempt-secret")));
  }
  if (parts[0] === "attempts" && parts.length === 3 && parts[2] === "abandon" && method === "POST") {
    const intentId = intentIdOfAttempt(parts[1]);
    if (!intentId) throw new HttpError(404, "unknown attempt");
    const agentId = request.headers.get("x-agent-id");
    if (!agentId) throw new HttpError(400, "X-Agent-Id is required");
    const body = await readJson<{ reason?: string }>(request);
    return fromReply(await intentStub(env, intentId).abandon({ attemptId: parts[1], agentId, reason: body.reason, secret: request.headers.get("x-attempt-secret") }));
  }

  // Push receipt: the agent says which commit it pushed; IntentDO checks the fork's refs before acting.
  if (parts[0] === "attempts" && parts.length === 3 && parts[2] === "pushed" && method === "POST") {
    const intentId = intentIdOfAttempt(parts[1]);
    if (!intentId) throw new HttpError(404, "unknown attempt");
    const body = await readJson<{ commit?: string; pushedAt?: number }>(request);
    return fromReply(await intentStub(env, intentId).onReceipt({ attemptId: parts[1], commit: String(body.commit ?? ""), pushedAt: typeof body.pushedAt === "number" ? body.pushedAt : null, secret: request.headers.get("x-attempt-secret") }));
  }

  // ----- trunk -----
  if (parts[0] === "trunk" && parts.length >= 2) {
    const t = trunk(env, parts[1]);
    if (method === "GET" && parts.length === 2) {
      const st = await t.state();
      return st ? json(st) : json({ error: "unknown project" }, 404);
    }
    if (method === "POST" && parts[2] === "config") {
      operatorOnly(request);
      const body = await readJson<{ batchSize?: number; batchTimerMs?: number; maxInFlight?: number; groupSize?: number; resume?: boolean; review?: unknown }>(request);
      const r = await t.config(body);
      return r ? json(r, r.error ? 400 : 200) : json({ error: "unknown project" }, 404);
    }
  }

  // ----- the review queue (operator only) -----
  if (parts[0] === "reviews") {
    operatorOnly(request);
    if (method === "GET" && parts.length === 1) {
      const project = await defaultProject(env, url);
      const q = await trunk(env, project).reviewQueue({ status: url.searchParams.get("status") ?? undefined, limit: Number(url.searchParams.get("limit") ?? 100) });
      return q ? json(q) : json({ error: "unknown project" }, 404);
    }
    if (method === "POST" && parts.length === 3 && (parts[2] === "approve" || parts[2] === "reject")) {
      // review ids embed their project: rev_<project>_<n>
      const m = /^rev_([a-z0-9-]+)_(\d+)$/.exec(parts[1]);
      if (!m) throw new HttpError(404, `unknown review ${parts[1]}`);
      const body = await readJson<{ reviewer?: unknown; reason?: unknown; exclude?: unknown; acknowledgeTruncated?: unknown }>(request);
      const reviewer = typeof body.reviewer === "string" ? body.reviewer.trim() : "";
      if (!/^[\w.@+-][\w .@+-]{0,63}$/.test(reviewer)) throw new HttpError(400, "reviewer is required (1-64 chars: letters, digits, space, . @ + - _)");
      if (body.reason !== undefined && typeof body.reason !== "string") throw new HttpError(400, "reason must be a string");
      const reason = String(body.reason ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 500);
      if (parts[2] === "reject" && !reason) throw new HttpError(400, "reason is required to reject (it is the agents' feedback)");
      const t = trunk(env, m[1]);
      const r = parts[2] === "approve" ? await t.approveReview({ id: parts[1], reviewer, reason, acknowledgeTruncated: body.acknowledgeTruncated === true }) : await t.rejectReview({ id: parts[1], reviewer, reason, exclude: body.exclude === true });
      return fromReply(r);
    }
  }

  if (method === "GET" && url.pathname === "/why") {
    const project = await defaultProject(env, url);
    const path = url.searchParams.get("path");
    const line = Number(url.searchParams.get("line"));
    if (!path || !Number.isInteger(line) || line < 1) throw new HttpError(400, "path and line (1-based) are required");
    return fromReply(await trunk(env, project).why({ path, line, ref: url.searchParams.get("ref") ?? "verified", operator: !isAgent(request) }));
  }

  // ----- revocation -----
  if (method === "POST" && url.pathname === "/revoke") {
    operatorOnly(request);
    const body = await readJson<{ principal?: string; reason?: string; project?: string }>(request);
    const principal = String(body.principal ?? "");
    if (!/^(agent|model|key):[\w.-]+$/.test(principal)) throw new HttpError(400, "principal must be agent:<id>, model:<id> or key:<id>");
    const reason = String(body.reason ?? "revoked").slice(0, 500);
    const requestedAt = Date.now();
    const L = ledger(env);
    const crl = await L.addCrl(principal, reason);
    // 1. tokens die first: in-flight pushes by the principal now get 401
    const tokens = await L.activeTokensFor(principal);
    const A = artifacts(env, { cleanup: true }); // revocation must work even when the op budget is spent
    let tokensRevoked = 0;
    for (const t of tokens) {
      try {
        if (await withRepo(A, t.repo, (repo) => revokeWithRetry(repo, t.tokenId), { ready: false })) tokensRevoked++;
      } catch (e) {
        if (!isArtifactsError(e, "NOT_FOUND")) log("worker", `revoking token ${t.tokenId} on ${t.repo} failed: ${errMsg(e)}`);
      }
      await L.tokenRevoked(t.tokenId, `revoked ${crl.id}`);
    }
    const cancelled: string[] = [];
    const intents = new Set(tokens.map((t) => t.intent));
    const projects = body.project ? [body.project] : (await L.projects()).map((p) => p.name);
    for (const p of projects) for (const i of await L.intents(p)) if (i.status === "open" || i.status === "landing") intents.add(i.id);
    for (const id of intents) cancelled.push(...(await intentStub(env, id).cancelPrincipal({ principal, crlId: crl.id })));
    await radar(env).publish("revoke.requested", body.project ?? null, { crlId: crl.id, principal, reason, tokensRevoked, attemptsCancelled: cancelled });
    // 2-5. blast radius, quarantine, clean verified, re-open: per project, in the trunk integrator
    const blast: Record<string, unknown> = {};
    for (const p of projects) {
      blast[p] = (await trunk(env, p).revoke({ crlId: crl.id, principals: [principal], reason, requestedAt })).blast;
    }
    return json({ crlId: crl.id, principal, reason, tokensRevoked, attemptsCancelled: cancelled, blast }, 202);
  }

  if (method === "GET" && url.pathname === "/revocations") {
    operatorOnly(request);
    return json({ revocations: await ledger(env).revocations(url.searchParams.get("project") ?? undefined), crl: await ledger(env).crl() });
  }

  // ----- dashboard + inspection -----
  if (method === "GET" && url.pathname === "/stream") {
    operatorOnly(request);
    const target = new URL("https://radar/stream");
    for (const k of ["project", "since"]) {
      const v = url.searchParams.get(k);
      if (v !== null) target.searchParams.set(k, v);
    }
    const headers = new Headers();
    const lei = request.headers.get("last-event-id");
    if (lei) headers.set("last-event-id", lei);
    return radar(env).fetch(new Request(target.toString(), { headers, signal: request.signal }));
  }

  if (method === "GET" && url.pathname === "/api/state") {
    operatorOnly(request);
    const project = await defaultProject(env, url).catch(() => null);
    if (!project) return json({ project: null, projects: [] });
    const [snap, trunkState, events, stats, reviews] = await Promise.all([
      ledger(env).snapshot(project),
      trunk(env, project).state(),
      radar(env).recent(Number(url.searchParams.get("events") ?? 150), project),
      radar(env).getStats(),
      trunk(env, project).reviewQueue({ limit: 30 }),
    ]);
    if (url.searchParams.get("lite") === "1") {
      // many intents: the dashboard needs no per-intent history and only the newest landings
      for (const i of snap.intents) delete (i.summary as { history?: unknown }).history;
      snap.landings = snap.landings.slice(0, 60);
    }
    return json({ project, now: Date.now(), ...snap, trunk: trunkState, events, radar: stats, reviews });
  }

  if (method === "POST" && url.pathname === "/api/check") {
    operatorOnly(request);
    const project = await defaultProject(env, url);
    return fromReply(await trunk(env, project).check({ ref: url.searchParams.get("ref") ?? "verified", intents: url.searchParams.get("intents") !== "0" }));
  }

  if (method === "GET" && url.pathname === "/api/evidence") {
    // a landing's evidence: the public note plus the sealed hidden-test results (operators only)
    operatorOnly(request);
    const project = await defaultProject(env, url);
    return fromReply(await trunk(env, project).evidence({ commit: url.searchParams.get("commit") ?? "" }));
  }

  if (method === "POST" && url.pathname === "/api/rejudge") {
    // re-run the review gate's recorded judgement of a landed commit (from its evidence note)
    operatorOnly(request);
    const project = await defaultProject(env, url);
    return fromReply(await trunk(env, project).rejudge({ commit: url.searchParams.get("commit") ?? "" }));
  }

  if (method === "POST" && url.pathname === "/api/caption") {
    operatorOnly(request);
    const body = await readJson<{ text?: string; project?: string; beat?: string }>(request);
    const text = String(body.text ?? "").slice(0, 200);
    await radar(env).publish("demo.caption", body.project ?? null, { text, beat: body.beat ? String(body.beat).slice(0, 20) : null });
    return json({ ok: true });
  }

  if (method === "GET" && url.pathname === "/api/events") {
    operatorOnly(request);
    const since = Number(url.searchParams.get("since") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    return json({
      events: await radar(env).list({ since, limit, type: url.searchParams.get("type") ?? undefined, project: url.searchParams.get("project") ?? undefined }),
      stats: await radar(env).getStats(),
    });
  }

  if (method === "GET" && url.pathname === "/api/ledger") {
    operatorOnly(request);
    const project = await defaultProject(env, url);
    const L = ledger(env);
    return json({ project, landings: await L.landings(project, { limit: 1000 }), principals: await L.principals(), crl: await L.crl(), tokens: await L.tokens(), renames: await L.renames(project) });
  }

  // ----- real-run operations: budget, cleanup ledger, cleanup, audit tokens, conformance -----
  if (method === "GET" && url.pathname === "/api/ops") {
    operatorOnly(request);
    return json({ mode: artifactsMode(env), ...(await ledger(env).opsReport()) });
  }

  if (method === "GET" && url.pathname === "/api/repos") {
    operatorOnly(request);
    return json({ repos: await ledger(env).repos({ prefix: url.searchParams.get("prefix") ?? undefined, includeDeleted: url.searchParams.get("all") === "1" }) });
  }

  if (method === "POST" && url.pathname === "/api/cleanup") {
    operatorOnly(request);
    const body = await readJson<{ prefix?: string; dryRun?: boolean }>(request);
    return json(await cleanup(env, String(body.prefix ?? ""), !!body.dryRun));
  }

  if (method === "POST" && (url.pathname === "/api/audit-token" || url.pathname === "/api/audit-token/revoke")) {
    operatorOnly(request);
    if (env.AUDIT_TOKENS !== "1") throw new HttpError(404, "audit tokens are disabled in this configuration (AUDIT_TOKENS)");
    const body = await readJson<{ repo?: string; token?: string; ttl?: number }>(request);
    const repo = String(body.repo ?? "");
    if (!PROJECT_RE.test(repo)) throw new HttpError(400, "repo must be a trunk repo (no forks, no oracle)");
    try {
      checkRepoName(env, repo);
    } catch (e) {
      throw new HttpError(403, errMsg(e));
    }
    const revoking = url.pathname.endsWith("/revoke");
    const A = artifacts(env, { cleanup: revoking });
    if (revoking) {
      const ok = await withRepo(A, repo, (r) => revokeWithRetry(r, String(body.token ?? "")), { ready: false });
      return json({ revoked: ok });
    }
    const ttl = Math.max(60, Math.min(900, Number(body.ttl ?? 600) || 600));
    const t = await withRepo(A, repo, (r) => r.createToken("read", ttl));
    return jsonWithSecret({ remote: gitUrl(env, repo), token: t.plaintext, tokenId: t.id, expiresAt: t.expiresAt }, 201);
  }

  if (method === "POST" && url.pathname === "/api/conformance") {
    operatorOnly(request);
    const body = await readJson<{ prefix?: string }>(request);
    const prefix = String(body.prefix ?? "");
    if (!/^[a-z0-9][a-z0-9-]{4,30}$/.test(prefix)) throw new HttpError(400, "prefix: 5-31 chars of [a-z0-9-]");
    const names = [`${prefix}-conf`, `${prefix}-conf-fork`];
    try {
      for (const n of names) checkRepoName(env, n);
    } catch (e) {
      throw new HttpError(403, errMsg(e));
    }
    const L = ledger(env);
    for (const n of names) await L.recordRepo(n, "conformance", null);
    return json(await runConformance({ env, A: artifacts(env), prefix, fetch: meteredGitFetch(env) }));
  }

  if (url.pathname === "/mcp") return handleMcp(request, env, ctx);

  throw new HttpError(404, `no route for ${method} ${url.pathname}`);
}

/**
 * Cleanup of one run: revoke the agent tokens still open, then delete every repo whose name starts
 * with `prefix` (from the cleanup ledger and from a listing of the namespace). Deletes are
 * asynchronous on the real service, so names may still be listed for a moment ("pending").
 */
async function cleanup(env: Env, prefix: string, dryRun: boolean) {
  if (prefix.length < 6) throw new HttpError(400, "prefix must be at least 6 characters");
  const guard = repoPrefix(env);
  if (artifactsMode(env) === "real" && guard && !prefix.startsWith(guard)) throw new HttpError(403, `prefix must start with REPO_PREFIX (${guard})`);
  const L = ledger(env);
  const A = artifacts(env, { cleanup: true });
  const listNames = async (): Promise<string[]> => {
    const names: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const r = await A.list({ limit: 200, ...(cursor ? { cursor } : {}) });
      for (const repo of r.repos) if (repo.name.startsWith(prefix)) names.push(repo.name);
      if (!r.cursor || !r.repos.length) break;
      cursor = r.cursor;
    }
    return names;
  };
  const recorded = (await L.repos({ prefix })).map((r) => r.name);
  const listed = await listNames();
  // forks (longer names) before their trunks
  const names = [...new Set([...recorded, ...listed])].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const tokens = (await L.openTokens()).filter((t) => t.repo.startsWith(prefix));
  const out = {
    prefix, dryRun, recorded: recorded.length, listed: listed.length, tokensRevoked: 0, tokensMissing: 0,
    deleted: [] as string[], alreadyGone: [] as string[], failed: [] as { name: string; error: string }[], pending: [] as string[],
  };
  if (dryRun) return { ...out, names, tokens: tokens.length };
  for (const t of tokens) {
    try {
      const ok = await withRepo(A, t.repo, (r) => r.revokeToken(t.tokenId), { ready: false });
      if (ok) out.tokensRevoked++;
      else out.tokensMissing++;
    } catch (e) {
      if (!isArtifactsError(e, "NOT_FOUND")) log("cleanup", `token ${t.tokenId} on ${t.repo}: ${errMsg(e)}`);
      out.tokensMissing++;
    }
    await L.tokenRevoked(t.tokenId, "cleanup");
  }
  for (const name of names) {
    try {
      if (await A.delete(name)) out.deleted.push(name);
      else out.alreadyGone.push(name);
      await L.repoDeleted(name);
    } catch (e) {
      out.failed.push({ name, error: `${artifactsErrorCode(e) ?? "ERROR"}: ${errMsg(e)}` });
    }
  }
  out.pending = (await listNames()).filter((n) => names.includes(n));
  return out;
}

export default {
  /** Artifacts events delivered through a Queue (production: event subscription -> queue -> here). */
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    const r = await consumeEventBatch(batch, env);
    if (r.dropped || r.retried) log("queue", `batch of ${batch.messages.length}: ${JSON.stringify(r)}`);
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!LOCAL_HOSTS.has(url.hostname)) return json({ error: "This control plane only answers on localhost." }, 403);
    try {
      return await route(request, env, ctx, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status, e.headers);
      log("worker", `${request.method} ${url.pathname} failed: ${errMsg(e)}`);
      return json({ error: errMsg(e) }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
