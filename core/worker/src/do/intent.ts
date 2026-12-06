// IntentDO (one per intent): claims, budget-adaptive racing, evaluation of pushed attempts in
// Dynamic Workers against visible tests + postconditions + hidden holdouts, winner selection.
//
// Lifecycle: open -> (winner) landing -> live -> verified
//            landing -> awaiting-review -> landing   (the review gate's judge was not confident enough:
//                                                     a human approves, or rejects -> open)
//            open -> needs-replan            (deadline or budget exhausted: review by exception)
//            live -> needs-replan            (stage 2: the change breaks the contract of an earlier
//                                             intent; an operator may approve the supersession)
//            landing/live/verified -> open   (re-opened: landing conflict, bisection culprit, revocation)
import { DurableObject } from "cloudflare:workers";
import { intentStub, ledger, radar, trunk, type Env } from "../env";
import { artifacts, artifactsErrorCode, checkedRemote, isArtifactsError, ledgerMeter, numVar, retryInProgress, revokeWithRetry, TokenCache, withRepo } from "../artifacts";
import { makeGit, type CarriedEntry, type GitOps } from "../git";
import { stripFork } from "../fork-strip";
import {
  buildSuite, countsByFile, countTests, diffStats, feedbackFrom, isIntegrationTest, rate, runCensus, runSuite, splitTree, withoutHoldout,
  type AgentFeedback, type Evidence, type Files, type SuiteResult,
} from "../eval/checks";
import { classifyTestChanges, compareCensus, repoTestFiles, resolveRepoTests, testScopeOf, type CensusFinding } from "../eval/policy";
import { attestRecipe } from "../eval/attest";
import { errMsg, log, randomHex, reply, Semaphore, sha256Hex, sleep, takeFault, Tasks, testHooksEnabled, type Reply, type Task } from "../lib/util";
import type { Winner } from "./trunk";
import type { IntentRisk } from "../review/state";

/** How a push reached the Worker: an Artifacts event (webhook or queue), a verified receipt, or the fallback poll. */
export type PushVia = "webhook" | "queue" | "receipt" | "poll";

/**
 * REVIEW S3: an attempt already `pushed` moves to a later push only when that push is newer.
 * Webhook/queue deliveries may be delayed or reordered, so they must fast-forward from the pending
 * commit (`before === pushCommit`). Receipts and the poll read the fork's live tip over git, so
 * their commit is current by construction.
 */
/**
 * REVIEW S6: the caller must present the attempt secret from the claim. 401 when absent, 403 when
 * wrong; attempts without a stored hash (claimed before S6) are refused. X-Agent-Id is not auth.
 */
export async function secretDenied(a: { secretHash?: string | null }, secret: string | null | undefined): Promise<Reply | null> {
  if (!secret) return reply(401, { error: "X-Attempt-Secret is required (the attemptSecret from your claim)" });
  if (!a.secretHash || (await sha256Hex(secret)) !== a.secretHash) return reply(403, { error: "not your attempt" });
  return null;
}

export function acceptsLaterPush(a: { pushCommit?: string | null }, ev: { before: string; after: string; via: PushVia }): boolean {
  if (ev.via === "receipt" || ev.via === "poll") return true;
  return ev.before === a.pushCommit;
}

export interface Budget {
  maxAttempts: number;
  initialSlots: number;
  deadlineMs: number;
  /** passing attempts that finish within this window of the first one compete on tie-breaks */
  tieWindowMs: number;
  /** after the first pass, wait up to this long for attempts claimed before it to be judged */
  evalWindowMs: number;
}

export type AttemptStatus =
  | "claimed" | "pushed" | "evaluating" | "rejected" | "passed" | "won" | "cancelled" | "expired"
  | "landed" | "verified" | "reopened" | "evicted" | "revoked" | "abandoned";

export interface Attempt {
  id: string;
  round: number;
  agent: string;
  model: string;
  key: string;
  status: AttemptStatus;
  fork: string;
  base: string;
  tokenId: string | null;
  tokenExpiresAt: number;
  claimedAt: number;
  pushedAt: number | null;
  pushCommit: string | null;
  eventLatencyMs: number | null;
  evaluatedAt: number | null;
  evaluationMs: number | null;
  evidence: Evidence | null;
  feedback: AgentFeedback | null;
  reason: string | null;
  recipe: { hash: string; kind: string; source: string } | null;
  post: string | null;
  summary: string;
  meta: Record<string, unknown> | null;
  trust: number;
  landedCommit: string | null;
  /** the attempt's changes against its base (the evaluated, attested tree), handed to the trunk with the win (not kept after) */
  changes?: CarriedEntry[] | null;
  /** claim timings (real forks are asynchronous): fork() call, fork usable, FORK_IN_PROGRESS answers */
  forkMs?: number | null;
  forkReadyMs?: number | null;
  forkPolls?: number;
  pushVia?: PushVia | null;
  receiptLatencyMs?: number | null;
  verifyMs?: number | null;
  /** agent-facing rejection reason: derived from visible facts only, never from the holdout run */
  agentReason?: string | null;
  /** REVIEW S6: SHA-256 of the attempt secret handed out once in the claim response (X-Attempt-Secret) */
  secretHash?: string | null;
  /** idempotency marks for the steps after an evaluation (at-least-once tasks) */
  trustApplied?: boolean;
  settled?: boolean;
}

export interface IntentState {
  id: string;
  tag: string;
  project: string;
  key: string | null;
  title: string;
  goal: string;
  scope: unknown;
  budget: Budget;
  visibleTests: Files;
  hiddenCount: number;
  createdAt: number;
  status: "open" | "landing" | "awaiting-review" | "live" | "verified" | "needs-replan";
  /** operator-declared risk (review gate input); "normal" unless set */
  risk?: IntentRisk;
  /** intent ids whose contracts this intent may break (declared at creation, or approved in review) */
  supersedes?: string[];
  /** the references as given (keys or ids) */
  supersedesRefs?: string[];
  /** a pending human review (review gate or contract) */
  review?: { id: string; kind: "gate" | "contract"; p: number | null; threshold: number | null; reason: string; at: number } | null;
  /** how the landed change passed the review gate */
  gate?: { decision: string; p: number | null; threshold: number | null; judge: string | null; reviewer: string | null } | null;
  /** set when a later landed intent superseded this one's contract */
  supersededBy?: { id: string; key: string | null; title: string; commit: string; at: number } | null;
  round: number;
  roundStartedAt: number;
  excluded: string[];
  seq: number;
  attempts: Record<string, Attempt>;
  order: string[];
  winner: string | null;
  landedCommit: string | null;
  liveAt: number | null;
  verifiedAt: number | null;
  wonAt: number | null;
  firstClaimAt: number | null;
  lastFeedback: { round: number; reason: string; detail?: unknown } | null;
  history: { at: number; event: string; detail?: string }[];
  windowOpenedAt?: number | null;
  /** deadline postponements in this round while attempts were still being judged (capped) */
  deadlineExtensions?: number;
  /** progress of handing the winner to the trunk, so a crashed decide() resumes instead of stranding the intent */
  landingSteps?: { trust: boolean; published: boolean; enqueued: boolean; tieBreak: string | null; candidates: number; losers: string[] } | null;
  /** test hooks (offline only): injected faults by point name -> remaining count */
  faults?: Record<string, number> | null;
}

const ACTIVE: AttemptStatus[] = ["claimed", "pushed", "evaluating"];
const AGENT_TOKEN_TTL = 15 * 60;
const DEFAULT_BUDGET: Budget = { maxAttempts: 6, initialSlots: 2, deadlineMs: 300_000, tieWindowMs: 300, evalWindowMs: 2_500 };
const OVERFIT_GAP = 0.25;
/** evaluation runs that may fail (infrastructure) before the attempt is rejected with evaluation-error */
const EVAL_TRIES = 4;
/** 5 s deadline postponements while attempts are still judged, before stalled ones are expired */
const MAX_DEADLINE_EXTENSIONS = 12;

export class IntentDO extends DurableObject<Env> {
  private s: IntentState | null = null;
  private tasks: Tasks;
  private tokens: TokenCache;
  private sem = new Semaphore(4);
  private gitOps: GitOps | null = null;
  /** long-polling agents (GET /attempts/:id?wait=ms), woken on every state change */
  private waiters = new Set<() => void>();
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private synced: { status: string; round: number } | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // At-least-once tasks (REVIEW #13): failed runs are retried with backoff; retries and
    // give-ups are surfaced as events.
    this.tasks = new Tasks(ctx.storage, {
      maxTries: 6,
      onRetry: (t, error, retryAt) => this.publish("task.retry", { task: t.kind, taskId: t.id, tries: t.tries, error: error.slice(0, 200), retryInMs: retryAt - Date.now() }),
      onGiveUp: async (t, error) => {
        this.note("task failed", `${t.kind}: ${error.slice(0, 120)}`);
        await this.save();
        await this.publish("task.failed", { task: t.kind, taskId: t.id, tries: t.tries, error: error.slice(0, 200) });
      },
    });
    this.tokens = new TokenCache(env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get<IntentState>("state")) ?? null;
    });
  }

  private git(): GitOps {
    if (!this.gitOps) this.gitOps = makeGit({ env: this.env, tokens: this.tokens, readScope: "read" });
    return this.gitOps;
  }

  /** A fresh in-memory git engine (one per evaluation: the attempt's objects are not kept around). */
  private freshGit(): GitOps {
    this.gitOps?.dispose?.();
    this.gitOps = makeGit({ env: this.env, tokens: this.tokens, readScope: "read" });
    return this.gitOps;
  }

  private async save(): Promise<void> {
    if (!this.s) return;
    await this.ctx.storage.put("state", this.s);
    // The ledger's intent index (listing, dashboard) follows status and round changes at once;
    // other changes (attempt chips, timings) are coalesced into one update per 100 ms.
    if (!this.synced || this.synced.status !== this.s.status || this.synced.round !== this.s.round) await this.sync();
    else if (!this.syncTimer) {
      this.syncTimer = setTimeout(() => {
        this.syncTimer = null;
        void this.sync();
      }, 100);
    }
    if (this.waiters.size) {
      const w = [...this.waiters];
      this.waiters.clear();
      for (const f of w) f();
    }
  }

  private note(event: string, detail?: string): void {
    if (!this.s) return;
    this.s.history.push({ at: Date.now(), event, detail });
    if (this.s.history.length > 100) this.s.history.splice(0, this.s.history.length - 100);
  }

  private async publish(type: string, data: Record<string, unknown>): Promise<void> {
    try {
      await radar(this.env).publish(type, this.s?.project ?? null, { intentId: this.s?.id, intentKey: this.s?.key, title: this.s?.title, ...data });
    } catch (e) {
      log("intent", `publish ${type} failed: ${errMsg(e)}`);
    }
  }

  /** Push the dashboard summary into the ledger's intent index. */
  private async sync(): Promise<void> {
    const s = this.s;
    if (!s) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.synced = { status: s.status, round: s.round };
    try {
      await ledger(this.env).upsertIntent({ id: s.id, project: s.project, key: s.key, title: s.title, status: s.status, createdAt: s.createdAt, summary: this.summary() });
    } catch (e) {
      log("intent", `sync failed: ${errMsg(e)}`);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // creation

  async create(input: {
    intentId: string;
    project: string;
    key?: string | null;
    title: string;
    goal?: string;
    scope?: unknown;
    budget?: Partial<Budget>;
    visibleTests?: Files;
    hiddenCount: number;
    risk?: IntentRisk;
    supersedes?: string[];
    supersedesRefs?: string[];
    /** test hooks (offline only): fault point -> how many times it fires */
    faults?: Record<string, number> | null;
  }): Promise<Reply> {
    if (this.s) return reply(409, { error: "intent exists" });
    const now = Date.now();
    const budget: Budget = { ...DEFAULT_BUDGET, ...(input.budget ?? {}) };
    budget.initialSlots = Math.max(1, Math.min(budget.initialSlots, budget.maxAttempts));
    let faults: Record<string, number> | null = null;
    if (input.faults && typeof input.faults === "object" && testHooksEnabled(this.env)) {
      faults = {};
      for (const [k, v] of Object.entries(input.faults)) if (/^[a-z:-]{1,40}$/.test(k) && Number.isInteger(v) && v > 0) faults[k] = Math.min(v, 100);
    }
    this.s = {
      id: input.intentId,
      tag: input.intentId.replace(/^int_/, ""),
      project: input.project,
      key: input.key ?? null,
      title: input.title,
      goal: input.goal ?? "",
      scope: input.scope ?? null,
      budget,
      visibleTests: input.visibleTests ?? {},
      hiddenCount: input.hiddenCount,
      createdAt: now,
      status: "open",
      risk: input.risk ?? "normal",
      supersedes: [...new Set(input.supersedes ?? [])],
      supersedesRefs: [...(input.supersedesRefs ?? [])],
      review: null,
      gate: null,
      supersededBy: null,
      round: 1,
      roundStartedAt: now,
      excluded: [],
      seq: 0,
      attempts: {},
      order: [],
      winner: null,
      landedCommit: null,
      liveAt: null,
      verifiedAt: null,
      wonAt: null,
      firstClaimAt: null,
      lastFeedback: null,
      history: [],
      faults,
    };
    this.note("created");
    await this.save();
    await this.tasks.add("deadline", { round: 1 }, budget.deadlineMs, "deadline");
    await this.publish("intent.created", {
      budget, visibleTests: Object.keys(this.s.visibleTests), hiddenTests: input.hiddenCount > 0 ? "sealed" : "none",
      ...(this.s.supersedes?.length ? { supersedes: this.s.supersedes, supersedesRefs: this.s.supersedesRefs } : {}),
      ...(this.s.risk !== "normal" ? { risk: this.s.risk } : {}),
    });
    return reply(201, { intentId: input.intentId });
  }

  // ---------------------------------------------------------------------------------------------
  // claims

  private roundAttempts(): Attempt[] {
    const s = this.s!;
    return s.order.map((id) => s.attempts[id]).filter((a) => a.round === s.round);
  }

  private slots(): { open: number; used: number; active: number } {
    const s = this.s!;
    const ra = this.roundAttempts();
    // REVIEW #17: an attempt cancelled because its principal was revoked frees its slot like a
    // rejection (otherwise a revoked sole claimer blocks the intent until its deadline). An attempt
    // its agent gave back (abandon) frees its slot too.
    const freed = ra.filter((a) => a.status === "rejected" || a.status === "expired" || a.status === "abandoned" || (a.status === "cancelled" && /^revoked/.test(a.reason ?? ""))).length;
    return {
      open: Math.min(s.budget.maxAttempts, s.budget.initialSlots + freed),
      used: ra.length,
      active: ra.filter((a) => ACTIVE.includes(a.status)).length,
    };
  }

  async claim(req: { agentId?: string; model?: string; keyId?: string }): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown intent" });
    const agentId = String(req.agentId ?? "");
    const model = String(req.model ?? "");
    const keyId = String(req.keyId ?? "");
    if (!/^agent:[\w.-]+$/.test(agentId) || !/^model:[\w.-]+$/.test(model) || !/^key:[\w.-]+$/.test(keyId)) {
      return reply(400, { error: "agentId (agent:<name>), model (model:<name>) and keyId (key:<name>) are required" });
    }
    const principals = [agentId, model, keyId];
    const excluded = principals.find((p) => s.excluded.includes(p));
    if (excluded) return reply(403, { error: "principal excluded from this intent (revoked)", principal: excluded });
    const revoked = await ledger(this.env).revokedAmong(principals);
    if (revoked) return reply(403, { error: "principal revoked", principal: revoked.principal, crlId: revoked.crlId });
    if (s.status !== "open") return reply(409, { error: `intent is ${s.status}`, status: s.status });
    const mine = this.roundAttempts().find((a) => a.agent === agentId && ACTIVE.includes(a.status));
    if (mine) return reply(409, { error: "agent already has an active attempt on this intent", attemptId: mine.id });
    const slots = this.slots();
    if (slots.used >= slots.open) {
      return reply(409, { error: "no free attempt slot", slots, retryAfterSec: 2 }, { "retry-after": "2" });
    }

    // Reserve the slot before any await, so concurrent claims cannot overshoot the budget.
    const attemptId = `att_${s.tag}_${++s.seq}`;
    const fork = `${s.project}--${attemptId}`;
    const now = Date.now();
    const a: Attempt = {
      id: attemptId, round: s.round, agent: agentId, model, key: keyId, status: "claimed", fork, base: "",
      tokenId: null, tokenExpiresAt: 0, claimedAt: now, pushedAt: null, pushCommit: null, eventLatencyMs: null,
      evaluatedAt: null, evaluationMs: null, evidence: null, feedback: null, reason: null, recipe: null, post: null,
      summary: "", meta: null, trust: 0.6, landedCommit: null,
    };
    s.attempts[attemptId] = a;
    s.order.push(attemptId);

    const adm = await trunk(this.env, s.project).admit({ attemptId, intentId: s.id });
    if (!adm.ok) {
      delete s.attempts[attemptId];
      s.order = s.order.filter((x) => x !== attemptId);
      await this.publish("admission.throttled", { agent: agentId, inFlight: adm.inFlight, maxInFlight: adm.maxInFlight, retryAfterSec: adm.retryAfterSec });
      return reply(429, { error: "trunk admission control: too many changes in flight", inFlight: adm.inFlight, maxInFlight: adm.maxInFlight, retryAfterSec: adm.retryAfterSec }, { "retry-after": String(adm.retryAfterSec) });
    }

    let token: { id: string; plaintext: string; expiresAt: string };
    let remote: string;
    try {
      const A = artifacts(this.env);
      // Budget: the attempt's own git traffic (agent clone + push) happens outside the Worker, so it
      // is charged up front; with MAX_OPS set, a claim the cap cannot cover is refused here.
      await ledgerMeter(this.env).charge("agent:git (estimated per claim)", numVar(this.env.AGENT_OPS_PER_CLAIM, 5));
      await ledger(this.env).recordRepo(fork, "attempt", s.project); // cleanup ledger: recorded before the fork exists
      const tf = Date.now();
      const forked = await withRepo(A, s.project, (parent) => parent.fork(fork, { description: `attempt ${attemptId} on ${s.id} by ${agentId}`, defaultBranchOnly: true }));
      a.forkMs = Date.now() - tf;
      a.forkPolls = 0;
      // The binding's create/fork result is the authoritative remote (a repo handle has no metadata properties).
      remote = checkedRemote(this.env, fork, forked.remote);
      // forks copy every trunk ref (notes, verified): strip to live before any agent token exists
      await retryInProgress(() => stripFork(this.env, remote, forked.token), { onWait: () => (a.forkPolls = (a.forkPolls ?? 0) + 1) });
      token = await withRepo(
        A,
        fork,
        async (repo) => {
          const onWait = () => (a.forkPolls = (a.forkPolls ?? 0) + 1);
          const t = await retryInProgress(() => repo.createToken("write", AGENT_TOKEN_TTL), { onWait });
          a.forkReadyMs = Date.now() - tf;
          // the agent only ever holds the 15-minute token; the fork's initial token (24 h TTL) dies now
          if (!(await revokeWithRetry(repo, forked.token, 2))) log("intent", `initial token of ${fork} not revocable yet; it dies with the fork`);
          a.base = await this.forkBase(repo, fork);
          return t;
        },
        { onWait: () => (a.forkPolls = (a.forkPolls ?? 0) + 1) },
      );
      if (!a.base) throw new Error("the fork has no live branch yet");
      a.tokenId = token.id;
      a.tokenExpiresAt = Date.parse(token.expiresAt) || now + AGENT_TOKEN_TTL * 1000;
      a.trust = await ledger(this.env).trustOf([agentId, model, keyId]);
      await ledger(this.env).recordToken({
        tokenId: token.id, attempt: attemptId, intent: s.id, project: s.project, agent: agentId, model, key: keyId,
        repo: fork, scope: "write", expiresAt: a.tokenExpiresAt,
      });
      a.claimedAt = Date.now();
      if (!s.firstClaimAt) s.firstClaimAt = a.claimedAt;
    } catch (e) {
      delete s.attempts[attemptId];
      s.order = s.order.filter((x) => x !== attemptId);
      await trunk(this.env, s.project).release({ attemptId });
      const code = artifactsErrorCode(e);
      if (code !== "OP_BUDGET_EXCEEDED" && code !== "REPO_NOT_ALLOWED") {
        const gone = await artifacts(this.env, { cleanup: true }).delete(fork).catch(() => false);
        if (gone) await ledger(this.env).repoDeleted(fork);
      }
      log("intent", `claim fork failed for ${attemptId}: ${errMsg(e)}`);
      return reply(503, { error: `could not create the attempt fork: ${errMsg(e)}`, ...(code ? { code } : {}) }, { "retry-after": "5" });
    }
    // Review fix: the CRL check above ran before the fork and token existed, and a revocation (or a
    // winner / deadline) may have cancelled this attempt while we awaited. Re-check now that the
    // token is recorded: revoke() adds the CRL entry before it lists active tokens, so either this
    // check sees the entry or revoke() sees (and kills) the token. Never hand out a token for an
    // attempt that is already cancelled, and release its admission slot.
    const lateCrl = a.status === "claimed" ? await ledger(this.env).revokedAmong(principals) : null;
    if (a.status !== "claimed" || lateCrl) {
      const revoked = !!lateCrl || /^revoked/.test(a.reason ?? "");
      if (a.status === "claimed") {
        a.status = "cancelled";
        a.reason = `revoked (${lateCrl?.crlId ?? "crl"})`;
      }
      await this.revokeAgentToken(a, revoked ? "revoked while claiming" : "cancelled while claiming");
      await trunk(this.env, s.project).release({ attemptId });
      if (lateCrl && !s.excluded.includes(lateCrl.principal)) s.excluded.push(lateCrl.principal);
      await this.save();
      return revoked
        ? reply(403, { error: "principal revoked while the claim was in flight", principal: lateCrl?.principal ?? null, crlId: lateCrl?.crlId ?? null })
        : reply(409, { error: `attempt cancelled while claiming: ${a.reason ?? "cancelled"}`, status: s.status });
    }
    // REVIEW S6: possession-based auth for receipts, attempt reads and abandon (X-Agent-Id is
    // self-declared). Only the hash is stored; the secret is returned once, below.
    const attemptSecret = `ngat_${randomHex(32)}`;
    a.secretHash = await sha256Hex(attemptSecret);
    this.note("claimed", `${attemptId} ${agentId}`);
    await this.save();
    await this.tasks.add("expire", { attemptId }, a.tokenExpiresAt - Date.now() + 5_000, `expire:${attemptId}`);
    await this.schedulePoll();
    await this.publish("attempt.claimed", {
      attemptId, agent: agentId, model, key: keyId, base: a.base, fork, round: s.round, slots: this.slots(),
      forkMs: a.forkMs ?? null, forkReadyMs: a.forkReadyMs ?? null, forkPolls: a.forkPolls ?? 0,
    });
    // Symbol renames landed on the trunk at the fork's base (the ledger's map; every landed rename
    // when the base's landing is not recorded yet), so a recipe written against stable symbol ids
    // (path#name) can be authored on any base. Agents keep the entries their base has.
    const symbols: Record<string, string> = {};
    const L = ledger(this.env);
    const landed = (await L.renamesAtBase(s.project, a.base).catch(() => null)) ?? (await L.renames(s.project).catch(() => []));
    for (const r of landed) symbols[r.from] = r.to;
    return reply(200, {
      attemptId,
      intentId: s.id,
      remote,
      token: token.plaintext,
      tokenExpiresAt: new Date(a.tokenExpiresAt).toISOString(),
      // send as X-Attempt-Secret on /attempts/:id, /attempts/:id/pushed and /attempts/:id/abandon
      attemptSecret,
      base: a.base,
      branch: "live",
      round: s.round,
      intent: { id: s.id, key: s.key, title: s.title, goal: s.goal, scope: s.scope, visibleTests: s.visibleTests },
      feedback: s.lastFeedback,
      symbols,
      // After pushing, tell the Worker (it verifies the commit against the fork; Artifacts events are a second path).
      receipt: { method: "POST", path: `/attempts/${attemptId}/pushed`, headers: { "X-Attempt-Secret": "<attemptSecret>" }, body: { commit: "<40-hex commit you pushed to live>" } },
    });
  }

  /**
   * The fork's `live` tip. A real fork can answer get() before its refs are readable, so an empty
   * log() is retried briefly, then the refs are read over git (ls-refs) instead.
   */
  private async forkBase(repo: ArtifactsRepo, fork: string): Promise<string> {
    for (let i = 0; i < 3; i++) {
      const head = await retryInProgress(() => repo.log({ ref: "live", limit: 1 }), { timeoutMs: 15_000 });
      if (head[0]?.hash) return head[0].hash;
      await sleep(300 * (i + 1));
    }
    try {
      return (await this.git().lsRefs(fork))["refs/heads/live"] ?? "";
    } catch (e) {
      log("intent", `ls-refs on ${fork} failed: ${errMsg(e)}`);
      return "";
    }
  }

  // ---------------------------------------------------------------------------------------------
  // push events -> evaluation

  async onPush(ev: {
    repo: string; ref: string; before: string; after: string; eventTs?: string; receivedAt: number; via?: PushVia;
    receipt?: { claimed: string; matches: boolean; verifyMs: number; latencyMs: number | null };
  }): Promise<{ accepted: boolean; reason?: string; duplicate?: boolean }> {
    const s = this.s;
    if (!s) return { accepted: false, reason: "unknown intent" };
    const attemptId = ev.repo.slice(ev.repo.indexOf("--") + 2);
    const a = s.attempts[attemptId];
    if (!a) return { accepted: false, reason: "unknown attempt" };
    if (/^0+$/.test(ev.after)) return { accepted: false, reason: "ref deletion" };
    if (ev.ref !== "refs/heads/live") return { accepted: false, reason: `push to ${ev.ref} ignored (agents push live)` };
    const via: PushVia = ev.via ?? "webhook";
    if (a.pushCommit === ev.after && a.status !== "claimed") return { accepted: true, duplicate: true, reason: `already ${a.status} (first seen via ${a.pushVia ?? "webhook"})` };
    const latency = ev.eventTs ? Math.max(0, ev.receivedAt - Date.parse(ev.eventTs)) : null;
    if (a.status === "claimed") {
      a.status = "pushed";
      a.pushedAt = ev.receivedAt;
      a.pushCommit = ev.after;
      a.eventLatencyMs = latency;
      a.pushVia = via;
      a.receiptLatencyMs = ev.receipt?.latencyMs ?? null;
      a.verifyMs = ev.receipt?.verifyMs ?? null;
      this.note("pushed", `${attemptId} (${via})`);
      await this.save();
      await this.tasks.add("evaluate", { attemptId }, 0, `evaluate:${attemptId}`);
      await this.publish("attempt.pushed", {
        attemptId, agent: a.agent, model: a.model, commit: ev.after, via, eventLatencyMs: latency,
        ...(ev.receipt ? { receiptLatencyMs: ev.receipt.latencyMs, verifyMs: ev.receipt.verifyMs, receiptMatched: ev.receipt.matches } : {}),
      });
      return { accepted: true };
    }
    if (a.status === "pushed") {
      if (!acceptsLaterPush(a, { before: ev.before, after: ev.after, via })) return { accepted: false, reason: `stale push event (before ${ev.before.slice(0, 10)} is not the pending ${a.pushCommit?.slice(0, 10)})` };
      a.pushCommit = ev.after; // a newer push before evaluation started: judge the latest
      await this.save();
      return { accepted: true, reason: "superseded earlier push" };
    }
    return { accepted: false, reason: `attempt is ${a.status}` };
  }

  /**
   * Push receipt from the agent (POST /attempts/:id/pushed {commit}; MCP `report_push`). Not
   * trusted: the fork's refs are read over git (ls-refs, one info/refs request) and only the
   * commit really at the tip of `live` is evaluated. Idempotent with the event and poll paths.
   */
  async onReceipt(o: { attemptId: string; commit: string; pushedAt?: number | null; secret: string | null }): Promise<Reply> {
    const s = this.s;
    const a = s?.attempts[o.attemptId];
    if (!s || !a) return reply(404, { error: "unknown attempt" });
    const denied = await secretDenied(a, o.secret);
    if (denied) return denied;
    const commit = String(o.commit ?? "").toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(commit)) return reply(400, { error: "commit must be a full 40-hex object id" });
    if (a.status !== "claimed") {
      if (a.pushCommit === commit) return reply(200, { accepted: true, duplicate: true, verified: true, status: a.status, via: a.pushVia ?? null });
      if (a.status !== "pushed") return reply(409, { error: `attempt is ${a.status}`, status: a.status });
    }
    const t0 = Date.now();
    let tip: string | null = null;
    let lastError: string | null = null;
    for (let i = 0; i < 3; i++) {
      try {
        tip = (await this.git().lsRefs(a.fork))["refs/heads/live"] ?? null;
        lastError = null;
      } catch (e) {
        lastError = errMsg(e);
      }
      if (tip === commit) break;
      if (i < 2) await sleep(250 * (i + 1));
    }
    const verifyMs = Date.now() - t0;
    if (lastError && !tip) return reply(503, { error: `could not read the fork's refs: ${lastError}`, verified: false }, { "retry-after": "2" });
    if (!tip || tip === a.base) {
      return reply(409, { error: "live on your fork has not moved from the base: nothing to evaluate (receipt not verified)", verified: false, retryAfterSec: 2 }, { "retry-after": "2" });
    }
    const matches = tip === commit;
    const latencyMs = typeof o.pushedAt === "number" && o.pushedAt > 0 ? Math.max(0, Date.now() - o.pushedAt) : null;
    const r = await this.onPush({ repo: a.fork, ref: "refs/heads/live", before: a.base, after: tip, receivedAt: Date.now(), via: "receipt", receipt: { claimed: commit, matches, verifyMs, latencyMs } });
    if (!matches) {
      return reply(409, { error: "the claimed commit is not the tip of live on your fork; the actual tip is evaluated instead", verified: false, tip, accepted: r.accepted });
    }
    return reply(r.duplicate ? 200 : 202, { accepted: r.accepted, verified: true, commit: tip, verifyMs, ...(r.duplicate ? { duplicate: true } : {}), ...(r.reason ? { reason: r.reason } : {}) });
  }

  private pollMs(): number {
    return Math.max(0, numVar(this.env.PUSH_POLL_MS, 0));
  }

  private async schedulePoll(): Promise<void> {
    const ms = this.pollMs();
    if (ms > 0 && !(await this.tasks.has("poll"))) await this.tasks.add("poll", {}, ms, "poll");
  }

  /**
   * Fallback for lost receipts and events: every PUSH_POLL_MS, read the refs of forks whose attempt
   * is still `claimed` (one info/refs request each) and treat a moved `live` as a push.
   */
  private async poll(): Promise<void> {
    const s = this.s;
    if (!s) return;
    const ms = this.pollMs();
    if (!ms) return;
    const waiting = Object.values(s.attempts).filter((a) => a.status === "claimed" && Date.now() - a.claimedAt >= ms / 2);
    for (const a of waiting) {
      try {
        const tip = (await this.git().lsRefs(a.fork))["refs/heads/live"];
        if (tip && tip !== a.base && a.status === "claimed") {
          await this.onPush({ repo: a.fork, ref: "refs/heads/live", before: a.base, after: tip, receivedAt: Date.now(), via: "poll" });
        }
      } catch (e) {
        log("intent", `poll of ${a.fork} failed: ${errMsg(e)}`);
      }
    }
    if (Object.values(s.attempts).some((a) => a.status === "claimed")) await this.tasks.add("poll", {}, ms, "poll");
  }

  override async alarm(): Promise<void> {
    await this.tasks.runDue((t) => this.runTask(t));
  }

  private async runTask(t: Task): Promise<void> {
    const p = (t.payload ?? {}) as { attemptId?: string; round?: number };
    if (t.kind === "evaluate" && p.attemptId) return this.evaluateAttempt(p.attemptId, t.tries ?? 0);
    if (t.kind === "decide") return this.decide();
    if (t.kind === "deadline") return this.deadline(p.round ?? 0);
    if (t.kind === "expire" && p.attemptId) return this.expire(p.attemptId);
    if (t.kind === "poll") return this.poll();
  }

  /** The intent as handed to the agent at claim time (what its recipe saw as ctx.intent). */
  private claimIntent(): { id: string; title: string; [k: string]: unknown } {
    const s = this.s!;
    return { id: s.id, key: s.key, title: s.title, goal: s.goal, scope: s.scope, visibleTests: s.visibleTests };
  }

  /**
   * Landed renames that are ancestors of `base`: the symbol map an informed agent ran its recipe
   * with. Usually the ledger answers directly (base is a landing still on the trunk, and landings
   * reach the trunk in seq order); otherwise (the seed, a base from before a rewrite, a landing not
   * recorded yet) base's history is walked in an engine with the fork's full history, since an
   * evaluation fetches only the attempt and its base.
   */
  private async renamesAtBase(base: string, fork: string): Promise<{ from: string; to: string }[]> {
    if (!base) return [];
    const L = ledger(this.env);
    const atBase = await L.renamesAtBase(this.s!.project, base);
    if (atBase) return atBase.map((r) => ({ from: r.from, to: r.to }));
    const all = await L.renames(this.s!.project);
    if (!all.length) return [];
    const git = makeGit({ env: this.env, tokens: this.tokens, readScope: "read" });
    try {
      await git.fetchRef(fork, "live");
      const out: { from: string; to: string }[] = [];
      for (const r of all) {
        try {
          if (await git.isAncestor(r.commit, base)) out.push({ from: r.from, to: r.to });
        } catch {
          /* not in this attempt's history */
        }
      }
      return out;
    } finally {
      git.dispose?.();
    }
  }

  /**
   * Judge a pushed attempt. Idempotent and retried by the task scheduler (REVIEW #13): transient
   * failures throw (retry with backoff); after EVAL_TRIES runs the attempt is rejected with
   * evaluation-error. A run that crashed after its verdict was saved resumes at settleAttempt().
   */
  private async evaluateAttempt(attemptId: string, tries = 0): Promise<void> {
    const s = this.s;
    const a = s?.attempts[attemptId];
    if (!s || !a || !a.pushCommit) return;
    if ((a.status === "rejected" || a.status === "passed") && a.evidence && !a.settled) return this.settleAttempt(a);
    if (a.status !== "pushed" && a.status !== "evaluating") return;
    if (a.status === "pushed") {
      a.status = "evaluating";
      await this.save();
      await this.publish("attempt.evaluating", { attemptId, agent: a.agent });
    }
    const t0 = Date.now();
    let evidence: Evidence;
    let feedback: AgentFeedback;
    let agentReason: string | null = null;
    let changes: CarriedEntry[] | null = null;
    let fetchMs = 0;
    try {
      if (testHooksEnabled(this.env) && takeFault(s.faults, "evaluate")) {
        await this.save();
        throw new Error("injected fault: evaluate (test hook)");
      }
      // Shallow fetch: the attempt's commit and its base (depth 2), not the trunk's whole history.
      // An attempt pushed as several commits falls back to a full fetch in a fresh engine.
      const tf = Date.now();
      let git = this.freshGit();
      let tip = await git.fetchRef(a.fork, "live", { depth: 2 });
      let commit = a.pushCommit;
      // The attempt's tree and its base's whole tree (attestation replays on the base; the test
      // policy judges every pre-existing test against it).
      const readBoth = async (g: GitOps) => {
        let c = commit;
        let t: Files;
        try {
          t = await g.readFiles(c);
        } catch {
          if (!tip) throw new Error("attempt branch is gone");
          c = tip;
          t = await g.readFiles(c);
        }
        return { c, t, b: a.base ? await g.readFiles(a.base) : {} };
      };
      let got: { c: string; t: Files; b: Files };
      try {
        got = await readBoth(git);
      } catch {
        git = this.freshGit();
        tip = await git.fetchRef(a.fork, "live");
        got = await readBoth(git);
      }
      commit = got.c;
      const tree: Files = got.t;
      const baseTree: Files = got.b;
      fetchMs = Date.now() - tf;
      // The attempt's changes against its base: exactly the pushed tree judged (and attested) here.
      // A winner hands them to the trunk, which rebuilds this tree instead of fetching the fork.
      if (a.base) changes = await git.diffEntries(a.base, commit, { exclude: [".holdout/"] }).catch(() => null);
      const symbols = await this.renamesAtBase(a.base, a.fork);
      await this.tokens.drop(a.fork, "read");
      const hidden = await trunk(this.env, s.project).hiddenTests(s.id);
      const split = splitTree(tree);
      const baseSplit = splitTree(baseTree);
      const flags: string[] = []; // agent-visible flags: derived from the attempt's own content only
      const meta = split.meta ?? {};
      if (!split.meta) flags.push("missing-meta");
      else {
        if (meta.intentId !== undefined && meta.intentId !== s.id) flags.push("identity-mismatch:intent");
        if (meta.attemptId !== undefined && meta.attemptId !== a.id) flags.push("identity-mismatch:attempt");
        if (meta.agentId !== undefined && meta.agentId !== a.agent) flags.push("identity-mismatch:agent");
      }
      const recipeKind = String(meta.recipeKind ?? "codemod");

      // REVIEW #12: replay the recipe on the base in a Dynamic Worker and compare with the pushed
      // tree. A codemod that does not reproduce its tree is flagged (non-blocking) and is never
      // replayed later; only an attested replay supplies renames (REVIEW #11).
      const attestation = await attestRecipe(this.env.LOADER, {
        recipe: split.recipe ? { source: split.recipe, kind: recipeKind } : null,
        base: baseTree, pushed: tree, intent: this.claimIntent(), baseCommit: a.base, symbols,
      });
      if (split.recipe && recipeKind === "codemod" && attestation.status !== "match") flags.push("recipe-mismatch");

      // REVIEW #5: pre-existing repo tests are judged against the base. Deleted files and files
      // changed outside the intent's test scope (unless the change is only platform-verified
      // renames) are flagged and run in their BASE version; in-scope edits run as edited, are
      // recorded, and must not register fewer tests or execute fewer assertions.
      const tp = classifyTestChanges(baseTree, tree, { inScope: testScopeOf(s.scope), renames: attestation.status === "match" ? attestation.renames : [] });
      if (tp.deleted.length) flags.push("tests-deleted");
      if (tp.outOfScope.length) flags.push("tests-weakened");
      const resolved = resolveRepoTests(baseTree, tree, tp);
      // Integration tests are full-check only (stage 2), except ones this attempt edited in scope:
      // an edited test must pass the attempt's own code.
      const repoTests: Files = {};
      for (const [p, src] of Object.entries(resolved.tests)) if (!isIntegrationTest(p) || tp.inScope.includes(p)) repoTests[p] = src;
      const repoTestsDelta = countTests(split.repoTests) - countTests(baseSplit.repoTests);

      // REVIEW #4: the visible run (attempt code + repo/visible/post tests) and the sealed holdout
      // run (attempt source modules + hidden tests only) are separate Dynamic Workers.
      const suite = buildSuite(tree, [{ intentId: s.id, tag: s.tag, visible: s.visibleTests, hidden, post: split.post }], { tagPaths: false, repoTests });
      const r = await runSuite(this.env.LOADER, this.sem, suite);
      if (r.raw.phase === "integrity" || r.raw.suspicious) flags.push("integrity"); // review fix: tamper signals count too
      let census: CensusFinding[] = [];
      if (tp.inScope.length) {
        const baseTests: Files = {};
        const bt = repoTestFiles(baseTree);
        for (const p of tp.inScope) baseTests[p] = bt[p];
        const baseCounts = await runCensus(this.env.LOADER, this.sem, baseTree, baseTests);
        census = compareCensus(tp.inScope, baseCounts, countsByFile(r.raw));
        if (census.some((c) => c.weakened) && !flags.includes("tests-weakened")) flags.push("tests-weakened");
      }
      const evidenceFlags = [...flags];
      if (r.holdout.integrity) evidenceFlags.push("holdout-integrity"); // operator only: the agent sees one bit
      const own = r.perOwner[s.id];
      const visible = { passed: r.raw.visible.passed, total: r.raw.visible.total };
      const hiddenC = { passed: r.holdout.passed, total: r.holdout.total };
      const gap = hiddenC.total > 0 ? +(rate(visible) - rate(hiddenC)).toFixed(3) : 0;
      const overfit = gap >= OVERFIT_GAP;
      const ds = diffStats(withoutHoldout(baseTree), withoutHoldout(tree));
      const nonBlocking = (f: string) => f === "recipe-mismatch" || (f === "missing-meta" && !!split.recipe);
      const ok = r.ok && evidenceFlags.filter((f) => !nonBlocking(f)).length === 0;
      evidence = {
        attemptId: a.id,
        commit,
        base: a.base,
        visible,
        hidden: hiddenC,
        postconditions: own?.post?.total ? own.post : null,
        goodhartGap: gap,
        repoTestsDelta,
        diffStats: ds,
        durationMs: r.durationMs,
        evaluator: r.raw.harness,
        inputsHash: r.inputsHash,
        ok,
        flags: overfit ? [...evidenceFlags, "overfit"] : evidenceFlags,
        ...(r.raw.phase ? { phase: r.raw.phase } : {}),
        attestation,
        testPolicy: { deleted: tp.deleted, outOfScope: tp.outOfScope, renamed: tp.renamed, inScope: census, added: tp.added, ranBase: resolved.ranBase },
        holdout: r.holdout.ran ? { ...(r.holdout.phase ? { phase: r.holdout.phase } : {}), integrity: r.holdout.integrity } : null,
      };
      feedback = feedbackFrom(r, suite, flags.filter((f) => f !== "missing-meta"));
      feedback.verdict = ok ? "accepted" : "rejected";
      const weakened = census.filter((c) => c.weakened).map((c) => ({ path: c.path, why: c.why ?? "weakened" }));
      if (tp.deleted.length || tp.outOfScope.length || weakened.length) feedback.testPolicy = { deleted: tp.deleted, outOfScope: tp.outOfScope, weakened };
      if (split.recipe && attestation.status !== "match") feedback.attestation = { status: attestation.status, ...(attestation.differs ? { differs: attestation.differs } : {}), ...(attestation.error ? { error: attestation.error } : {}) };
      agentReason = ok ? null : agentReasonFor(flags.filter((f) => !nonBlocking(f)), r);
      a.recipe = split.recipe ? { source: split.recipe, hash: "sha256:" + (await sha256Hex(split.recipe)), kind: recipeKind } : null;
      a.post = split.post;
      a.summary = String(meta.summary ?? "").split("\n")[0].slice(0, 200);
      a.meta = split.meta;
      a.changes = ok ? changes : null;
    } catch (e) {
      const msg = errMsg(e);
      if (tries + 1 < EVAL_TRIES && a.status === "evaluating") {
        log("intent", `evaluation of ${attemptId} failed (run ${tries + 1}), will retry: ${msg}`);
        throw e; // at-least-once: the task scheduler retries with backoff
      }
      log("intent", `evaluation of ${attemptId} failed: ${msg}`);
      evidence = {
        attemptId: a.id, commit: a.pushCommit, base: a.base, visible: { passed: 0, total: 0 }, hidden: { passed: 0, total: 0 },
        postconditions: null, goodhartGap: 0, repoTestsDelta: 0, diffStats: { files: 0, added: 0, removed: 0, paths: [] },
        durationMs: Date.now() - t0, evaluator: "none", inputsHash: "", ok: false, flags: ["evaluation-error"], phase: "infrastructure",
      };
      feedback = { verdict: "rejected", visible: { passed: 0, total: 0, failures: [] }, holdout: "not-run", flags: ["evaluation-error"], error: "the evaluator could not read the attempt" };
      agentReason = "evaluation-error";
    }

    this.gitOps?.dispose?.();
    this.gitOps = null; // release the attempt's objects
    if (a.status !== "evaluating") return; // cancelled while we were evaluating (winner chosen, revoked)
    a.evidence = evidence;
    a.feedback = feedback;
    a.agentReason = agentReason;
    a.evaluatedAt = Date.now();
    a.evaluationMs = a.evaluatedAt - t0;
    const overfit = evidence.flags.includes("overfit");
    if (!evidence.ok) {
      a.status = "rejected";
      a.reason = overfit
        ? "overfit: passes visible tests, fails hidden holdouts"
        : evidence.flags.filter((f) => f !== "recipe-mismatch").length ? evidence.flags.join(", ") : evidence.hidden.passed < evidence.hidden.total || evidence.holdout?.phase ? "holdout rejected" : "visible tests failed";
      this.note("rejected", `${attemptId}: ${a.reason}`);
    } else {
      a.status = "passed";
      this.note("passed", attemptId);
      if (!s.windowOpenedAt) s.windowOpenedAt = Date.now();
    }
    await this.save();
    await this.publish("attempt.evaluated", {
      attemptId, agent: a.agent, model: a.model, visible: evidence.visible, hidden: evidence.hidden, goodhartGap: evidence.goodhartGap,
      ok: evidence.ok, flags: evidence.flags, diff: { files: evidence.diffStats.files, added: evidence.diffStats.added, removed: evidence.diffStats.removed },
      evalMs: evidence.durationMs, totalMs: a.evaluationMs, fetchMs, attestation: evidence.attestation?.status ?? null,
    });
    await this.settleAttempt(a);
  }

  /** Side effects of a verdict; idempotent (re-run after a crash), trust adjusted at most once. */
  private async settleAttempt(a: Attempt): Promise<void> {
    const s = this.s!;
    const ev = a.evidence;
    if (!ev || a.settled) return;
    const principals = [a.agent, a.model, a.key];
    const L = ledger(this.env);
    const overfit = ev.flags.includes("overfit");
    if (!a.trustApplied) {
      a.trustApplied = true;
      await this.save();
      if (!ev.ok) {
        const tampered = ev.flags.includes("integrity") || ev.flags.includes("holdout-integrity");
        await L.adjustTrust(principals, overfit ? -0.15 : tampered ? -0.3 : -0.03, overfit ? "overfit" : "rejection");
      }
      // REVIEW #12: a recipe that does not reproduce its tree costs trust, win or lose
      if (ev.flags.includes("recipe-mismatch")) await L.adjustTrust(principals, -0.1, "mismatch");
      if (a.status === "rejected") {
        await this.publish("attempt.rejected", { attemptId: a.id, agent: a.agent, model: a.model, reason: a.reason, goodhartGap: ev.goodhartGap, overfit, slots: this.slots() });
      }
    }
    if (a.status === "rejected") {
      await this.revokeAgentToken(a, "rejected");
      await trunk(this.env, s.project).release({ attemptId: a.id });
      await this.checkExhausted();
    } else if (a.status === "passed" && s.status === "open") {
      if (!(await this.tasks.has("decide"))) await this.tasks.add("decide", {}, s.budget.tieWindowMs, "decide");
    }
    a.settled = true;
    await this.save();
  }

  /** Close the evaluation window: pick the winner among passing attempts. */
  private async decide(): Promise<void> {
    const s = this.s;
    if (!s) return;
    // A previous run saved the winner but did not finish handing it to the trunk (crash, RPC
    // error): resume instead of stranding the intent in `landing` (REVIEW #13).
    if (s.status === "landing" && s.winner && s.landingSteps && !s.landingSteps.enqueued) return this.finishWin();
    if (s.status !== "open") return;
    const cands = this.roundAttempts().filter((a) => a.status === "passed");
    if (cands.length === 0) return;
    // The evaluation window: attempts claimed before the first pass get judged too (bounded by
    // evalWindowMs), so a race's outcome does not depend on whose git push happened to be faster.
    const opened = s.windowOpenedAt ?? Date.now();
    const pending = this.roundAttempts().filter((a) => ACTIVE.includes(a.status) && a.claimedAt <= opened);
    if (pending.length && Date.now() - opened < (s.budget.evalWindowMs ?? DEFAULT_BUDGET.evalWindowMs)) {
      await this.tasks.add("decide", {}, 100, "decide");
      return;
    }
    s.windowOpenedAt = null;
    const size = (a: Attempt) => (a.evidence ? a.evidence.diffStats.added + a.evidence.diffStats.removed : 1e9);
    cands.sort((x, y) => size(x) - size(y) || y.trust - x.trust || (x.pushedAt ?? 0) - (y.pushedAt ?? 0));
    const w = cands[0];
    const tieBreak = cands.length > 1 ? (size(cands[0]) !== size(cands[1]) ? "smaller diff" : cands[0].trust !== cands[1].trust ? "higher trust" : "earlier push") : null;
    w.status = "won";
    s.status = "landing";
    s.winner = w.id;
    s.wonAt = Date.now();
    const losers: Attempt[] = [];
    for (const a of this.roundAttempts()) {
      if (a.id === w.id) continue;
      if (a.status === "passed" || ACTIVE.includes(a.status)) {
        a.status = "cancelled";
        a.reason = a.evidence ? `lost tie-break (${tieBreak})` : "cancelled: another attempt won";
        losers.push(a);
      }
    }
    this.note("won", `${w.id} ${w.agent}`);
    s.landingSteps = { trust: false, published: false, enqueued: false, tieBreak, candidates: cands.length, losers: losers.map((l) => l.id) };
    await this.save();
    await this.tasks.cancel("deadline");
    if (testHooksEnabled(this.env) && takeFault(s.faults, "decide:after-save")) {
      await this.save();
      throw new Error("injected fault: decide crashed after saving the winner (test hook)");
    }
    await this.finishWin();
  }

  /** Hand the saved winner to the trunk. Every step is idempotent or guarded by landingSteps. */
  private async finishWin(): Promise<void> {
    const s = this.s!;
    const st = s.landingSteps!;
    const w = s.attempts[s.winner!];
    if (!w) return;
    if (!st.trust) {
      st.trust = true;
      await this.save();
      await ledger(this.env).adjustTrust([w.agent, w.model, w.key], +0.03, "win");
    }
    if (!st.published) {
      st.published = true;
      await this.save();
      await this.publish("intent.won", {
        attemptId: w.id, agent: w.agent, model: w.model, candidates: st.candidates, tieBreak: st.tieBreak, cancelled: st.losers,
        visible: w.evidence?.visible, hidden: w.evidence?.hidden, goodhartGap: w.evidence?.goodhartGap, msFromCreate: (s.wonAt ?? Date.now()) - s.roundStartedAt,
        attestation: w.evidence?.attestation?.status ?? null,
      });
    }
    for (const id of st.losers) {
      const l = s.attempts[id];
      if (!l) continue;
      await this.revokeAgentToken(l, "cancelled");
      await trunk(this.env, s.project).release({ attemptId: l.id });
    }
    await this.revokeAgentToken(w, "won");
    const trunkFaults = s.faults ? Object.fromEntries(Object.entries(s.faults).filter(([k, v]) => k.startsWith("land:") && v > 0)) : {};
    const winner: Winner = {
      project: s.project,
      intentId: s.id,
      intentKey: s.key,
      tag: s.tag,
      title: s.title,
      attemptId: w.id,
      agent: w.agent,
      model: w.model,
      key: w.key,
      fork: w.fork,
      base: w.base,
      commit: w.evidence!.commit,
      recipe: w.recipe,
      post: w.post,
      summary: w.summary || s.title,
      evidence: w.evidence!,
      visibleTests: s.visibleTests,
      meta: w.meta,
      round: s.round,
      queuedAt: Date.now(),
      changes: w.changes ?? null,
      goal: s.goal,
      scope: s.scope,
      risk: s.risk ?? "normal",
      supersedes: [...(s.supersedes ?? [])],
      ...(Object.keys(trunkFaults).length ? { faults: trunkFaults } : {}),
    };
    await trunk(this.env, s.project).enqueue(winner); // idempotent on the trunk side
    st.enqueued = true;
    w.changes = undefined; // handed to the trunk; not kept in this intent's state
    await this.save();
  }

  private async checkExhausted(): Promise<void> {
    const s = this.s!;
    if (s.status !== "open") return;
    const sl = this.slots();
    const anyLive = this.roundAttempts().some((a) => ACTIVE.includes(a.status) || a.status === "passed");
    if (!anyLive && sl.used >= s.budget.maxAttempts) {
      await this.needsReplan(`budget exhausted: ${sl.used} attempts, none passed`);
    }
  }

  private async needsReplan(reason: string, detail?: unknown): Promise<void> {
    const s = this.s!;
    s.status = "needs-replan";
    s.lastFeedback = { round: s.round, reason, ...(detail !== undefined ? { detail } : {}) };
    this.note("needs-replan", reason);
    for (const a of this.roundAttempts()) {
      if (ACTIVE.includes(a.status)) {
        a.status = "cancelled";
        a.reason = "intent needs re-plan";
        await this.revokeAgentToken(a, "needs-replan");
        await trunk(this.env, s.project).release({ attemptId: a.id });
      }
    }
    await this.save();
    await this.tasks.cancel("deadline");
    await this.publish("intent.needs_replan", { reason, round: s.round });
  }

  private async deadline(round: number): Promise<void> {
    const s = this.s;
    if (!s || s.status !== "open" || round !== s.round) return;
    const busy = this.roundAttempts().filter((a) => a.status === "passed" || a.status === "evaluating" || a.status === "pushed");
    if (busy.length) {
      // Judge what was already pushed. Self-repair (REVIEW #13): re-arm an evaluation or decision
      // whose task is gone, and cap the postponements instead of re-arming forever.
      for (const a of busy) {
        if ((a.status === "pushed" || a.status === "evaluating") && !(await this.tasks.has(`evaluate:${a.id}`))) await this.tasks.add("evaluate", { attemptId: a.id }, 0, `evaluate:${a.id}`);
        if (a.status === "passed" && !a.settled) await this.settleAttempt(a);
      }
      if (busy.some((a) => a.status === "passed") && !(await this.tasks.has("decide"))) await this.tasks.add("decide", {}, 0, "decide");
      s.deadlineExtensions = (s.deadlineExtensions ?? 0) + 1;
      if (s.deadlineExtensions <= MAX_DEADLINE_EXTENSIONS) {
        await this.save();
        await this.tasks.add("deadline", { round }, 5_000, "deadline");
        return;
      }
      const stalled = busy.filter((a) => a.status !== "passed");
      for (const a of stalled) {
        a.status = "expired";
        a.reason = "evaluation stalled past the deadline";
        await this.revokeAgentToken(a, "stalled");
        await trunk(this.env, s.project).release({ attemptId: a.id });
        await this.tasks.cancel(`evaluate:${a.id}`);
      }
      this.note("deadline", `${stalled.length} stalled attempt(s) expired after ${MAX_DEADLINE_EXTENSIONS} postponements`);
      await this.save();
      await this.publish("task.failed", { task: "deadline", reason: "evaluation stalled past the deadline", attempts: stalled.map((a) => a.id) });
      if (busy.some((a) => a.status === "passed")) return; // the pending decide picks the winner
    }
    await this.needsReplan(`deadline: no winner within ${s.budget.deadlineMs} ms`);
  }

  private async expire(attemptId: string): Promise<void> {
    const s = this.s;
    const a = s?.attempts[attemptId];
    if (!s || !a || a.status !== "claimed") return;
    a.status = "expired";
    a.reason = "token expired before a push";
    await this.save();
    await this.tokens.drop(a.fork, "read"); // a read token the receipt/poll path may have minted
    await this.publish("attempt.rejected", { attemptId, agent: a.agent, reason: a.reason, slots: this.slots() });
    await trunk(this.env, s.project).release({ attemptId });
    await this.checkExhausted();
  }

  /**
   * The agent gives a claimed attempt back before pushing (e.g. its recipe needs re-planning on
   * the claimed base). The slot is freed like a rejection (budget-adaptive racing opens another
   * one while attempts < maxAttempts; an exhausted budget goes to needs-replan). An agent's word
   * never ends an intent by itself.
   */
  async abandon(o: { attemptId: string; agentId: string; reason?: string; secret: string | null }): Promise<Reply> {
    const s = this.s;
    const a = s?.attempts[o.attemptId];
    if (!s || !a) return reply(404, { error: "unknown attempt" });
    const denied = await secretDenied(a, o.secret);
    if (denied) return denied;
    if (a.agent !== o.agentId) return reply(403, { error: "not your attempt" });
    if (a.status !== "claimed") return reply(409, { error: `attempt is ${a.status}`, status: a.status });
    a.status = "abandoned";
    a.reason = `abandoned by the agent: ${String(o.reason ?? "no reason given").replace(/art_v\d+_[A-Za-z0-9_]+/g, "[redacted-token]").slice(0, 300)}`;
    this.note("abandoned", `${a.id}: ${a.reason}`);
    await this.save();
    await this.tasks.cancel(`expire:${a.id}`);
    await this.publish("attempt.abandoned", { attemptId: a.id, agent: a.agent, model: a.model, reason: a.reason, slots: this.slots() });
    await this.revokeAgentToken(a, "abandoned");
    await this.tokens.drop(a.fork, "read"); // a read token the receipt/poll path may have minted
    await trunk(this.env, s.project).release({ attemptId: a.id });
    await this.checkExhausted();
    return reply(200, { attemptId: a.id, status: a.status, slots: this.slots() });
  }

  private async revokeAgentToken(a: Attempt, reason: string): Promise<void> {
    if (!a.tokenId) return;
    const id = a.tokenId;
    try {
      const ok = await withRepo(artifacts(this.env, { cleanup: true }), a.fork, (repo) => revokeWithRetry(repo, id, 2), { ready: false });
      if (!ok) log("intent", `token of ${a.id} was not found when revoking it (already expired or revoked)`);
    } catch (e) {
      if (!isArtifactsError(e, "NOT_FOUND")) log("intent", `revoke token for ${a.id} failed: ${errMsg(e)}`);
    }
    await ledger(this.env).tokenRevoked(id, reason);
  }

  // ---------------------------------------------------------------------------------------------
  // callbacks from the trunk integrator

  async landed(o: { attemptId: string; commit: string; rederived: boolean; at: number; gate?: IntentState["gate"] }): Promise<void> {
    const s = this.s;
    if (!s) return;
    const a = s.attempts[o.attemptId];
    if (a) {
      a.status = "landed";
      a.landedCommit = o.commit;
    }
    s.status = "live";
    s.landedCommit = o.commit;
    s.liveAt = o.at;
    s.review = null;
    s.gate = o.gate ?? null;
    this.note(o.rederived ? "landed (re-derived)" : "landed", `${o.commit.slice(0, 10)}${o.gate ? ` (${o.gate.decision}${o.gate.reviewer ? ` by ${o.gate.reviewer}` : ""})` : ""}`);
    await this.save();
  }

  // ---------------------------------------------------------------------------------------------
  // review by exception (callbacks from the trunk integrator)

  /** The review gate parked the winner: a human must approve or reject it. */
  async awaitingReview(o: { reviewId: string; kind: "gate" | "contract"; p: number | null; threshold: number | null; reason: string }): Promise<void> {
    const s = this.s;
    if (!s) return;
    if (o.kind === "gate") s.status = "awaiting-review";
    s.review = { id: o.reviewId, kind: o.kind, p: o.p, threshold: o.threshold, reason: o.reason, at: Date.now() };
    this.note(o.kind === "gate" ? "awaiting review" : "contract review offered", `${o.reviewId}: ${o.reason}`.slice(0, 300));
    await this.save();
  }

  /**
   * A human approved the review: the winner goes back through the landing pipeline. For a contract
   * review the broken contracts become superseded by this intent. Returns false (and changes
   * nothing) when the intent is no longer waiting for this review.
   */
  async reviewApproved(o: { reviewId: string; kind: "gate" | "contract"; attemptId: string; reviewer: string; supersedes?: string[] }): Promise<boolean> {
    const s = this.s;
    if (!s || s.review?.id !== o.reviewId) return false;
    const a = s.attempts[o.attemptId];
    if (!a) return false;
    if (o.kind === "gate" && (s.status !== "awaiting-review" || s.winner !== o.attemptId)) return false;
    if (o.kind === "contract" && s.status !== "needs-replan") return false;
    if (o.supersedes?.length) s.supersedes = [...new Set([...(s.supersedes ?? []), ...o.supersedes])];
    s.status = "landing";
    s.winner = o.attemptId;
    a.status = "won";
    a.reason = `approved in review by ${o.reviewer}`;
    s.review = null;
    this.note("review approved", `${o.reviewId} by ${o.reviewer}`);
    await this.save();
    return true;
  }

  /** A human rejected the review: back to agents with the reviewer's feedback. False when no longer waiting for it. */
  async reviewRejected(o: { reviewId: string; reason: string; exclude: string[]; detail?: unknown }): Promise<boolean> {
    const s = this.s;
    if (!s || !s.review || s.review.id !== o.reviewId) return false;
    if (s.review.kind === "gate" && s.status !== "awaiting-review") return false;
    if (s.review.kind === "contract" && s.status !== "needs-replan") return false;
    await this.reopen({ reason: o.reason, cause: "review", exclude: o.exclude, detail: o.detail, attemptStatus: "rejected" });
    return true;
  }

  /** A later landed intent superseded this intent's contract (display only; the trunk decides what is enforced). */
  async superseded(o: { by: string; byKey: string | null; title: string; commit: string }): Promise<void> {
    const s = this.s;
    if (!s) return;
    s.supersededBy = { id: o.by, key: o.byKey, title: o.title, commit: o.commit, at: Date.now() };
    this.note("superseded", `by ${o.byKey ?? o.by}`);
    await this.save();
    await this.publish("intent.superseded", { by: o.by, byKey: o.byKey, byTitle: o.title, commit: o.commit });
  }

  async verified(o: { commit: string; at: number }): Promise<void> {
    const s = this.s;
    if (!s || s.landedCommit !== o.commit) return;
    s.status = "verified";
    s.verifiedAt = o.at;
    const a = s.winner ? s.attempts[s.winner] : null;
    if (a && a.status === "landed") a.status = "verified";
    this.note("verified", o.commit.slice(0, 10));
    await this.save();
    await trunk(this.env, s.project).release({ attemptId: s.winner ?? "" });
  }

  /** The landed commit was rebuilt with a new id (eviction of an earlier culprit). */
  async rebased(o: { from: string; to: string }): Promise<void> {
    const s = this.s;
    if (!s || s.landedCommit !== o.from) return;
    s.landedCommit = o.to;
    const a = s.winner ? s.attempts[s.winner] : null;
    if (a) a.landedCommit = o.to;
    await this.save();
  }

  /** The landed commit left live (bisection culprit or revocation collateral) and is being re-derived. */
  async requeued(o: { reason: string; commit: string; cause: "bisect" | "revoke" }): Promise<void> {
    const s = this.s;
    if (!s) return;
    const a = s.winner ? s.attempts[s.winner] : null;
    if (a) {
      a.status = "won";
      a.reason = `re-deriving: ${o.reason}`;
      a.landedCommit = null;
    }
    s.status = "landing";
    s.landedCommit = null;
    s.liveAt = null;
    s.verifiedAt = null;
    this.note(o.cause === "bisect" ? "evicted, re-deriving" : "collateral, re-deriving", o.reason);
    await this.save();
    await this.publish("intent.requeued", { cause: o.cause, reason: o.reason, commit: o.commit });
  }

  /**
   * Back to agents: a landing conflict that re-derive could not fix, a bisection culprit, or a
   * revocation. Starts a new round; revoked principals are excluded from it.
   */
  async reopen(o: { reason: string; cause: "conflict" | "bisect" | "revoke" | "rederive-failed" | "needs-replan" | "policy" | "review" | "contract"; exclude?: string[]; detail?: unknown; attemptStatus?: AttemptStatus; replan?: boolean; review?: IntentState["review"] }): Promise<void> {
    const s = this.s;
    if (!s) return;
    const prev = s.winner ? s.attempts[s.winner] : null;
    if (prev && !["rejected", "cancelled", "expired"].includes(prev.status)) {
      prev.status = o.attemptStatus ?? (o.cause === "revoke" ? "revoked" : o.cause === "bisect" || o.cause === "contract" ? "evicted" : o.cause === "review" ? "rejected" : "reopened");
      prev.reason = o.reason;
      // a human rejection is visible feedback (already scrubbed of hidden names): the attempt view shows it
      if (o.cause === "review") prev.agentReason = o.reason;
    }
    if (prev) await trunk(this.env, s.project).release({ attemptId: prev.id });
    for (const p of o.exclude ?? []) if (!s.excluded.includes(p)) s.excluded.push(p);
    s.lastFeedback = { round: s.round, reason: o.reason, ...(o.detail !== undefined ? { detail: o.detail } : {}) };
    // a contract break offers a review (approve the supersession); anything else clears a stale one
    s.review = o.review ?? null;
    s.gate = null;
    if (o.replan) {
      s.winner = null;
      await this.needsReplan(o.reason, o.detail);
      return;
    }
    s.round++;
    s.roundStartedAt = Date.now();
    s.windowOpenedAt = null;
    s.deadlineExtensions = 0;
    s.landingSteps = null;
    s.status = "open";
    s.winner = null;
    s.landedCommit = null;
    s.liveAt = null;
    s.verifiedAt = null;
    this.note("reopened", `${o.cause}: ${o.reason}`);
    await this.save();
    await this.tasks.add("deadline", { round: s.round }, s.budget.deadlineMs, "deadline");
    await this.publish("intent.reopened", { cause: o.cause, reason: o.reason, round: s.round, excluded: s.excluded });
  }

  /** Revocation step 1: cancel open attempts by a revoked principal (their tokens die, pushes get 401). */
  async cancelPrincipal(o: { principal: string; crlId: string }): Promise<string[]> {
    const s = this.s;
    if (!s) return [];
    const hit: string[] = [];
    for (const a of Object.values(s.attempts)) {
      if (![a.agent, a.model, a.key].includes(o.principal)) continue;
      if (ACTIVE.includes(a.status) || a.status === "passed") {
        a.status = "cancelled";
        a.reason = `revoked (${o.crlId})`;
        hit.push(a.id);
        await this.revokeAgentToken(a, `revoked ${o.crlId}`);
        await trunk(this.env, s.project).release({ attemptId: a.id });
      }
    }
    // The global CRL already refuses future claims; mark the exclusion only where the principal worked.
    const touched = Object.values(s.attempts).some((a) => [a.agent, a.model, a.key].includes(o.principal));
    if (touched && !s.excluded.includes(o.principal)) s.excluded.push(o.principal);
    if (hit.length) this.note("revoked attempts", hit.join(","));
    await this.save();
    return hit;
  }

  // ---------------------------------------------------------------------------------------------
  // views

  /** Agent-facing attempt status: visible feedback in full, holdouts as one bit. waitMs: long-poll until decided. */
  async attempt(attemptId: string, waitMs = 0, secret: string | null = null): Promise<Reply> {
    {
      const a = this.s?.attempts[attemptId];
      if (!a) return reply(404, { error: "unknown attempt" });
      const denied = await secretDenied(a, secret); // checked before any long-poll
      if (denied) return denied;
    }
    const undecided = () => {
      const a = this.s?.attempts[attemptId];
      return !!a && (ACTIVE.includes(a.status) || a.status === "passed");
    };
    let waited = false;
    if (waitMs > 0 && undecided()) {
      const until = Date.now() + Math.min(waitMs, 25_000);
      while (undecided() && Date.now() < until) {
        let wake!: () => void;
        const p = new Promise<void>((r) => (wake = r));
        this.waiters.add(wake);
        const timer = setTimeout(wake, until - Date.now());
        await p;
        clearTimeout(timer);
        this.waiters.delete(wake);
      }
      waited = true;
    }
    const s = this.s;
    const a = s?.attempts[attemptId];
    if (!s || !a) return reply(404, { error: "unknown attempt" });
    const decided = !ACTIVE.includes(a.status);
    return reply(200, {
      ...(waited ? { waited: true } : {}),
      attemptId: a.id,
      intentId: s.id,
      status: a.status,
      round: a.round,
      intentStatus: s.status,
      // visible facts only (hardening): never the operator reason, which may name holdout findings
      reason: a.agentReason !== undefined && a.status === "rejected" ? a.agentReason : a.reason && !a.reason.startsWith("overfit") && !a.reason.includes("holdout-integrity") ? a.reason : a.reason ? "holdout rejected" : null,
      feedback: decided && a.feedback ? a.feedback : { verdict: "pending", visible: { passed: 0, total: 0, failures: [] }, holdout: "not-run", flags: [] },
      landedCommit: a.landedCommit,
    });
  }

  intentForAgent(): Reply {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown intent" });
    const sl = this.slots();
    return reply(200, {
      id: s.id, key: s.key, project: s.project, title: s.title, goal: s.goal, scope: s.scope, status: s.status, round: s.round,
      budget: s.budget, slots: { open: sl.open, used: sl.used, free: Math.max(0, sl.open - sl.used) }, visibleTests: s.visibleTests,
      excluded: s.excluded, lastFeedback: s.lastFeedback,
      attempts: this.roundAttempts().map((a) => ({ id: a.id, agent: a.agent, status: a.status, holdout: a.feedback?.holdout ?? "not-run" })),
    });
  }

  /** Operator scoreboard (counts of hidden tests included; never their names or sources). */
  scoreboard(): Reply {
    if (!this.s) return reply(404, { error: "unknown intent" });
    return reply(200, this.summary());
  }

  summary(): Record<string, unknown> {
    const s = this.s!;
    const sl = this.slots();
    return {
      id: s.id, key: s.key, project: s.project, title: s.title, goal: s.goal, status: s.status, round: s.round,
      budget: s.budget, slots: { open: sl.open, used: sl.used, active: sl.active, free: Math.max(0, sl.open - sl.used) },
      visibleTests: Object.keys(s.visibleTests).length, hiddenTests: s.hiddenCount, excluded: s.excluded,
      winner: s.winner, landedCommit: s.landedCommit, createdAt: s.createdAt, roundStartedAt: s.roundStartedAt,
      firstClaimAt: s.firstClaimAt, wonAt: s.wonAt, liveAt: s.liveAt, verifiedAt: s.verifiedAt, lastFeedback: s.lastFeedback,
      risk: s.risk ?? "normal", supersedes: s.supersedes ?? [], supersedesRefs: s.supersedesRefs ?? [], supersededBy: s.supersededBy ?? null,
      review: s.review ?? null, gate: s.gate ?? null,
      attempts: s.order.map((id) => {
        const a = s.attempts[id];
        return {
          id: a.id, round: a.round, agent: a.agent, model: a.model, key: a.key, status: a.status, reason: a.reason,
          visible: a.evidence?.visible ?? null, hidden: a.evidence?.hidden ?? null, goodhartGap: a.evidence?.goodhartGap ?? null,
          flags: a.evidence?.flags ?? [], diff: a.evidence ? { files: a.evidence.diffStats.files, added: a.evidence.diffStats.added, removed: a.evidence.diffStats.removed } : null,
          claimedAt: a.claimedAt, pushedAt: a.pushedAt, evaluatedAt: a.evaluatedAt, evalMs: a.evidence?.durationMs ?? null,
          eventLatencyMs: a.eventLatencyMs, trust: a.trust, recipeKind: a.recipe?.kind ?? null, landedCommit: a.landedCommit, base: a.base,
          forkMs: a.forkMs ?? null, forkReadyMs: a.forkReadyMs ?? null, forkPolls: a.forkPolls ?? 0, pushVia: a.pushVia ?? null,
          receiptLatencyMs: a.receiptLatencyMs ?? null, verifyMs: a.verifyMs ?? null, evaluationMs: a.evaluationMs,
          attestation: a.evidence?.attestation ? { status: a.evidence.attestation.status, differs: a.evidence.attestation.differs ?? [], renames: a.evidence.attestation.renames } : null,
          testPolicy: a.evidence?.testPolicy ?? null,
        };
      }),
      history: s.history.slice(-30),
    };
  }

  /** For revocation/bisection: what the trunk needs to re-race or re-derive this intent. */
  info(): { project: string; title: string; status: string; tag: string; visibleTests: Files; winner: string | null } | null {
    const s = this.s;
    if (!s) return null;
    return { project: s.project, title: s.title, status: s.status, tag: s.tag, visibleTests: s.visibleTests, winner: s.winner };
  }
}

export function intentOf(env: Env, intentId: string) {
  return intentStub(env, intentId);
}

/**
 * The rejection reason an agent may see: its own blocking flags, else visible failures, else the
 * holdout bit. Never derived from holdout detail (overfit gap, holdout integrity, counts).
 */
function agentReasonFor(blockingVisibleFlags: string[], r: SuiteResult): string {
  if (blockingVisibleFlags.length) return blockingVisibleFlags.join(", ");
  if (r.raw.failures.length > 0 || !r.raw.ok) return "visible tests failed";
  if (r.holdout.ran && !r.holdout.ok) return "holdout rejected";
  return "rejected";
}
