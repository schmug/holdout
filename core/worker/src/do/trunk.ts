// TrunkDO (one per project): the only writer of the trunk. Two-speed landing:
//
//   stage 1 -> live      merge (or re-derive) a group of queued winners one atop the other, scoped
//                        fast checks, the review gate per winner (a decision judge says whether it
//                        may land without a human; the others wait in the review queue), one atomic
//                        CAS push of live + evidence notes for the group
//   stage 2 -> verified  batched full checks, including the contracts (visible + hidden tests) of
//                        every landed intent still on the trunk and not superseded, pipelined with
//                        stage 1; pass = fast-forward verified; fail = parallel bisection, evict the
//                        culprit by rebuilding live, re-derive or re-open its intent (a broken
//                        contract: needs-replan, and a review card to approve the supersession)
//
// plus admission control, the oracle (hidden tests), the review queue, why(path, line) and
// revocation quarantine. All trunk mutations run inside one serialized pump loop (alarm-driven),
// so stage 1, stage 2 and revocation never interleave their writes.
import { DurableObject } from "cloudflare:workers";
import { intentStub, ledger, radar, type Env } from "../env";
import { artifacts, isArtifactsError, revokeWithRetry, TokenCache, withRepo } from "../artifacts";
import { agentIdentity, BOT, makeGit, type CarriedEntry, type GitOps } from "../git";
import {
  buildSuite, changedPaths, countsByFile, impactedRepoTests, runCensus, runSuite, scrubHidden, visibleFailuresFor, withoutHoldout,
  type Evidence, type Files, type IntentTests, type Suite, type SuiteResult,
} from "../eval/checks";
import { classifyTestChanges, compareCensus, repoTestFiles, testScopeOf, verifyRenames, type Rename } from "../eval/policy";
import { replayable } from "../eval/attest";
import { applyRecipe, runRecipe } from "../recipes";
import { errMsg, log, Mutex, parseTrailers, reply, Semaphore, sha256Hex, takeFault, Tasks, testHooksEnabled, type Reply, type Task } from "../lib/util";
import { findFirstFailing } from "../lib/bisect";
import { hmacHex, newSealKey, splitEvidence, type SealedEvidence } from "../evidence-seal";
import type { Landing } from "./ledger";
import { makeJudge } from "../judge/index";
import { noulOf } from "../judge/system-one";
import {
  decide, DECISION_QUESTION, GATE_QUESTIONS, GATE_QUESTIONS_ID, normalizeReviewConfig, REVIEW_DEFAULTS, tune,
  type JudgeOutcome, type ReviewConfig, type TuneEvent,
} from "../review/gate";
import { buildGateState, changeIdentity, changeSummary, forcedReviewReasons, signalsOf, type Count, type GateFile, type GateState, type IntentRisk } from "../review/state";

export const NOTES_REF = "refs/notes/evidence";

export interface Winner {
  project: string;
  intentId: string;
  intentKey: string | null;
  tag: string;
  title: string;
  attemptId: string;
  agent: string;
  model: string;
  key: string;
  fork: string;
  base: string;
  /** the attempt's tip commit (in its fork) */
  commit: string;
  recipe: { hash: string; kind: string; source: string } | null;
  post: string | null;
  summary: string;
  evidence: Evidence;
  visibleTests: Files;
  meta: Record<string, unknown> | null;
  round: number;
  queuedAt: number;
  /** skip the merge path and re-derive directly (bisection culprits, revocation collateral) */
  forceRederive?: { reason: string; from: string; extraIntents?: string[] };
  /** the attempt's changes against `base` (regular files, exact modes and bytes) carried from its
   *  evaluation, so stage 1 rebuilds the attempt tree without fetching the fork (null: fetch it) */
  changes?: CarriedEntry[] | null;
  bisectEvictions?: number;
  failures?: number;
  /** the intent's scope (the test-integrity policy applies it at landing too; the review gate reads it) */
  scope?: unknown;
  /** consecutive lost live compare-and-swap races (REVIEW #14: capped) */
  casLosses?: number;
  /** test hooks (offline only): trunk-side fault points ("land:push-reject") -> remaining count */
  faults?: Record<string, number>;
  // review gate inputs (from the intent)
  goal?: string;
  risk?: IntentRisk;
  /** intent ids whose contracts this change may break */
  supersedes?: string[];
  /** a human approved this winner in review (card `id`): it lands without the judge (still through CAS + fast checks) */
  review?: { id: string; kind: "gate" | "contract"; reviewer: string; reason: string; at: number };
}

/** Lost live CAS races in a row before a winner is handed back instead of retried. */
const MAX_CAS_LOSSES = 8;

/** A push to live refused for a reason other than a lost compare-and-swap (hook, policy, pack). */
class PushRejected extends Error {}

/** A winner merged (or re-derived) and checked on top of the previous one, waiting for the group push. */
/** REVIEW S7: storage key of the record written before a group push and deleted with its bookkeeping. */
const PENDING_GROUP = "pendingGroup";
interface PendingGroup {
  base: string;
  tip: string;
  notesTip: string;
  verified: string | null;
  prepared: Prepared[];
}

/** What the bookkeeping needs of a prepared landing, without the tree snapshot, carried changes or gate state. */
function slimPrepared(p: Prepared): Prepared {
  return {
    ...p,
    w: { ...p.w, changes: undefined },
    files: {},
    fast: { ...p.fast, raw: undefined, perOwner: {} } as unknown as SuiteResult,
    gate: p.gate ? { ...p.gate, state: undefined } as unknown as GateRecord : p.gate,
  };
}

interface Prepared {
  w: Winner;
  commit: string;
  parent: string;
  files: Files;
  mode: "merge" | "rederive";
  fast: SuiteResult;
  scoped: string[];
  changed: string[];
  t0: number;
  rederivedFrom?: string;
  rederiveMs?: number;
  rederiveReason?: string;
  recipeHash: string;
  evidenceHash: string;
  noteText: string;
  /** renames verified against the tree it lands on (REVIEW #11): recorded in the ledger */
  renames: Rename[];
  /** how it passed the review gate (auto, human approval, or gate off) */
  gate: GateRecord | null;
  gateSummary: GateSummary | null;
}

interface LandedIntent {
  intentId: string;
  tag: string;
  title: string;
  commit: string;
  winner: Winner;
  gate?: GateSummary | null;
}

interface OnLive {
  commit: string;
  intentId: string | null;
  kind: "landing" | "rederived" | "revert" | "rebuild";
  landedAt: number;
  /** how the landing passed the review gate (auto-landed changes feed threshold auto-tuning) */
  gate?: "auto" | "human" | "off";
}

/** The review gate's judgement, recorded in the evidence (and so in the evidence note) of every landing. */
export interface GateRecord {
  decision: "auto" | "review" | "human" | "off";
  p: number | null;
  threshold: number | null;
  reasons: string[];
  /** the question set, by id and SHA-256 of its JSON (the full set is in the note: `questionSet`) */
  questions: { id: string; sha256: string };
  stateSha256: string | null;
  judges: { kind: string; model: string; version: string; label: string; p: number | null; answers?: Record<string, unknown>; usage?: unknown; latencyMs?: number; error?: string; explain?: unknown }[];
  signals: string[];
  at: number;
  ms: number;
  /** the full state the judges saw (re-runnable) */
  state?: GateState;
  /** human approval (decision "human") */
  review?: { id: string; kind: "gate" | "contract"; reviewer: string; reason: string; at: number };
}

/** A change waiting for a human: the review gate was not confident enough, or a contract broke. */
export interface ReviewCard {
  id: string;
  project: string;
  kind: "gate" | "contract";
  status: "pending" | "approved" | "rejected" | "dropped";
  createdAt: number;
  decidedAt: number | null;
  reviewer: string | null;
  reason: string | null;
  /** one line: why a human is needed */
  why: string;
  signals: string[];
  intent: { id: string; key: string | null; title: string; goal: string; round: number };
  attempt: { id: string; agent: string; model: string; key: string; recipeKind: string; recipeHash: string };
  change: { mode: "merge" | "rederive"; files: GateFile[]; linesAdded: number; linesRemoved: number; patch: string | null; patchTruncated?: boolean };
  /** counts only (never hidden test names or sources) */
  evidence: { visible: Count; hidden: Count; goodhartGap: number; flags: string[] };
  author: { minTrust: number; agent: number; model: number; key: number } | null;
  gate: GateRecord | null;
  brokenContracts?: { id: string; key: string | null; title: string }[];
  evictedCommit?: string;
  /** second review: SHA-256 of changeIdentity() of the diff the human is shown; an approval covers only that diff */
  changeSha256?: string;
  outcome?: { status: string; at: number; commit?: string };
  /** internal: what goes back to the landing pipeline on approval */
  winner: Winner;
}

interface GateSummary {
  decision: string;
  p: number | null;
  threshold: number | null;
  judge: string | null;
  reviewer: string | null;
}

/**
 * Review state kept in the trunk state value. The cards themselves (each with the full gate state
 * and a patch excerpt) live under their own storage keys ("card:<id>") so the trunk state value
 * stays small.
 */
interface TrunkReview {
  config: ReviewConfig;
  /** consecutive auto-landed changes verified since the last miss or relaxation */
  streak: number;
  seq: number;
  pending: string[];
  /** most recently decided card ids (newest last) */
  recent: string[];
  thresholdLog: { at: number; from: number; to: number; cause: string; detail: string }[];
  stats: { judged: number; auto: number; review: number; approved: number; rejected: number; dropped: number; errors: number; misses: number; contractBreaks: number; humanLandings: number };
}

function freshReview(config: ReviewConfig): TrunkReview {
  return {
    config,
    streak: 0,
    seq: 0,
    pending: [],
    recent: [],
    thresholdLog: [],
    stats: { judged: 0, auto: 0, review: 0, approved: 0, rejected: 0, dropped: 0, errors: 0, misses: 0, contractBreaks: 0, humanLandings: 0 },
  };
}

/** The operator view of a card: everything but the internal winner record and the raw gate state. */
export function cardView(c: ReviewCard): Record<string, unknown> {
  const { winner: _w, gate, ...rest } = c;
  const g = gate ? (({ state: _s, ...x }) => x)(gate) : null;
  return { ...rest, gate: g };
}


interface StripEntry {
  commit: string;
  kind: "seed" | "landing" | "rederived" | "revert" | "rebuild";
  intentId: string | null;
  title: string;
  agent: string | null;
  model: string | null;
  at: number;
  status: "live" | "verified" | "evicted" | "revoked";
  note?: string;
}

interface RevocationJob {
  crlId: string;
  principals: string[];
  reason: string;
  requestedAt: number;
}

interface TrunkState {
  project: string;
  createdAt: number;
  liveTip: string;
  verifiedTip: string;
  notesTip: string | null;
  oracleTip: string;
  seedCommit: string;
  queue: Winner[];
  onLive: OnLive[];
  batchSize: number;
  batchTimerMs: number;
  batchDueAt: number | null;
  /** stage 1 lands up to this many queued winners per push (1 = one push per landing) */
  groupSize?: number;
  maxInFlight: number;
  inFlight: string[];
  paused: boolean;
  revocations: RevocationJob[];
  landed: Record<string, LandedIntent>;
  strip: StripEntry[];
  verifiedLog: { tip: string; at: number }[];
  review: TrunkReview;
  stats: {
    landed: number; rederived: number; rederiveFailed: number; reopened: number; evicted: number; batches: number;
    batchFailures: number; bisections: number; reverts: number; throttled: number;
    timeToLiveMs: number[]; timeToVerifiedMs: number[]; rederiveMs: number[]; bisectMs: number[]; stage1Ms: number[]; stage2Ms: number[];
  };
}

const DEFAULTS = { batchSize: 3, batchTimerMs: 2000, maxInFlight: 8, groupSize: 16 };
const STRIP_MAX = 80;

function trailerBlock(lines: [string, string | null | undefined][]): string {
  return lines.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `${k}: ${v}`).join("\n");
}

/**
 * Remove hidden test paths and names from free text an operator wrote: a reviewer's reason is
 * shown to agents, and holdouts never reach agents (defence in depth; reviewers see counts only).
 */
/**
 * REVIEW S9: intents whose hidden tests a rejection reason must be scrubbed of. On a contract card
 * the reviewer reasons about the broken intents, so theirs count too, not only the culprit's.
 */
/**
 * REVIEW S5: what an agent is told about a contract break. Intents whose VISIBLE tests failed are
 * named (their tests are public); a holdout-only break is reported without naming the intent, so the
 * agent gets no per-landing oracle on another intent's holdouts. Operators keep the full list.
 */
export function contractBreakForAgent<T extends { id: string; key: string | null; title: string }>(info: T[], visibleIds: string[]): { reason: string; brokenContracts: T[] } {
  const named = info.filter((b) => visibleIds.includes(b.id));
  const hiddenOnly = info.length > named.length;
  const parts = [
    ...(named.length ? [`breaks contract of ${named.map((b) => (b.key ? `${b.key} (${b.title})` : `${b.id} (${b.title})`)).join(", ")}`] : []),
    ...(hiddenOnly ? [`breaks ${named.length ? "also " : ""}a landed intent's hidden contract`] : []),
  ];
  return { reason: parts.join("; "), brokenContracts: named };
}

/** REVIEW S10: principals to credit (+0.02) for landed changes a human approved. */
export function approvalCredits(prepared: { w: { agent: string; model: string; key: string }; gate?: { review?: unknown } | null }[]): string[][] {
  return prepared.filter((p) => !!p.gate?.review).map((p) => [p.w.agent, p.w.model, p.w.key]);
}

export function scrubSourcesOf(card: { kind: string; winner: { intentId: string }; brokenContracts?: { id: string }[] }): string[] {
  return [card.winner.intentId, ...(card.kind === "contract" ? (card.brokenContracts ?? []).map((b) => b.id) : [])];
}

export function scrubHiddenText(text: string, hidden: Files): string {
  let out = scrubHidden(String(text ?? ""), Object.keys(hidden));
  for (const src of Object.values(hidden)) {
    for (const m of src.matchAll(/test\(\s*(["'`])((?:(?!\1).)+)\1/g)) {
      const name = m[2];
      if (name.length > 3 && out.includes(name)) out = out.split(name).join("<redacted>");
    }
  }
  return out.replace(/[\r\n]+/g, " ").trim().slice(0, 500);
}

/**
 * One-line trailer value for the review gate: "auto threshold=0.820 judge=mock/holdout-mock-judge/1".
 * No p (REVIEW S2): p is a function of a state that includes hidden counts, and every agent fork
 * carries live's commits. p stays in the sealed evidence (operators: /api/evidence, why()).
 */
export function gateTrailer(g: Pick<GateRecord, "decision" | "threshold" | "judges">): string {
  const j = g.judges[0];
  return [g.decision, g.threshold !== null ? `threshold=${g.threshold.toFixed(3)}` : null, j ? `judge=${j.kind}/${j.version || j.model}` : null]
    .filter(Boolean)
    .join(" ");
}

/**
 * REVIEW S4: a card whose patch was cut shows the reviewer only an excerpt. Approving it needs an
 * explicit acknowledgement (the reviewer read the full diff elsewhere); otherwise the reason.
 * Cards stored before `patchTruncated` existed are detected by the excerpt marker.
 */
/**
 * REVIEW S6: a reviewer string equal to the card's own agent, model or key (trimmed, case-folded).
 * The reviewer is self-declared until operator auth exists (#16); this only stops the obvious case.
 */
export function isSelfReview(reviewer: string, w: { agent: string; model: string; key: string }): boolean {
  const norm = (x: string) => x.trim().toLowerCase();
  const r = norm(reviewer);
  return [w.agent, w.model, w.key].some((p) => norm(p) === r);
}

export function truncatedApprovalRefusal(card: { change: { patch: string | null; patchTruncated?: boolean } }, acknowledged: boolean): string | null {
  const cut = card.change.patchTruncated ?? /\n\[\.\.\. patch truncated: \d+ more characters\]\n$/.test(card.change.patch ?? "");
  if (!cut || acknowledged) return null;
  return "the card's patch is truncated, so the review showed only an excerpt: read the full diff, then approve with acknowledgeTruncated: true";
}

export function landedMessage(
  w: Winner,
  o: { evidenceHash: string; recipeHash: string; rederivedFrom?: string | null; project: string; gate?: Pick<GateRecord, "decision" | "p" | "threshold" | "judges" | "review"> | null },
): string {
  const summary = (w.summary || w.title).split("\n")[0].trim();
  const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
  return [
    `${w.title} (${w.intentId})`,
    "",
    summary,
    "",
    trailerBlock([
      ["Intent-Id", w.intentId],
      ["Attempt-Id", w.attemptId],
      ["Agent-Id", w.agent],
      ["Model", w.model],
      ["Key-Id", w.key],
      ["Recipe", o.recipeHash],
      ["Evidence", `sha256:${o.evidenceHash}`],
      ["Base", w.base],
      ["Rederived-From", o.rederivedFrom ?? null],
      ["Supersedes", w.supersedes?.length ? w.supersedes.join(",") : null],
      ["Review-Gate", o.gate ? gateTrailer(o.gate) : null],
      ["Reviewed-By", o.gate?.review ? oneLine(o.gate.review.reviewer) : null],
      ["Landed-By", `trunk/${o.project}`],
    ]),
    "",
  ].join("\n");
}

export class TrunkDO extends DurableObject<Env> {
  private s: TrunkState | null = null;
  private tasks: Tasks;
  private tokens: TokenCache;
  private sem = new Semaphore(4);
  private oracleLock = new Mutex();
  private gitOps: GitOps | null = null;
  private hiddenCache = new Map<string, Files>();
  private pumping = false;
  private pumpFails = 0;
  /**
   * Stage 2 runs beside stage 1: the full checks of a batch run in the background while groups keep
   * landing; a green result is applied by the pump (serialized) and the verified fast-forward rides
   * along with the next group push. `gen` changes whenever live is rewritten (eviction, revocation),
   * so results computed on an older live are discarded.
   */
  private gen = 0;
  private verify: { gen: number; batch: OnLive[]; candidate: string; t0: number; contracts: number; done: boolean; result: SuiteResult | null; error: unknown; promise: Promise<void> } | null = null;
  private verifiedPending: { gen: number; batch: OnLive[]; candidate: string; t0: number; r: SuiteResult } | null = null;
  /** stage-1 groups of one winner still to go after a rejected group push (REVIEW #14) */
  private soloLandings = 0;
  /** recent landing times (memory only), for the dashboard's throughput line */
  private landTimes: number[] = [];
  /** In-memory timing of the integrator (wall ms; reset when the DO restarts), for the scale report. */
  private prof = {
    pumpBusyMs: 0, stage1: 0, stage1Ms: 0, fetchForkMs: 0, mergeMs: 0, checksMs: 0, landMs: 0, pushLiveMs: 0, notesMs: 0,
    rederives: 0, rederiveMs: 0, stage2: 0, stage2Ms: 0, stage2ChecksMs: 0, bisectMs: 0, casRetries: 0, saves: 0, saveMs: 0,
    groups: 0, groupMax: 0,
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // At-least-once tasks (REVIEW #13); the pump handles its own errors, these are the backstop.
    this.tasks = new Tasks(ctx.storage, {
      onRetry: (t, error, retryAt) => this.publish("task.retry", { task: t.kind, taskId: t.id, tries: t.tries, error: error.slice(0, 200), retryInMs: retryAt - Date.now() }),
      onGiveUp: (t, error) => this.publish("task.failed", { task: t.kind, taskId: t.id, tries: t.tries, error: error.slice(0, 200) }),
    });
    this.tokens = new TokenCache(env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get<TrunkState>("state")) ?? null;
      if (this.s && !this.s.review) this.s.review = freshReview({ ...REVIEW_DEFAULTS });
      const adm = await ctx.storage.get<string[]>("admission");
      if (this.s && adm) this.s.inFlight = adm;
    });
  }

  /** Admission changes on every claim and verdict: persist only that list, not the whole state. */
  private async saveAdmission(): Promise<void> {
    if (this.s) await this.ctx.storage.put("admission", this.s.inFlight);
  }

  private git(): GitOps {
    if (!this.gitOps) this.gitOps = makeGit({ env: this.env, tokens: this.tokens, readScope: "write" });
    // Task 3: the engine is memory-only. After an eviction or a reload the stored tips survive but
    // the objects do not, so a missing object re-fetches the trunk's refs (was a 13,852x pump loop).
    if (this.s) this.gitOps.track(this.s.project, ["refs/heads/live", "refs/heads/verified", NOTES_REF]);
    return this.gitOps;
  }

  private async save(): Promise<void> {
    if (!this.s) return;
    const t = Date.now();
    await this.ctx.storage.put({ state: this.s, admission: this.s.inFlight });
    this.prof.saves++;
    this.prof.saveMs += Date.now() - t;
  }

  private async publish(type: string, data: Record<string, unknown>): Promise<void> {
    try {
      await radar(this.env).publish(type, this.s?.project ?? null, data);
    } catch (e) {
      log("trunk", `publish ${type} failed: ${errMsg(e)}`);
    }
  }

  private intent(id: string) {
    return intentStub(this.env, id);
  }

  private stripAdd(e: StripEntry): void {
    const s = this.s!;
    s.strip.push(e);
    if (s.strip.length > STRIP_MAX) s.strip.splice(0, s.strip.length - STRIP_MAX);
  }

  private stripMark(commit: string, status: StripEntry["status"], note?: string): void {
    for (const e of this.s!.strip) if (e.commit === commit) {
      e.status = status;
      if (note) e.note = note;
    }
  }

  private pushStat(k: keyof TrunkState["stats"], v: number): void {
    const arr = this.s!.stats[k];
    if (Array.isArray(arr)) {
      arr.push(v);
      if (arr.length > 200) arr.shift();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // project creation + oracle

  async createProject(input: { name: string; seed: { files: Files; message?: string }; config?: { batchSize?: number; batchTimerMs?: number; maxInFlight?: number; groupSize?: number; review?: unknown } }): Promise<Reply> {
    if (this.s) return reply(409, { error: `project ${input.name} exists` });
    const name = input.name;
    const reviewCfg = normalizeReviewConfig(input.config?.review);
    if (reviewCfg.errors.length) return reply(400, { error: `config: ${reviewCfg.errors.join("; ")}` });
    const A = artifacts(this.env);
    const t0 = Date.now();
    try {
      const created = await A.create(name, { description: `holdout trunk ${name} (live + verified)`, setDefaultBranch: "live" });
      await dropInitialToken(A, name, created.token);
      const oracle = await A.create(`${name}--oracle`, { description: "hidden holdouts: never forked, never exposed", setDefaultBranch: "main" });
      await dropInitialToken(A, `${name}--oracle`, oracle.token);
    } catch (e) {
      if (isArtifactsError(e, "ALREADY_EXISTS")) return reply(409, { error: `repo ${name} already exists in Artifacts` });
      throw e;
    }
    const git = this.git();
    const seedFiles = withoutHoldout(input.seed.files);
    const seed = await git.commitFiles({
      files: seedFiles,
      parents: [],
      message: `${input.seed.message ?? "Seed"}\n\nLanded-By: trunk/${name}\n`,
      author: BOT,
    });
    for (const ref of ["refs/heads/live", "refs/heads/verified"]) {
      const r = await git.push(name, ref, seed, null);
      if (!r.ok) throw new Error(`seed push to ${ref} failed: ${r.error}`);
    }
    const oracleInit = await git.commitFiles({
      files: { "README.md": "Hidden holdout tests, one directory per intent: intents/<intentId>/hidden/.\nOnly the trunk integrator holds tokens for this repo.\n" },
      parents: [],
      message: "Oracle: hidden holdouts\n",
      author: BOT,
    });
    const or = await git.push(`${name}--oracle`, "refs/heads/main", oracleInit, null);
    if (!or.ok) throw new Error(`oracle push failed: ${or.error}`);
    const { review: _review, ...trunkCfg } = input.config ?? {};
    const cfg = { ...DEFAULTS, ...trunkCfg };
    const now = Date.now();
    this.s = {
      project: name, createdAt: now, liveTip: seed, verifiedTip: seed, notesTip: null, oracleTip: oracleInit, seedCommit: seed,
      queue: [], onLive: [], batchSize: cfg.batchSize, batchTimerMs: cfg.batchTimerMs, batchDueAt: null, groupSize: Math.max(1, Math.min(32, cfg.groupSize)),
      maxInFlight: cfg.maxInFlight, inFlight: [], paused: false, revocations: [], landed: {},
      strip: [{ commit: seed, kind: "seed", intentId: null, title: input.seed.message ?? "Seed", agent: null, model: null, at: now, status: "verified" }],
      verifiedLog: [{ tip: seed, at: now }],
      review: freshReview(reviewCfg.config),
      stats: { landed: 0, rederived: 0, rederiveFailed: 0, reopened: 0, evicted: 0, batches: 0, batchFailures: 0, bisections: 0, reverts: 0, throttled: 0, timeToLiveMs: [], timeToVerifiedMs: [], rederiveMs: [], bisectMs: [], stage1Ms: [], stage2Ms: [] },
    };
    await this.save();
    const review = this.reviewConfigView();
    await ledger(this.env).addProject(name, { seed, files: Object.keys(seedFiles).length, ...cfg, review });
    await this.publish("project.created", { project: name, seed, files: Object.keys(seedFiles).length, config: { ...cfg, review }, ms: Date.now() - t0 });
    return reply(201, { project: name, live: seed, verified: seed, oracle: `${name}--oracle`, config: { ...cfg, review } });
  }

  /** The review config as operators see it (which judge actually answers, given the bindings). */
  private reviewConfigView(): Record<string, unknown> {
    const c = this.s!.review.config;
    const resolve = (spec: string | null) => (spec === "auto" ? (this.env.AI ? "clef" : "mock") : spec);
    return {
      enabled: c.enabled, judge: c.judge, jury: c.jury, resolved: { judge: resolve(c.judge), jury: resolve(c.jury) },
      threshold: c.threshold, base: c.base, disagreement: c.disagreement, sensitive: c.sensitive,
      includePatch: c.includePatch, patchMaxChars: c.patchMaxChars, autoTune: c.autoTune,
    };
  }

  /**
   * Store an intent's hidden tests in the oracle repo (serialized writes, CAS push). Concurrent
   * calls are written as one commit and one push (group commit), so a burst of new intents costs
   * one oracle round trip per group instead of one per intent.
   */
  async addHiddenTests(intentId: string, files: Files): Promise<{ count: number; oracleCommit: string }> {
    if (!this.s) throw new Error("no project");
    return new Promise((resolve, reject) => {
      this.oraclePending.push({ intentId, files, resolve, reject });
      void this.flushOracle();
    });
  }

  private oraclePending: { intentId: string; files: Files; resolve: (r: { count: number; oracleCommit: string }) => void; reject: (e: unknown) => void }[] = [];

  private flushOracle(): Promise<void> {
    return this.oracleLock.run(async () => {
      while (this.oraclePending.length) {
        const batch = this.oraclePending.splice(0, 64);
        try {
          const commit = await this.writeOracle(batch);
          for (const b of batch) b.resolve({ count: Object.keys(b.files).length, oracleCommit: commit });
        } catch (e) {
          for (const b of batch) b.reject(e);
        }
      }
    });
  }

  private async writeOracle(batch: { intentId: string; files: Files }[]): Promise<string> {
    const s = this.s!;
    const git = this.git();
    const oracle = `${s.project}--oracle`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const tip = (await git.fetchRef(oracle, "main")) ?? s.oracleTip;
      const current = await git.readFiles(tip);
      const next: Files = { ...current };
      for (const b of batch) for (const [p, src] of Object.entries(b.files)) next[`intents/${b.intentId}/hidden/${p}`] = src;
      const ids = batch.map((b) => b.intentId);
      const commit = await git.commitFiles({ files: next, parents: [tip], message: `Hidden holdouts for ${ids.length === 1 ? ids[0] : `${ids.length} intents (${ids.join(", ")})`}\n`, author: BOT });
      const r = await git.push(oracle, "refs/heads/main", commit, tip);
      if (r.ok) {
        s.oracleTip = commit;
        await this.save();
        for (const b of batch) this.hiddenCache.set(b.intentId, { ...b.files });
        return commit;
      }
    }
    throw new Error("oracle push kept losing CAS races");
  }

  /** Hidden tests of an intent (Worker-internal only: never returned over HTTP). */
  async hiddenTests(intentId: string): Promise<Files> {
    const hit = this.hiddenCache.get(intentId);
    if (hit) return hit;
    const s = this.s;
    if (!s) return {};
    const git = this.git();
    const tip = (await git.fetchRef(`${s.project}--oracle`, "main")) ?? s.oracleTip;
    const all = await git.readFiles(tip);
    const prefix = `intents/${intentId}/hidden/`;
    const out: Files = {};
    for (const [p, src] of Object.entries(all)) if (p.startsWith(prefix)) out[p.slice(prefix.length)] = src;
    this.hiddenCache.set(intentId, out);
    return out;
  }

  // ---------------------------------------------------------------------------------------------
  // admission control

  async admit(o: { attemptId: string; intentId: string }): Promise<{ ok: boolean; inFlight: number; maxInFlight: number; retryAfterSec: number }> {
    const s = this.s;
    if (!s) return { ok: false, inFlight: 0, maxInFlight: 0, retryAfterSec: 5 };
    const retryAfterSec = Math.max(1, Math.ceil(s.batchTimerMs / 1000));
    if (s.inFlight.includes(o.attemptId)) return { ok: true, inFlight: s.inFlight.length, maxInFlight: s.maxInFlight, retryAfterSec };
    if (s.inFlight.length >= s.maxInFlight) {
      s.stats.throttled++; // persisted with the next state save
      return { ok: false, inFlight: s.inFlight.length, maxInFlight: s.maxInFlight, retryAfterSec };
    }
    s.inFlight.push(o.attemptId);
    await this.saveAdmission();
    return { ok: true, inFlight: s.inFlight.length, maxInFlight: s.maxInFlight, retryAfterSec };
  }

  async release(o: { attemptId: string }): Promise<void> {
    const s = this.s;
    if (!s || !o.attemptId) return;
    const before = s.inFlight.length;
    s.inFlight = s.inFlight.filter((x) => x !== o.attemptId);
    if (s.inFlight.length !== before) await this.saveAdmission();
  }

  // ---------------------------------------------------------------------------------------------
  // queue + pump

  async enqueue(w: Winner): Promise<{ position: number }> {
    const s = this.s!;
    // Idempotent (REVIEW #13): IntentDO.decide() may hand the same winner over again after a crash.
    const queuedAt = s.queue.findIndex((q) => q.intentId === w.intentId && q.attemptId === w.attemptId && q.round === w.round);
    if (queuedAt >= 0) return { position: queuedAt + 1 };
    if (s.landed[w.intentId]?.winner.attemptId === w.attemptId && s.landed[w.intentId]?.winner.round === w.round) return { position: 0 };
    // ... or parked in the review queue: a human decides (an approval re-queues it), never a replay
    for (const c of await this.getCards(s.review.pending)) {
      if (c.winner.intentId === w.intentId && c.winner.attemptId === w.attemptId && c.winner.round === w.round) return { position: 0 };
    }
    s.queue.push(w);
    await this.save();
    await this.publish("land.queued", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, position: s.queue.length });
    await this.kick();
    return { position: s.queue.length };
  }

  private async kick(delayMs = 0): Promise<void> {
    await this.tasks.add("pump", {}, delayMs, "pump");
  }

  override async alarm(): Promise<void> {
    await this.tasks.runDue((t: Task) => (t.kind === "pump" || t.kind === "batch" ? this.pump() : Promise.resolve()));
  }

  private async pump(): Promise<void> {
    if (this.pumping || !this.s) return;
    this.pumping = true;
    const tBusy = Date.now();
    try {
      for (let guard = 0; guard < 500; guard++) {
        const s = this.s;
        if (await this.resumePendingGroup()) continue;
        if (s.revocations.length) {
          await this.runRevocation(s.revocations[0]);
          continue;
        }
        if (this.verify?.done) {
          await this.applyVerify();
          continue;
        }
        const batchDue = !s.paused && s.onLive.length > 0 && (s.onLive.length >= s.batchSize || (s.batchDueAt !== null && Date.now() >= s.batchDueAt));
        if (batchDue && !this.verify && !this.verifiedPending) {
          await this.startVerify();
          continue;
        }
        if (s.queue.length) {
          await this.stage1Group();
          continue;
        }
        if (this.verifiedPending) {
          await this.flushVerified();
          continue;
        }
        if (this.verify) {
          await this.verify.promise; // nothing to land meanwhile: wait for the batch checks
          continue;
        }
        break;
      }
      this.pumpFails = 0;
    } catch (e) {
      // a persistent error backs off (1 s doubling to 60 s) instead of retrying every second
      this.pumpFails++;
      log("trunk", `pump error (${this.pumpFails} in a row): ${errMsg(e)}`);
      await this.publish("trunk.error", { error: errMsg(e), consecutive: this.pumpFails });
      await this.kick(Math.min(60_000, 1000 * 2 ** Math.min(6, this.pumpFails - 1)));
    } finally {
      this.pumping = false;
      this.prof.pumpBusyMs += Date.now() - tBusy;
    }
    const s = this.s;
    if (s && s.onLive.length && s.batchDueAt !== null && !s.paused) {
      await this.tasks.add("batch", {}, Math.max(0, s.batchDueAt - Date.now()), "batch");
    }
  }

  private intentTests(intentId: string, w?: Winner): Promise<IntentTests> {
    const li = w ?? this.s!.landed[intentId]?.winner;
    if (!li) return Promise.resolve({ intentId, tag: intentId.replace(/^int_/, ""), visible: {}, hidden: {}, post: null });
    return this.hiddenTests(intentId).then((hidden) => ({ intentId, tag: li.tag, visible: li.visibleTests, hidden, post: li.post }));
  }

  /**
   * Intent contracts: of the landed intents whose code is on a tree (`active`), every one that no
   * other active intent supersedes. Their visible + hidden tests run in stage 2, in bisection probes
   * and on a revocation's cleaned tip. (s.landed loses an intent when its commit is evicted or
   * revoked, so "landed" already means "its code is still on the trunk".)
   */
  private contracts(active: Iterable<string>): string[] {
    const s = this.s!;
    const act = [...new Set(active)].filter((id) => s.landed[id]);
    const superseded = new Set<string>();
    for (const id of act) for (const x of s.landed[id].winner.supersedes ?? []) if (x !== id) superseded.add(x);
    return act.filter((id) => !superseded.has(id));
  }

  /**
   * Intents whose OWN tests failed in a suite: visible failures attributed to them, or failed counts
   * in their holdout bucket. A run-level failure (a holdout isolate that failed to load, timed out or
   * registered nothing) marks every hidden owner in failingOwners, but says nothing about which
   * intent broke, so it is not attributed here (contract breaks and revocation collateral use this).
   */
  private brokenOwners(r: SuiteResult): string[] {
    const out = new Set(r.visibleFailingOwners.filter((o) => o !== "repo" && o !== "integrity" && o !== "infrastructure"));
    for (const [o, c] of Object.entries(r.holdout.perOwner)) if (c.passed < c.total) out.add(o);
    return [...out];
  }

  private async eval(files: Files, intents: IntentTests[], repoTests?: Files): Promise<SuiteResult & { suite: Suite }> {
    const suite = buildSuite(files, intents, { repoTests, tagPaths: intents.length > 1 });
    return { ...(await runSuite(this.env.LOADER, this.sem, suite)), suite };
  }

  /** Agent-facing summary of what failed: visible owners, and the holdout as one word. */
  private failedSummary(r: SuiteResult): string {
    const parts = [...r.visibleFailingOwners];
    if (r.holdout.ran && !r.holdout.ok) parts.push("holdout");
    return parts.join(", ") || "checks";
  }

  /**
   * The test-integrity policy at landing (REVIEW #5): the candidate tree may not delete
   * pre-existing repo tests or change them outside the intent's test scope (verified renames
   * aside). Returns a reason when it does.
   */
  private testPolicyViolation(before: Files, cand: Files, w: Winner, renames: Rename[]): string | null {
    const tp = classifyTestChanges(before, cand, { inScope: testScopeOf(w.scope), renames });
    const bad = [...tp.deleted.map((p) => `${p} deleted`), ...tp.outOfScope.map((p) => `${p} changed outside the intent's scope`)];
    return bad.length ? `tests-weakened: ${bad.slice(0, 5).join("; ")}` : null;
  }

  // ---------------------------------------------------------------------------------------------
  // stage 1: land on live
  //
  // Group landing: up to `groupSize` queued winners are merged (or re-derived) and checked one on
  // top of the other, exactly as if they landed one by one, and then ONE atomic push moves `live`
  // and the evidence notes together. Each winner keeps its own commit, evidence note, ledger row
  // and checks; only the round trips to Artifacts are shared. (The integrator is the only writer
  // of live, so the chain is what sequential landing would have produced.)

  private async stage1Group(): Promise<void> {
    const s = this.s!;
    // after a group push was rejected (not a lost race), land one winner at a time to find the culprit
    const solo = this.soloLandings > 0;
    if (solo) this.soloLandings--;
    const max = solo ? 1 : Math.max(1, Math.min(s.groupSize ?? DEFAULTS.groupSize, s.queue.length));
    const candidates = s.queue.slice(0, max);
    const base = s.liveTip;
    let tip = base;
    let tipFiles: Files | null = null;
    const prepared: Prepared[] = [];
    const pendingRenames: { from: string; to: string }[] = [];
    const revoked = await this.dropRevoked(candidates); // one ledger round trip for the group
    for (const w of candidates) {
      if (revoked.has(w) || !s.queue.includes(w)) continue;
      const t0 = Date.now();
      this.prof.stage1++;
      let p: Prepared | null;
      try {
        p = await this.prepare(w, tip, tipFiles, pendingRenames, t0);
      } catch (e) {
        w.failures = (w.failures ?? 0) + 1;
        log("trunk", `stage 1 failed for ${w.intentId}/${w.attemptId} (${w.failures}x): ${errMsg(e)}`);
        this.prof.stage1Ms += Date.now() - t0;
        if (w.failures >= 3) await this.giveBack(w, `integrator error: ${errMsg(e)}`, "conflict");
        else if (!prepared.length) throw e; // nothing prepared: the pump backs off and retries
        break; // push what is prepared; this winner is retried from the queue
      }
      this.prof.stage1Ms += Date.now() - t0;
      if (!p) continue; // given back (re-raced, re-derive failed, needs re-plan)
      prepared.push(p);
      for (const r of p.renames) pendingRenames.push({ from: r.from, to: r.to ?? "" }); // as the ledger stores them ("" = deleted)
      tip = p.commit;
      tipFiles = p.files;
    }
    if (!prepared.length) return;
    try {
      await this.pushGroup(base, prepared);
    } catch (e) {
      if (!(e instanceof PushRejected)) throw e;
      // REVIEW #14: a lone winner whose push was rejected for a reason other than a lost race
      const w = prepared[0].w;
      w.failures = (w.failures ?? 0) + 1;
      log("trunk", `stage 1 failed for ${w.intentId}/${w.attemptId} (${w.failures}x): ${errMsg(e)}`);
      if (w.failures >= 3) {
        await this.giveBack(w, `integrator error: ${errMsg(e)}`, "conflict");
        return;
      }
      await this.save();
      throw e; // the pump backs off and retries
    }
  }

  /** The attempt's tree: rebuilt from the changes carried from its evaluation, else fetched from its fork. */
  private async attemptTree(w: Winner): Promise<string> {
    const git = this.git();
    const t = Date.now();
    try {
      if (w.changes) {
        try {
          return await git.editTree(w.base, w.changes);
        } catch (e) {
          log("trunk", `carried changes of ${w.attemptId} not usable (${errMsg(e)}); fetching the fork`);
        }
      }
      await git.fetchRef(w.fork, "live").catch(() => null); // fork may be gone: the merge fails and we re-derive or re-open
      return w.commit;
    } finally {
      this.prof.fetchForkMs += Date.now() - t;
    }
  }

  /** Merge (or re-derive) one winner on `tip` and run its checks; returns the landing commit, or null when given back. */
  private async prepare(w: Winner, tip: string, tipFiles: Files | null, pendingRenames: { from: string; to: string }[], t0: number): Promise<Prepared | null> {
    const git = this.git();
    if (w.forceRederive) return this.rederive(w, w.forceRederive.reason, t0, undefined, tip, tipFiles, pendingRenames);
    let reason: string;
    let detail: unknown = undefined;
    try {
      const theirs = await this.attemptTree(w);
      const tm = Date.now();
      const m = await git.mergeTrees({ base: w.base, ours: tip, theirs, exclude: [".holdout/"] });
      this.prof.mergeMs += Date.now() - tm;
      if (m.clean) {
        const liveFiles = tipFiles ?? withoutHoldout(await git.readFiles(tip));
        const files = withoutHoldout(m.files);
        // REVIEW #5 at landing: the merged tree may not weaken the trunk's tests either. Replaying
        // the same recipe would produce the same edits, so this goes back to the agents.
        const violation = this.testPolicyViolation(liveFiles, files, w, w.evidence?.attestation?.renames ?? []);
        if (violation) {
          await this.publish("land.conflict", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason: violation, recipeKind: w.recipe?.kind ?? null });
          await this.giveBack(w, violation, "policy");
          return null;
        }
        const changed = changedPaths(liveFiles, files);
        const scoped = impactedRepoTests(files, changed);
        const tc = Date.now();
        const r = await this.eval(files, [await this.intentTests(w.intentId, w)], scoped);
        this.prof.checksMs += Date.now() - tc;
        if (r.ok) {
          // the review gate sits after the (split visible + holdout) fast checks; a parked winner
          // leaves the queue for the review queue and the rest of the group lands without it
          const gate = await this.passGate(w, { mode: "merge", before: liveFiles, after: files, changed, fast: r, scoped: Object.keys(scoped).length, rederiveReason: null });
          if (!gate) return null;
          return this.buildLanding(w, files, { mode: "merge", fast: r, scoped: Object.keys(scoped), changed, t0, tree: m.tree, parent: tip, before: liveFiles, gate });
        }
        reason = `fast checks failed after a clean merge (${this.failedSummary(r)})`;
        // visible run only (it never contains hidden tests), scrubbed again (REVIEW #19)
        detail = { visibleFailures: visibleFailuresFor(r, r.suite, 10) };
      } else {
        reason = `textual conflict in ${m.conflicts.join(", ")}`;
        detail = { conflicts: m.conflicts };
      }
    } catch (e) {
      reason = `merge failed: ${errMsg(e)}`;
    }
    await this.publish("land.conflict", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason, recipeKind: w.recipe?.kind ?? null });
    return this.rederive(w, reason, t0, detail, tip, tipFiles, pendingRenames);
  }

  /** Re-derive: replay the codemod recipe on `tip` in a Dynamic Worker and re-earn all evidence. */
  private async rederive(w: Winner, reason: string, t0: number, detail: unknown, tip: string, tipFiles: Files | null, pendingRenames: { from: string; to: string }[]): Promise<Prepared | null> {
    const tr0 = Date.now();
    this.prof.rederives++;
    try {
      return await this.rederiveBody(w, reason, t0, detail, tip, tipFiles, pendingRenames);
    } finally {
      this.prof.rederiveMs += Date.now() - tr0;
    }
  }

  private async rederiveBody(w: Winner, reason: string, t0: number, detail: unknown, tip: string, tipFiles: Files | null, pendingRenames: { from: string; to: string }[]): Promise<Prepared | null> {
    const s = this.s!;
    const git = this.git();
    if (!w.recipe || !replayable(w)) {
      // REVIEW #12: only a codemod whose replay at its base reproduced the pushed tree is replayed;
      // an unattested recipe is treated like a manual change and re-raced.
      const why = !w.recipe
        ? "no recipe to replay"
        : w.recipe.kind !== "codemod"
          ? `${w.recipe.kind} recipes are re-raced, not replayed`
          : `recipe not attested (its replay at the attempt's base did not reproduce the pushed tree: ${w.evidence?.attestation?.status ?? "not checked"}): re-raced, not replayed`;
      await this.giveBack(w, `${reason}; ${why}`, "conflict", detail);
      return null;
    }
    const tr = Date.now();
    const liveFiles = tipFiles ?? withoutHoldout(await git.readFiles(tip));
    // renames on the trunk (ledger) + renames landing earlier in this group (not in the ledger yet)
    const renames = [...(await ledger(this.env).renames(s.project)).map((r) => ({ from: r.from, to: r.to })), ...pendingRenames];
    const run = await runRecipe(this.env.LOADER, {
      recipeSource: w.recipe.source,
      files: liveFiles,
      renames,
      intent: { id: w.intentId, title: w.title },
      base: tip,
    });
    const rederiveMs = Date.now() - tr;
    if (!run.ok) {
      s.stats.rederiveFailed++;
      const why = run.needsReplan ? `needs re-plan: ${run.needsReplan}` : `re-derive failed: ${run.error}`;
      await this.publish("land.rederive_failed", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason: why, ms: rederiveMs });
      await this.giveBack(w, `${reason}; ${why}`, run.needsReplan ? "needs-replan" : "rederive-failed", detail);
      return null;
    }
    const files = applyRecipe(liveFiles, run);
    // Review fix: the recipe's output comes back from an isolate that also ran the agent's code, so
    // re-check it here. A replay may not write reserved paths, and (hardening, REVIEW #5) it obeys
    // the test-integrity policy: no deleted repo tests, no edits outside the intent's test scope
    // except verified renames, and in-scope edits may not check less than the live version.
    const reserved = [...Object.keys(run.changed), ...run.deleted].filter((p) => /^\.holdout(\/|$)/i.test(p));
    const replayRenames = verifyRenames(liveFiles, files, run.renames).verified;
    const violation = reserved.length ? `the replay writes reserved paths (${reserved.slice(0, 5).join(", ")})` : this.testPolicyViolation(liveFiles, files, w, replayRenames);
    if (violation) {
      s.stats.rederiveFailed++;
      await this.publish("land.rederive_failed", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason: violation, ms: rederiveMs });
      await this.giveBack(w, `${reason}; ${violation}`, "rederive-failed", detail);
      return null;
    }
    // Evaluate everything: every repo test, this intent's visible + hidden + postconditions, and
    // for bisection culprits also the intents they collided with.
    const extra = w.forceRederive?.extraIntents ?? [];
    const intents = [await this.intentTests(w.intentId, w)];
    for (const id of extra) if (id !== w.intentId && s.landed[id]) intents.push(await this.intentTests(id));
    const r = await this.eval(files, intents);
    if (!r.ok) {
      s.stats.rederiveFailed++;
      await this.publish("land.rederive_failed", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason: `re-derived change fails checks (${r.failingOwners.join(", ")})`, ms: rederiveMs });
      await this.giveBack(w, `${reason}; the re-derived change fails checks (${this.failedSummary(r)})`, "rederive-failed", { visibleFailures: visibleFailuresFor(r, r.suite, 10) });
      return null;
    }
    const tp = classifyTestChanges(liveFiles, files, { inScope: testScopeOf(w.scope), renames: replayRenames });
    if (tp.inScope.length) {
      const bt = repoTestFiles(liveFiles);
      const baseTests: Files = {};
      for (const p of tp.inScope) baseTests[p] = bt[p];
      const weakened = compareCensus(tp.inScope, await runCensus(this.env.LOADER, this.sem, liveFiles, baseTests), countsByFile(r.raw)).filter((c) => c.weakened);
      if (weakened.length) {
        s.stats.rederiveFailed++;
        const why = `tests-weakened: ${weakened.map((c) => `${c.path} ${c.why}`).join("; ")}`;
        await this.publish("land.rederive_failed", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, reason: why, ms: rederiveMs });
        await this.giveBack(w, `${reason}; ${why}`, "rederive-failed", detail);
        return null;
      }
    }
    this.pushStat("rederiveMs", rederiveMs);
    const changed = changedPaths(liveFiles, files);
    const gate = await this.passGate(w, { mode: "rederive", before: liveFiles, after: files, changed, fast: r, scoped: 0, rederiveReason: reason });
    if (!gate) return null; // parked for a human (review queue)
    return this.buildLanding(w, files, { mode: "rederive", fast: r, scoped: [], changed, t0, rederivedFrom: w.forceRederive?.from ?? w.commit, renames: replayRenames, rederiveMs, rederiveReason: reason, parent: tip, before: liveFiles, gate });
  }

  // ---------------------------------------------------------------------------------------------
  // the review gate: confidence-gated autonomy

  private questionsSha: string | null = null;

  private async gateQuestionsSha(): Promise<string> {
    this.questionsSha ??= await sha256Hex(JSON.stringify(GATE_QUESTIONS));
    return this.questionsSha;
  }

  /**
   * Ask the project's judge(s) whether this change may land without a human reading the diff.
   * Returns the record to land with, or null when the change was parked in the review queue.
   * Human-approved winners skip the judge (they still went through merge / re-derive, fast checks,
   * and get a CAS push like everything else). Judge errors fail closed: a human decides.
   */
  private async passGate(
    w: Winner,
    o: { mode: "merge" | "rederive"; before: Files; after: Files; changed: string[]; fast: SuiteResult; scoped: number; rederiveReason: string | null },
  ): Promise<GateRecord | null> {
    const s = this.s!;
    const R = s.review;
    const t0 = Date.now();
    const questions = { id: GATE_QUESTIONS_ID, sha256: await this.gateQuestionsSha() };
    const changeSha256 = await sha256Hex(changeIdentity(o.before, o.after, o.changed));
    let approvalNote: string | null = null;
    if (w.review) {
      // Second review: an approval covers the diff the human was shown, not the attempt. When live
      // moved and the merge (or a re-derive) now produces other edits, neither the human nor the
      // judge has seen what would land: drop the approval and let the judge decide again (it parks
      // the change for a new review unless it is confident). Cards without a recorded diff identity
      // (older states) keep the previous behaviour.
      const approved = await this.getCard(w.review.id);
      if (approved?.changeSha256 && approved.changeSha256 !== changeSha256) {
        approvalNote = `approval ${w.review.id} by ${w.review.reviewer} covered a different diff than the one landing now (${o.mode} on the moved live): judged again`;
        approved.outcome = { status: "approval did not cover the diff landing now: judged again", at: Date.now() };
        await this.putCard(approved);
        w.review = undefined;
        await this.publish("review.approval_stale", { reviewId: approved.id, intentId: w.intentId, attemptId: w.attemptId, mode: o.mode });
      }
    }
    if (w.review) {
      // the judgement that sent it to a human (kept with the card) stays part of the record
      const prior = (await this.getCard(w.review.id))?.gate ?? null;
      return {
        decision: "human",
        p: prior?.p ?? null,
        threshold: prior?.threshold ?? null,
        reasons: [...(prior?.reasons ?? []), `approved in review ${w.review.id} by ${w.review.reviewer}${w.review.reason ? `: ${w.review.reason}` : ""}`],
        questions: prior?.questions ?? questions,
        stateSha256: prior?.stateSha256 ?? null,
        judges: prior?.judges ?? [],
        signals: prior?.signals ?? [],
        at: Date.now(),
        ms: 0,
        ...(prior?.state ? { state: prior.state } : {}),
        review: { id: w.review.id, kind: w.review.kind, reviewer: w.review.reviewer, reason: w.review.reason, at: w.review.at },
      };
    }
    if (!R.config.enabled) {
      return { decision: "off", p: null, threshold: null, reasons: ["review gate disabled for this project"], questions, stateSha256: null, judges: [], signals: [], at: Date.now(), ms: 0 };
    }
    const [agent, model, key] = await ledger(this.env).principalViews([w.agent, w.model, w.key]);
    const state = buildGateState({
      intent: { id: w.intentId, key: w.intentKey, title: w.title, goal: w.goal ?? "", scope: w.scope, risk: w.risk ?? "normal", supersedes: w.supersedes ?? [], round: w.round },
      attempt: {
        visible: w.evidence.visible, hidden: w.evidence.hidden, postconditions: w.evidence.postconditions, goodhartGap: w.evidence.goodhartGap,
        flags: w.evidence.flags, repoTestsDelta: w.evidence.repoTestsDelta, recipeKind: w.recipe?.kind ?? "manual",
      },
      mode: o.mode,
      rederiveReason: o.rederiveReason,
      before: o.before,
      after: o.after,
      changed: o.changed,
      fast: { ok: o.fast.ok, visible: { passed: o.fast.raw.visible.passed, total: o.fast.raw.visible.total }, hidden: { passed: o.fast.raw.hidden.passed, total: o.fast.raw.hidden.total }, scopedRepoTests: o.scoped },
      principals: { agent, model, key },
      sensitive: R.config.sensitive,
      includePatch: R.config.includePatch,
      patchMaxChars: R.config.patchMaxChars,
    });
    const stateSha256 = await sha256Hex(JSON.stringify(state));
    const specs = [R.config.judge, ...(R.config.jury ? [R.config.jury] : [])];
    const outcomes: JudgeOutcome[] = await Promise.all(
      specs.map(async (spec): Promise<JudgeOutcome> => {
        let judge;
        try {
          judge = makeJudge(this.env, spec);
        } catch (e) {
          return { judge: { kind: spec === "jev" ? "jev" : spec === "mock" ? "mock" : "clef", model: spec, version: "", label: spec }, p: null, error: errMsg(e) };
        }
        try {
          const j = await judge.ask({ state, questions: GATE_QUESTIONS });
          return { judge: j.judge, p: noulOf(j.answers, DECISION_QUESTION), answers: j.answers, usage: j.usage, latencyMs: j.latencyMs, ...(j.explain ? { explain: j.explain } : {}) };
        } catch (e) {
          return { judge: { kind: judge.kind, model: judge.model, version: "", label: judge.label }, p: null, error: errMsg(e) };
        }
      }),
    );
    const d = decide(outcomes, R.config.threshold, R.config.disagreement, forcedReviewReasons(state));
    if (approvalNote) d.reasons = [approvalNote, ...d.reasons];
    R.stats.judged++;
    if (d.decision === "auto") R.stats.auto++;
    else R.stats.review++;
    if (outcomes.some((x) => x.error)) R.stats.errors++;
    const record: GateRecord = {
      decision: d.decision,
      p: d.p,
      threshold: R.config.threshold,
      reasons: d.reasons,
      questions,
      stateSha256,
      judges: outcomes.map((x) => ({
        kind: x.judge.kind, model: x.judge.model, version: x.judge.version, label: x.judge.label, p: x.p,
        ...(x.answers ? { answers: x.answers } : {}), ...(x.usage !== undefined ? { usage: x.usage } : {}), ...(x.latencyMs !== undefined ? { latencyMs: x.latencyMs } : {}),
        ...(x.error ? { error: x.error } : {}), ...(x.explain ? { explain: x.explain } : {}),
      })),
      signals: signalsOf(state),
      at: Date.now(),
      ms: Date.now() - t0,
      state,
    };
    await this.save();
    await this.publish("gate.judged", {
      intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent, model: w.model,
      decision: d.decision, p: d.p, threshold: R.config.threshold, reasons: d.reasons,
      judges: record.judges.map((j) => ({ kind: j.kind, model: j.model, version: j.version, p: j.p, error: j.error ?? null })), ms: record.ms,
    });
    if (d.decision === "auto") return record;
    await this.parkForReview(w, record, o.mode, changeSha256);
    return null;
  }

  private cardBase(w: Winner, gate: GateRecord | null, mode: "merge" | "rederive", kind: "gate" | "contract"): ReviewCard {
    const s = this.s!;
    const st = gate?.state ?? null;
    return {
      id: `rev_${s.project}_${++s.review.seq}`,
      project: s.project,
      kind,
      status: "pending",
      createdAt: Date.now(),
      decidedAt: null,
      reviewer: null,
      reason: null,
      why: gate?.reasons.join("; ") ?? "",
      signals: gate?.signals ?? [],
      intent: { id: w.intentId, key: w.intentKey, title: w.title, goal: w.goal ?? "", round: w.round },
      attempt: { id: w.attemptId, agent: w.agent, model: w.model, key: w.key, recipeKind: w.recipe?.kind ?? "manual", recipeHash: w.recipe?.hash ?? "none" },
      change: st
        ? { mode, files: st.change.files, linesAdded: st.change.linesAdded, linesRemoved: st.change.linesRemoved, patch: st.change.patch, patchTruncated: st.change.patchTruncated }
        : { mode, files: [], linesAdded: w.evidence.diffStats.added, linesRemoved: w.evidence.diffStats.removed, patch: null },
      evidence: { visible: { ...w.evidence.visible }, hidden: { ...w.evidence.hidden }, goodhartGap: w.evidence.goodhartGap, flags: [...w.evidence.flags] },
      author: st ? { minTrust: st.author.minTrust, agent: st.author.agent.trust, model: st.author.model.trust, key: st.author.key.trust } : null,
      gate,
      winner: { ...w },
    };
  }

  private async getCard(id: string): Promise<ReviewCard | null> {
    return (await this.ctx.storage.get<ReviewCard>(`card:${id}`)) ?? null;
  }

  private async putCard(card: ReviewCard): Promise<void> {
    const R = this.s!.review;
    await this.ctx.storage.put(`card:${card.id}`, card);
    if (card.status === "pending") {
      if (!R.pending.includes(card.id)) R.pending.push(card.id);
      return;
    }
    R.pending = R.pending.filter((x) => x !== card.id);
    if (!R.recent.includes(card.id)) R.recent.push(card.id);
    // decided cards: keep the 50 most recent (older ones are deleted; the ledger, events and git keep the history)
    while (R.recent.length > 50) await this.ctx.storage.delete(`card:${R.recent.shift()}`);
  }

  private async getCards(ids: string[]): Promise<ReviewCard[]> {
    const out: ReviewCard[] = [];
    for (let i = 0; i < ids.length; i += 100) {
      const m = await this.ctx.storage.get<ReviewCard>(ids.slice(i, i + 100).map((id) => `card:${id}`));
      for (const id of ids.slice(i, i + 100)) {
        const c = m.get(`card:${id}`);
        if (c) out.push(c);
      }
    }
    return out;
  }

  /** Park a winner the judge was not confident about: out of the queue, into the review queue. */
  private async parkForReview(w: Winner, gate: GateRecord, mode: "merge" | "rederive", changeSha256: string): Promise<void> {
    const s = this.s!;
    const card = this.cardBase(w, gate, mode, "gate");
    card.changeSha256 = changeSha256; // second review: the approval will cover exactly this diff
    await this.putCard(card);
    s.queue = s.queue.filter((q) => q !== w);
    await this.save();
    // a parked change holds no admission slot (it re-enters the queue on approval)
    await this.release({ attemptId: w.attemptId });
    await this.intent(w.intentId).awaitingReview({ reviewId: card.id, kind: "gate", p: gate.p, threshold: gate.threshold, reason: card.why });
    await this.publish("review.requested", {
      reviewId: card.id, kind: "gate", intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent, model: w.model,
      p: gate.p, threshold: gate.threshold, why: card.why, signals: card.signals,
    });
  }

  /** Threshold auto-tuning (review/gate.ts tune()): misses raise it, clean streaks relax it. */
  private async tuneThreshold(ev: TuneEvent, detail: string): Promise<void> {
    const R = this.s!.review;
    if (ev.kind === "miss") R.stats.misses++;
    const r = tune(R.config, { threshold: R.config.threshold, streak: R.streak }, ev);
    R.config.threshold = r.threshold;
    R.streak = r.streak;
    if (!r.change) return;
    R.thresholdLog.push({ at: Date.now(), from: r.change.from, to: r.change.to, cause: r.change.cause, detail });
    if (R.thresholdLog.length > 100) R.thresholdLog.shift();
    await this.save();
    await this.publish("gate.threshold", { from: r.change.from, to: r.change.to, cause: r.change.cause, detail });
  }

  /**
   * Review fix: a winner whose agent, model or key is on the CRL never lands, however it reached
   * the queue (a claim or a win that raced the revocation, or a project-scoped revoke while it was
   * queued in another project). runRevocation() only purges the queue it sees when it runs.
   * Drops the revoked winners among `ws` (one ledger round trip for a whole group); returns them.
   */
  private async dropRevoked(ws: Winner[]): Promise<Set<Winner>> {
    const dropped = new Set<Winner>();
    if (!ws.length) return dropped;
    const hits = await ledger(this.env).revokedAmongEach(ws.map((w) => [w.agent, w.model, w.key]));
    for (let i = 0; i < ws.length; i++) {
      const hit = hits[i];
      if (!hit) continue;
      await this.dropOne(ws[i], hit);
      dropped.add(ws[i]);
    }
    return dropped;
  }

  private async dropOne(w: Winner, hit: { principal: string; crlId: string | null }): Promise<void> {
    const s = this.s!;
    s.queue = s.queue.filter((q) => q !== w);
    s.stats.reopened++;
    await this.save();
    await this.release({ attemptId: w.attemptId });
    await this.publish("land.revoked_dropped", { intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, model: w.model, principal: hit.principal, crlId: hit.crlId });
    await this.intent(w.intentId).reopen({ reason: `winner's principal ${hit.principal} is revoked (${hit.crlId ?? "crl"})`, cause: "revoke", exclude: [hit.principal] });
  }

  /** Hand an intent back to the agents (or to re-plan) and drop it from the queue. */
  private async giveBack(w: Winner, reason: string, cause: "conflict" | "rederive-failed" | "needs-replan" | "bisect" | "policy", detail?: unknown): Promise<void> {
    const s = this.s!;
    s.queue = s.queue.filter((q) => q !== w && !(q.attemptId === w.attemptId && q.intentId === w.intentId && q.commit === w.commit));
    s.stats.reopened++;
    delete s.landed[w.intentId];
    await this.save();
    await this.release({ attemptId: w.attemptId });
    await this.intent(w.intentId).reopen({ reason, cause, detail, replan: cause === "needs-replan" });
  }

  /** The landing commit for one winner on `parent` (not pushed yet), with its evidence and note. */
  private async buildLanding(
    w: Winner,
    files: Files,
    o: { mode: "merge" | "rederive"; fast: SuiteResult; scoped: string[]; changed: string[]; t0: number; rederivedFrom?: string; renames?: Rename[]; rederiveMs?: number; rederiveReason?: string; tree?: string; parent: string; before: Files; gate?: GateRecord },
  ): Promise<Prepared> {
    const s = this.s!;
    const git = this.git();
    const parent = o.parent;
    const recipeHash = w.recipe?.hash ?? "none";
    // REVIEW #11: renames that reach the ledger (and steer every later re-derive) come only from a
    // platform-side replay: the attested replay at the attempt's base (merge landings) or the
    // re-derive replay itself, re-verified against the tree that lands. Never .holdout/meta.json.
    const renames = verifyRenames(o.before, files, o.mode === "rederive" ? o.renames ?? [] : w.evidence?.attestation?.renames ?? []).verified;
    const evidence = {
      attempt: w.evidence,
      landing: {
        mode: o.mode,
        parent,
        base: w.base,
        changed: o.changed,
        checks: {
          ok: o.fast.ok,
          visible: o.fast.raw.visible,
          hidden: { passed: o.fast.raw.hidden.passed, total: o.fast.raw.hidden.total },
          scopedRepoTests: o.scoped,
          durationMs: o.fast.durationMs,
          inputsHash: o.fast.inputsHash,
        },
        ...(o.mode === "rederive" ? { rederive: { from: o.rederivedFrom, reason: o.rederiveReason, ms: o.rederiveMs, renames } } : {}),
        // REVIEW #12: whether later re-derives may replay this recipe, and the renames recorded
        recipeAttestation: w.evidence?.attestation?.status ?? "none",
        replayable: replayable(w),
        renames,
        // the review gate: judge kind, model and version, the question set (in full, so the
        // judgement can be re-run on `state`), the probabilities and the decision
        ...(o.gate ? { gate: { ...o.gate, questionSet: GATE_QUESTIONS } } : {}),
      },
      intent: { id: w.intentId, key: w.intentKey, title: w.title, round: w.round, ...(w.supersedes?.length ? { supersedes: w.supersedes } : {}) },
      principals: { agent: w.agent, model: w.model, key: w.key },
      landedAt: new Date().toISOString(),
    };
    // hidden-test results never reach the note (forks copy notes): see src/evidence-seal.ts
    const { pub, sealed } = splitEvidence(evidence);
    const sealedJson = JSON.stringify(sealed);
    const pubEvidence = { ...pub, sealed: { hmacSha256: await hmacHex(await this.sealKey(), sealedJson) } };
    const evidenceJson = JSON.stringify(pubEvidence);
    const evidenceHash = await sha256Hex(evidenceJson);
    const message = landedMessage(w, { evidenceHash, recipeHash, rederivedFrom: o.mode === "rederive" ? o.rederivedFrom : null, project: s.project, gate: o.gate ?? null });
    const commit = await git.commitFiles({ files, parents: [parent], message, author: agentIdentity(w.agent), committer: BOT, tree: o.tree });
    // Retention (owner decision 2026-10-03): sealed records are kept forever, also after a revert or
    // revocation. They are small, and /api/rejudge and /api/evidence need them for any landed commit.
    await this.ctx.storage.put(`sealed:${commit}`, sealedJson);
    const note = {
      schema: "holdout.evidence/v2",
      evidence: pubEvidence,
      evidenceSha256: evidenceHash,
      recipe: w.recipe ? { sha256: w.recipe.hash.replace(/^sha256:/, ""), kind: w.recipe.kind, source: w.recipe.source } : null,
      postconditions: w.post ? { sha256: await sha256Hex(w.post), source: w.post } : null,
    };
    const gateSummary: GateSummary | null = o.gate
      ? { decision: o.gate.decision, p: o.gate.p, threshold: o.gate.threshold, judge: o.gate.judges[0] ? `${o.gate.judges[0].kind}/${o.gate.judges[0].version || o.gate.judges[0].model}` : null, reviewer: o.gate.review?.reviewer ?? null }
      : null;
    return {
      w, commit, parent, files, mode: o.mode, fast: o.fast, scoped: o.scoped, changed: o.changed, t0: o.t0, rederivedFrom: o.rederivedFrom, rederiveMs: o.rederiveMs, rederiveReason: o.rederiveReason,
      recipeHash, evidenceHash, noteText: JSON.stringify(note, null, 2) + "\n", renames, gate: o.gate ?? null, gateSummary,
    };
  }

  /** One atomic push of live + evidence notes for a prepared group, then the bookkeeping per landing. */
  private async pushGroup(base: string, prepared: Prepared[]): Promise<void> {
    const s = this.s!;
    const git = this.git();
    // Review fix (kept for groups): re-check the CRL right before the push. A winner revoked since it
    // was prepared is dropped and the group is rebuilt without it on the next pump iteration (later
    // commits of the group were built on it).
    if ((await this.dropRevoked(prepared.map((p) => p.w))).size) return;
    const tl = Date.now();
    let notesTip = s.notesTip;
    for (const p of prepared) notesTip = await git.addNote({ notesRef: NOTES_REF, target: p.commit, text: p.noteText, parent: notesTip, author: BOT });
    const tip = prepared[prepared.length - 1].commit;
    // a green batch's verified fast-forward rides along (it is an ancestor of the new live tip)
    let vp = this.verifiedPending && this.verifiedPending.gen === this.gen && !s.paused ? this.verifiedPending : null;
    if (vp && vp.candidate !== s.verifiedTip && !(await git.isAncestor(s.verifiedTip, vp.candidate))) vp = null;
    const updates = [
      { ref: "refs/heads/live", oid: tip, expectedOld: base },
      { ref: NOTES_REF, oid: notesTip!, expectedOld: s.notesTip },
    ];
    if (vp && vp.candidate !== s.verifiedTip) updates.push({ ref: "refs/heads/verified", oid: vp.candidate, expectedOld: s.verifiedTip });
    const tp = Date.now();
    let pushed: { ok: boolean; error?: string; partial?: string[] };
    const faulty = testHooksEnabled(this.env) ? prepared.filter((p) => takeFault(p.w.faults, "land:push-reject")) : [];
    if (faulty.length) {
      await this.save();
      pushed = { ok: false, error: "pre-receive hook declined (injected fault, test hook)" };
    } else {
      // REVIEW S7: a restart between this push and the bookkeeping below must not re-prepare the
      // winners (they would land again as empty duplicates). resumePendingGroup() finishes it.
      const pending: PendingGroup = { base, tip, notesTip: notesTip!, verified: vp && vp.candidate !== s.verifiedTip ? vp.candidate : null, prepared: prepared.map(slimPrepared) };
      await this.ctx.storage.put(PENDING_GROUP, pending);
      pushed = await git.pushRefs(s.project, updates);
    }
    this.prof.pushLiveMs += Date.now() - tp;
    if (!pushed.ok) {
      await this.ctx.storage.delete(PENDING_GROUP);
      const cur = await git.fetchRef(s.project, "live");
      const notesNow = await git.fetchRef(s.project, NOTES_REF);
      let verifiedRaced = false;
      if (updates.length > 2) {
        const verNow = await git.fetchRef(s.project, "verified");
        if (verNow !== s.verifiedTip) {
          verifiedRaced = true;
          this.verifiedPending = null;
          await this.publish("trunk.error", { error: `verified CAS failed in a group push: ${pushed.error}` });
        }
      }
      const raced = (!!cur && cur !== base) || notesNow !== s.notesTip || verifiedRaced;
      s.notesTip = notesNow;
      if (cur) s.liveTip = cur;
      if (raced) {
        // CAS lost (a ref moved under us): refetch and retry the group from the top, a bounded number
        // of times in a row (REVIEW #14).
        this.prof.casRetries++;
        log("trunk", `live/notes CAS failed (${pushed.error}); live is now ${cur}`);
        for (const p of prepared) p.w.casLosses = (p.w.casLosses ?? 0) + 1;
        await this.save();
        await this.publish("land.cas_retry", { intentId: prepared[0].w.intentId, expected: base, current: cur, group: prepared.length, losses: prepared[0].w.casLosses });
        for (const p of prepared) if ((p.w.casLosses ?? 0) >= MAX_CAS_LOSSES) await this.giveBack(p.w, `lost the live compare-and-swap ${p.w.casLosses} times in a row`, "conflict");
        return; // the winners stay queued; the pump loop retries
      }
      await this.save();
      // REVIEW #14: no ref moved, so this was not a lost race but a rejection (hook, policy, pack).
      // In a group the culprit is unknown: land the group's winners one at a time until it shows.
      // Alone, the rejection is a stage-1 failure of that winner (retried after the pump's back-off,
      // handed back after 3; stage1Group counts it).
      if (prepared.length > 1) {
        this.soloLandings = Math.max(this.soloLandings, prepared.length * 3);
        log("trunk", `group push rejected (${pushed.error}); landing one winner at a time`);
        return;
      }
      throw new PushRejected(`push to live rejected: ${pushed.error ?? "unknown reason"}`);
    }
    if (testHooksEnabled(this.env) && prepared.some((p) => takeFault(p.w.faults, "land:crash-after-push"))) {
      throw new Error("injected fault: crashed after the group push, before its bookkeeping (test hook)");
    }
    await this.bookkeepGroup(prepared, tip, notesTip!, pushed, vp, tl);
  }

  /**
   * REVIEW S7: a group push that reached the remote but not its bookkeeping (a restart, an eviction,
   * a crash) is finished from the record written before the push, instead of re-preparing the
   * winners. A record whose tip never reached live is dropped (the push did not happen).
   */
  private async resumePendingGroup(): Promise<boolean> {
    const pg = await this.ctx.storage.get<PendingGroup>(PENDING_GROUP);
    if (!pg) return false;
    const s = this.s!;
    const git = this.git();
    const live = await git.fetchRef(s.project, "live");
    const landed = !!live && (live === pg.tip || (await git.isAncestor(pg.tip, live).catch(() => false)));
    if (!landed) {
      await this.ctx.storage.delete(PENDING_GROUP);
      return false;
    }
    const prepared: Prepared[] = pg.prepared.map((p) => ({ ...p, w: s.queue.find((q) => q.attemptId === p.w.attemptId) ?? p.w }));
    const notesNow = (await git.fetchRef(s.project, NOTES_REF)) ?? pg.notesTip;
    const vp = pg.verified && this.verifiedPending?.candidate === pg.verified && this.verifiedPending.gen === this.gen ? this.verifiedPending : null;
    log("trunk", `resuming the bookkeeping of a pushed group (${prepared.length} landing(s), tip ${pg.tip.slice(0, 10)})`);
    await this.publish("land.resumed", { tip: pg.tip, base: pg.base, group: prepared.length, intents: prepared.map((p) => p.w.intentId) });
    await this.bookkeepGroup(prepared, pg.tip, notesNow, { ok: true }, vp, Date.now());
    return true;
  }

  /** Everything after a successful group push: state, ledger rows, intents, events (REVIEW S7: resumable). */
  private async bookkeepGroup(prepared: Prepared[], tip: string, notesTip: string, pushed: { ok: boolean; partial?: string[] }, vpIn: TrunkDO["verifiedPending"], tl: number): Promise<void> {
    const s = this.s!;
    const git = this.git();
    let vp = vpIn;
    for (const p of prepared) p.w.casLosses = 0;
    s.liveTip = tip;
    s.notesTip = notesTip;
    if (pushed.partial?.length) {
      // non-atomic server: live moved, a follow-up ref did not. Resync it from the server.
      await this.publish("trunk.error", { error: `live moved but ${pushed.partial.join(", ")} did not (non-atomic push)` });
      if (pushed.partial.includes(NOTES_REF)) s.notesTip = await git.fetchRef(s.project, NOTES_REF);
      if (pushed.partial.includes("refs/heads/verified")) vp = null; // stays in verifiedPending; pushed again later
    }
    const now = Date.now();
    const L = ledger(this.env);
    await L.recordLandings(prepared.map((p) => {
      const w = p.w;
      return {
        commit: p.commit, project: s.project, intent: w.intentId, intentTitle: w.title, attempt: w.attemptId, agent: w.agent, model: w.model, key: w.key,
        recipeHash: p.recipeHash, recipeKind: w.recipe?.kind ?? "manual", evidenceHash: `sha256:${p.evidenceHash}`,
        evidence: { visible: w.evidence.visible, hidden: w.evidence.hidden, goodhartGap: w.evidence.goodhartGap, landing: p.mode, checksMs: p.fast.durationMs, attestation: w.evidence.attestation?.status ?? "none", ...(p.gateSummary ? { gate: p.gateSummary } : {}) },
        base: w.base, rederivedFrom: p.mode === "rederive" ? p.rederivedFrom ?? null : null, rebuiltFrom: null, files: p.changed,
        liveAt: now, status: "live" as const, kind: p.mode === "rederive" ? "rederived" : "landing", renames: p.renames,
      };
    }));
    for (const p of prepared) {
      const w = p.w;
      const gateDecision = p.gate && p.gate.decision !== "review" ? p.gate.decision : undefined;
      s.queue = s.queue.filter((q) => q.attemptId !== w.attemptId);
      s.onLive.push({ commit: p.commit, intentId: w.intentId, kind: p.mode === "rederive" ? "rederived" : "landing", landedAt: now, ...(gateDecision ? { gate: gateDecision } : {}) });
      if (s.batchDueAt === null) s.batchDueAt = now + s.batchTimerMs;
      s.landed[w.intentId] = { intentId: w.intentId, tag: w.tag, title: w.title, commit: p.commit, winner: { ...w, forceRederive: undefined, changes: undefined }, gate: p.gateSummary };
      s.stats.landed++;
      if (p.mode === "rederive") s.stats.rederived++;
      if (p.gate?.review) {
        s.review.stats.humanLandings++;
        const card = await this.getCard(p.gate.review.id);
        if (card) {
          card.outcome = { status: "landed", at: now, commit: p.commit };
          await this.putCard(card);
        }
      }
      this.pushStat("stage1Ms", now - p.t0);
      this.pushStat("timeToLiveMs", now - w.queuedAt);
      this.stripAdd({ commit: p.commit, kind: p.mode === "rederive" ? "rederived" : "landing", intentId: w.intentId, title: w.title, agent: w.agent, model: w.model, at: now, status: "live", ...(p.gate?.review ? { note: `reviewed by ${p.gate.review.reviewer}` } : {}) });
    }
    void this.ctx.storage.delete(PENDING_GROUP); // coalesced with the save below into one atomic write
    await this.save();
    await Promise.all(prepared.map(async (p) => {
      const w = p.w;
      await this.intent(w.intentId).landed({ attemptId: w.attemptId, commit: p.commit, rederived: p.mode === "rederive", at: now, gate: p.gateSummary });
      await this.publish(p.mode === "rederive" ? "land.rederived" : "land.live", {
        intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent, model: w.model, commit: p.commit, parent: p.parent,
        rederivedFrom: p.mode === "rederive" ? p.rederivedFrom : undefined, rederiveMs: p.rederiveMs, reason: p.rederiveReason,
        scopedTests: p.scoped.length, checksMs: p.fast.durationMs, stage1Ms: now - p.t0, msFromWin: now - w.queuedAt, onLive: s.onLive.length,
        batchSize: s.batchSize, group: prepared.length, gate: p.gateSummary, ...(w.supersedes?.length ? { supersedes: w.supersedes } : {}),
      });
    }));
    // contracts these landings supersede stop being enforced from their commits on (see contracts())
    for (const p of prepared) {
      for (const id of p.w.supersedes ?? []) {
        if (id === p.w.intentId || !s.landed[id]) continue;
        await this.intent(id).superseded({ by: p.w.intentId, byKey: p.w.intentKey, title: p.w.title, commit: p.commit });
      }
    }
    await this.trackRevocationOutcomes(prepared.map((p) => ({ w: p.w, commit: p.commit })));
    // a human vouched for these authors: credited once the approved change is on live (REVIEW S10)
    for (const principals of approvalCredits(prepared)) await ledger(this.env).adjustTrust(principals, +0.02, "landed");
    if (vp) {
      this.verifiedPending = null;
      if (vp.candidate !== s.verifiedTip) await this.verifiedMoved(s.verifiedTip, vp.candidate, vp.batch, vp.t0, vp.r);
      this.prof.stage2Ms += Date.now() - vp.t0;
    }
    for (let i = 0; i < prepared.length; i++) this.landTimes.push(now);
    if (this.landTimes.length > 2000) this.landTimes.splice(0, this.landTimes.length - 2000);
    this.prof.landMs += Date.now() - tl;
    this.prof.groups++;
    this.prof.groupMax = Math.max(this.prof.groupMax, prepared.length);
  }

  /** Append notes (one notes commit each) and push refs/notes/evidence with CAS. */
  private async writeNotes(notes: { target: string; text: string }[]): Promise<void> {
    const s = this.s!;
    const git = this.git();
    for (let attempt = 0; attempt < 4; attempt++) {
      let tip = s.notesTip;
      for (const n of notes) tip = await git.addNote({ notesRef: NOTES_REF, target: n.target, text: n.text, parent: tip, author: BOT });
      const r = await git.push(s.project, NOTES_REF, tip!, s.notesTip);
      if (r.ok) {
        s.notesTip = tip;
        return;
      }
      s.notesTip = await git.fetchRef(s.project, NOTES_REF);
    }
    log("trunk", "could not push evidence notes after retries");
  }

  // ---------------------------------------------------------------------------------------------
  // stage 2: batched full checks -> verified

  /** Start the full checks of the batch (everything on live, not yet verified) in the background. */
  private async startVerify(): Promise<void> {
    const s = this.s!;
    const git = this.git();
    const t0 = Date.now();
    const batch = s.onLive.slice();
    const candidate = s.liveTip;
    const batchIntents = [...new Set(batch.map((b) => b.intentId).filter((x): x is string => !!x && !!s.landed[x]))];
    // Full checks: every repo test plus the contracts of every landed, non-superseded intent (the
    // batch's own intents among them). Everything in s.landed is on live up to the candidate.
    const contracts = this.contracts(Object.keys(s.landed));
    const superseded = Object.keys(s.landed).filter((id) => !contracts.includes(id));
    const intents = await Promise.all(contracts.map((id) => this.intentTests(id)));
    await this.publish("verify.started", { candidate, commits: batch.length, intents: batchIntents, contracts: contracts.length, superseded });
    const v: NonNullable<TrunkDO["verify"]> = { gen: this.gen, batch, candidate, t0, contracts: contracts.length, done: false, result: null, error: null, promise: Promise.resolve() };
    v.promise = (async () => {
      try {
        const files = await git.readFiles(candidate);
        const tc = Date.now();
        v.result = await this.eval(files, intents);
        this.prof.stage2ChecksMs += Date.now() - tc;
      } catch (e) {
        v.error = e;
      } finally {
        v.done = true;
        void this.kick();
      }
    })();
    this.verify = v;
  }

  /** Apply a finished batch check (serialized in the pump): queue the verified fast-forward, or bisect and evict. */
  private async applyVerify(): Promise<void> {
    const s = this.s!;
    const v = this.verify!;
    this.verify = null;
    if (v.gen !== this.gen || s.paused) return; // live was rewritten (eviction, revocation) or stage 2 is paused
    if (v.error || !v.result) {
      log("trunk", `batch checks failed to run: ${errMsg(v.error)}`);
      await this.publish("trunk.error", { error: `batch checks failed to run: ${errMsg(v.error)}` });
      return; // retried: the batch is still due
    }
    this.prof.stage2++;
    s.stats.batches++;
    if (v.result.ok) {
      // ride along with the next group push when one is coming, else push verified alone
      this.verifiedPending = { gen: v.gen, batch: v.batch, candidate: v.candidate, t0: v.t0, r: v.result };
      if (!s.queue.length) await this.flushVerified();
      return;
    }
    s.stats.batchFailures++;
    await this.publish("verify.failed", { candidate: v.candidate, commits: v.batch.length, failing: v.result.failingOwners, contracts: v.contracts, ms: Date.now() - v.t0 });
    const tb = Date.now();
    await this.bisectAndEvict(v.batch, v.t0, v.result);
    this.prof.bisectMs += Date.now() - tb;
    this.prof.stage2Ms += Date.now() - v.t0;
  }

  private async flushVerified(): Promise<void> {
    const vp = this.verifiedPending;
    this.verifiedPending = null;
    if (!vp || vp.gen !== this.gen || this.s!.paused) return;
    await this.advanceVerified(vp.candidate, vp.batch, vp.t0, vp.r);
    this.prof.stage2Ms += Date.now() - vp.t0;
  }

  private async advanceVerified(candidate: string, batch: OnLive[], t0: number, r?: SuiteResult): Promise<boolean> {
    const s = this.s!;
    const git = this.git();
    const from = s.verifiedTip;
    if (from !== candidate && !(await git.isAncestor(from, candidate))) {
      log("trunk", `refusing to move verified backwards/sideways: ${from} -> ${candidate}`);
      await this.publish("trunk.error", { error: "verified fast-forward refused (not a descendant)", from, candidate });
      return false;
    }
    const pushed = await git.push(s.project, "refs/heads/verified", candidate, from);
    if (!pushed.ok) {
      await this.publish("trunk.error", { error: `verified CAS failed: ${pushed.error}` });
      return false;
    }
    await this.verifiedMoved(from, candidate, batch, t0, r);
    return true;
  }

  /** Bookkeeping once `verified` moved from `from` to `candidate` (pushed alone or with a group). */
  private async verifiedMoved(from: string, candidate: string, batch: OnLive[], t0: number, r?: SuiteResult): Promise<void> {
    const s = this.s!;
    const now = Date.now();
    s.verifiedTip = candidate;
    s.verifiedLog.push({ tip: candidate, at: now });
    if (s.verifiedLog.length > 200) s.verifiedLog.shift();
    const commits = batch.map((b) => b.commit);
    await ledger(this.env).markVerified(commits, now);
    for (const b of batch) {
      this.stripMark(b.commit, "verified");
      this.pushStat("timeToVerifiedMs", now - b.landedAt);
    }
    s.onLive = s.onLive.filter((o) => !commits.includes(o.commit));
    s.batchDueAt = s.onLive.length ? now + s.batchTimerMs : null;
    this.pushStat("stage2Ms", now - t0);
    await this.save();
    // every auto-landed change that reached verified is a clean outcome for the review gate
    for (const b of batch) if (b.gate === "auto") await this.tuneThreshold({ kind: "clean" }, `${b.commit.slice(0, 10)} verified`);
    await Promise.all(batch.filter((b) => b.intentId && s.landed[b.intentId]?.commit === b.commit).map((b) => this.intent(b.intentId!).verified({ commit: b.commit, at: now })));
    await this.publish("verified.advanced", {
      from, to: candidate, commits: commits.length, intents: batch.map((b) => b.intentId).filter(Boolean), ms: now - t0,
      lagMs: batch.length ? now - batch[0].landedAt : 0, checksMs: r?.durationMs ?? null,
    });
  }

  /** Parallel prefix bisection: up to 4 probes (Dynamic Workers) per round. Returns the culprit index. */
  /**
   * Parallel prefix bisection: up to 4 probes (Dynamic Workers) per round. Prefix k is checked
   * against every repo test and the contracts of the intents whose code is on that prefix: verified
   * intents plus batch[0..k] (stage 1 keeps landing while a batch is checked, so intents that landed
   * after the batch are left out too). Returns the culprit index and the failing owners of each
   * failed probe.
   */
  private async bisect(batch: OnLive[]): Promise<{ index: number; probes: number; rounds: number; failing: Map<number, { owners: string[]; broken: string[]; visible: string[] }> }> {
    const s = this.s!;
    const git = this.git();
    const failing = new Map<number, { owners: string[]; broken: string[]; visible: string[] }>();
    const unverified = new Set(s.onLive.map((o) => o.commit));
    const res = await findFirstFailing(
      batch.length,
      async (k) => {
        const prefix = new Set(batch.slice(0, k + 1).map((b) => b.commit));
        const ids = this.contracts(Object.keys(s.landed).filter((id) => !unverified.has(s.landed[id].commit) || prefix.has(s.landed[id].commit)));
        const files = await git.readFiles(batch[k].commit);
        const r = await this.eval(files, await Promise.all(ids.map((id) => this.intentTests(id))));
        if (!r.ok) failing.set(k, { owners: r.failingOwners, broken: this.brokenOwners(r), visible: r.visibleFailingOwners });
        return r.ok;
      },
      {
        parallel: 4,
        onRound: (round, points) =>
          this.publish("bisect.probe", { round, probes: points.map((p) => batch[p].commit), range: [batch[0].commit, batch[batch.length - 1].commit] }),
      },
    );
    return { ...res, failing };
  }

  private async bisectAndEvict(batch: OnLive[], t0: number, full?: SuiteResult): Promise<void> {
    const s = this.s!;
    const git = this.git();
    const tb = Date.now();
    const { index, probes, rounds, failing } = await this.bisect(batch);
    const bisectMs = Date.now() - tb;
    s.stats.bisections++;
    this.pushStat("bisectMs", bisectMs);
    const culprit = batch[index];
    // Contracts the culprit breaks: failing owners of its prefix that are other landed intents (the
    // last prefix is the candidate itself, already checked by the full run when never probed).
    const atCulprit = failing.get(index) ?? (index === batch.length - 1 && full ? { owners: full.failingOwners, broken: this.brokenOwners(full), visible: full.visibleFailingOwners } : { owners: [], broken: [], visible: [] as string[] });
    const owners = atCulprit.owners;
    const broken = culprit.intentId ? atCulprit.broken.filter((o) => o !== culprit.intentId && !!s.landed[o]) : [];
    await this.publish("bisect.culprit", { commit: culprit.commit, intentId: culprit.intentId, index, batch: batch.length, probes, rounds, ms: bisectMs, failing: owners, brokenContracts: broken });
    // Review fix: a revocation's revert is never evicted. Rebuilding live without it would put the
    // revoked code back on live (and then on verified). Stop and leave it to an operator.
    if (culprit.kind === "revert") {
      s.paused = true;
      await this.save();
      await this.publish("trunk.error", { error: `bisection blamed revert ${culprit.commit}; reverts are never evicted, stage 2 paused for an operator`, commit: culprit.commit });
      return;
    }

    // Rebuild live without the culprit: cherry-pick the later commits onto its parent. Stage 1 keeps
    // landing while a batch is checked, so live may hold commits after the batch: they are rebuilt too.
    const chain = s.onLive.slice();
    const at = chain.findIndex((c) => c.commit === culprit.commit);
    if (at < 0) {
      await this.publish("trunk.error", { error: `bisection culprit ${culprit.commit} is no longer on live`, commit: culprit.commit });
      return;
    }
    const parentOf = (i: number) => (i === 0 ? s.verifiedTip : chain[i - 1].commit);
    let tip = parentOf(at);
    const rebuilt: { from: OnLive; to: string }[] = [];
    const dropped: OnLive[] = [culprit];
    for (let j = at + 1; j < chain.length; j++) {
      const c = chain[j];
      const m = await git.mergeTrees({ base: parentOf(j), ours: tip, theirs: c.commit });
      if (!m.clean) {
        dropped.push(c);
        continue;
      }
      const info = await git.readCommit(c.commit);
      const nc = await git.commitFiles({ files: m.files, parents: [tip], message: info.message, author: info.author ?? BOT, committer: BOT, tree: m.tree });
      rebuilt.push({ from: c, to: nc });
      tip = nc;
    }
    const oldLive = s.liveTip;
    const pushed = await git.push(s.project, "refs/heads/live", tip, oldLive);
    if (!pushed.ok) {
      await this.publish("trunk.error", { error: `live rebuild CAS failed: ${pushed.error}` });
      const cur = await git.fetchRef(s.project, "live");
      if (cur) s.liveTip = cur;
      await this.save();
      return;
    }
    s.liveTip = tip;
    this.gen++; // live was rewritten: batch results computed on the old live no longer apply
    this.verifiedPending = null;
    const L = ledger(this.env);
    const now = Date.now();
    // notes for rebuilt commits (copied, with the commit they were rebuilt from)
    const notes: { target: string; text: string }[] = [];
    for (const rb of rebuilt) {
      const old = await git.readNote(NOTES_REF, rb.from.commit).catch(() => null);
      let text = old ?? "{}";
      try {
        const doc = JSON.parse(text);
        doc.rebuiltFrom = rb.from.commit;
        doc.rebuildReason = `evicted ${culprit.commit} from live (bisection)`;
        text = JSON.stringify(doc, null, 2) + "\n";
      } catch {
        /* keep the old text */
      }
      notes.push({ target: rb.to, text });
      const sealedOld = await this.ctx.storage.get<string>(`sealed:${rb.from.commit}`);
      if (sealedOld) await this.ctx.storage.put(`sealed:${rb.to}`, sealedOld); // same evidence, same HMAC
      const row = await L.landing(rb.from.commit);
      if (row) {
        await L.recordLanding({ ...row, commit: rb.to, rebuiltFrom: rb.from.commit, liveAt: row.liveAt, status: "live", kind: row.kind });
        await L.setStatus(rb.from.commit, "evicted", { reason: `rebuilt as ${rb.to}`, replacedBy: rb.to });
        await L.moveRenames(rb.from.commit, rb.to);
      }
      if (rb.from.intentId && s.landed[rb.from.intentId]?.commit === rb.from.commit) {
        s.landed[rb.from.intentId].commit = rb.to;
        await this.intent(rb.from.intentId).rebased({ from: rb.from.commit, to: rb.to });
      }
      this.stripMark(rb.from.commit, "evicted", `rebuilt as ${rb.to.slice(0, 8)}`);
      this.stripAdd({ commit: rb.to, kind: "rebuild", intentId: rb.from.intentId, title: s.landed[rb.from.intentId ?? ""]?.title ?? "rebuild", agent: null, model: null, at: now, status: "live", note: `rebuilt from ${rb.from.commit.slice(0, 8)}` });
    }
    if (notes.length) await this.writeNotes(notes);
    s.onLive = [...chain.slice(0, at), ...rebuilt.map((rb) => ({ ...rb.from, commit: rb.to }))];
    s.batchDueAt = s.onLive.length ? Date.now() : null; // rerun stage 2 on the rebuilt live right away
    s.stats.evicted += dropped.length;
    const collidedWith = [...new Set(batch.slice(0, index + 1).map((b) => b.intentId).filter((x): x is string => !!x && x !== culprit.intentId))];
    for (const d of dropped) {
      await L.setStatus(d.commit, "evicted", { reason: d === culprit ? "bisection culprit" : "conflicts with the rebuilt live" });
      this.stripMark(d.commit, "evicted", d === culprit ? "bisection culprit" : "conflict on rebuild");
    }
    await this.save();
    await this.publish("live.evicted", { culprit: culprit.commit, intentId: culprit.intentId, dropped: dropped.map((d) => d.commit), rebuilt: rebuilt.map((r) => ({ from: r.from.commit, to: r.to })), oldLive, newLive: tip, ms: Date.now() - t0, brokenContracts: broken });
    // The review gate let this change land unreviewed and the full checks caught it: tighten.
    if (culprit.gate === "auto") await this.tuneThreshold({ kind: "miss", cause: broken.length ? "contract" : "evicted" }, `${culprit.commit.slice(0, 10)} (${s.landed[culprit.intentId ?? ""]?.winner.intentKey ?? culprit.intentId}) ${broken.length ? "broke a contract" : "was evicted by full checks"}`);
    // Culprits go back through re-derive (codemods, once) or to the agents; a culprit that breaks an
    // earlier intent's contract goes to needs-replan (re-deriving it would break the contract again).
    for (const d of dropped) {
      if (!d.intentId) continue;
      const li = s.landed[d.intentId];
      if (!li) continue;
      if (d === culprit && broken.length) {
        await this.contractBroken(li, d, broken, atCulprit.visible);
        continue;
      }
      delete s.landed[d.intentId];
      const w = li.winner;
      const evictions = (w.bisectEvictions ?? 0) + 1;
      const why = d === culprit ? `bisection: ${d.commit.slice(0, 10)} broke the batch full checks` : `conflicts with live rebuilt after evicting ${culprit.commit.slice(0, 10)}`;
      if (replayable(w) && evictions <= 1) { // REVIEW #12: only attested codemods are replayed
        // a human approval covered the original landing, not this re-derive: the judge decides again
        s.queue.unshift({ ...w, review: undefined, bisectEvictions: evictions, forceRederive: { reason: why, from: d.commit, extraIntents: collidedWith }, queuedAt: Date.now() });
        await this.intent(d.intentId).requeued({ reason: why, commit: d.commit, cause: "bisect" });
      } else {
        await this.release({ attemptId: w.attemptId });
        await this.intent(d.intentId).reopen({ reason: why, cause: "bisect" });
      }
    }
    await this.save();
  }

  /**
   * Stage 2 found that a landed change breaks the contract (visible or hidden tests) of earlier
   * intents that it does not supersede: it was evicted from live; its intent goes to needs-replan
   * and a contract review card lets an operator approve the supersession.
   */
  private async contractBroken(li: LandedIntent, d: OnLive, broken: string[], visibleBroken: string[]): Promise<void> {
    const s = this.s!;
    const w = li.winner;
    const info = broken.map((id) => ({ id, key: s.landed[id]?.winner.intentKey ?? null, title: s.landed[id]?.title ?? id }));
    const names = info.map((b) => (b.key ? `${b.key} (${b.title})` : `${b.id} (${b.title})`)).join(", ");
    const reason = `breaks contract of ${names}`;
    const forAgent = contractBreakForAgent(info, visibleBroken); // REVIEW S5: agents see visible breaks by name only
    delete s.landed[d.intentId!];
    s.review.stats.contractBreaks++;
    const card = this.cardBase({ ...w, review: undefined, forceRederive: undefined, bisectEvictions: 0 }, null, "merge", "contract");
    card.why = `${reason}: it landed on live, then the stage-2 full checks failed the tests of ${info.length === 1 ? "that intent" : "those intents"}. Approve to let this intent supersede ${info.length === 1 ? "it" : "them"} (the change goes back through the landing pipeline); reject to re-open the intent.`;
    card.signals = [`breaks contract of ${names}`, `evicted ${d.commit.slice(0, 10)} from live`, ...(li.gate ? [`landed by the review gate: ${li.gate.decision}${li.gate.p !== null ? ` p=${li.gate.p.toFixed(3)}` : ""}`] : [])];
    card.brokenContracts = info;
    card.evictedCommit = d.commit;
    try {
      // what the evicted commit changed, for the reviewer deciding on the supersession
      const git = this.git();
      const parent = (await git.readCommit(d.commit)).parents[0];
      const before = withoutHoldout(await git.readFiles(parent));
      const after = withoutHoldout(await git.readFiles(d.commit));
      const cs = changeSummary(before, after, changedPaths(before, after), s.review.config.sensitive, s.review.config.patchMaxChars);
      card.change = { mode: "merge", files: cs.files, linesAdded: cs.linesAdded, linesRemoved: cs.linesRemoved, patch: cs.patch, patchTruncated: cs.patchTruncated };
      card.changeSha256 = await sha256Hex(changeIdentity(before, after, changedPaths(before, after)));
    } catch (e) {
      log("trunk", `contract card diff for ${d.commit} failed: ${errMsg(e)}`);
    }
    await this.putCard(card);
    await this.save();
    await this.release({ attemptId: w.attemptId });
    await this.intent(w.intentId).reopen({
      reason: forAgent.reason,
      cause: "contract",
      replan: true,
      attemptStatus: "evicted",
      detail: { brokenContracts: forAgent.brokenContracts, reviewId: card.id, evicted: d.commit },
      review: { id: card.id, kind: "contract", p: null, threshold: null, reason, at: Date.now() },
    });
    await this.publish("contract.broken", { intentId: w.intentId, intentKey: w.intentKey, title: w.title, commit: d.commit, agent: w.agent, broken: info, reviewId: card.id });
    await this.publish("review.requested", {
      reviewId: card.id, kind: "contract", intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent, model: w.model,
      p: null, threshold: null, why: card.why, signals: card.signals, brokenContracts: info,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // revocation: a CRL for code

  /** Queue a revocation; the pump loop runs it before anything else. Returns the blast radius preview. */
  async revoke(job: RevocationJob): Promise<{ queued: boolean; blast: { commits: number; intents: string[] } }> {
    const s = this.s;
    if (!s) return { queued: false, blast: { commits: 0, intents: [] } };
    const blast = await ledger(this.env).blast(s.project, job.principals);
    const queuedHits = s.queue.filter((w) => job.principals.some((p) => [w.agent, w.model, w.key].includes(p)));
    s.revocations.push(job);
    s.paused = true;
    await this.save();
    await this.kick();
    return { queued: true, blast: { commits: blast.length, intents: [...new Set([...blast.map((b) => b.intent), ...queuedHits.map((q) => q.intentId)])] } };
  }

  private async revertCommit(c: Landing, tip: string, crlId: string, why: string): Promise<{ clean: boolean; commit?: string; conflicts: string[] }> {
    const git = this.git();
    const info = await git.readCommit(c.commit);
    const parent = info.parents[0];
    const m = await git.mergeTrees({ base: c.commit, ours: tip, theirs: parent });
    if (!m.clean) return { clean: false, conflicts: m.conflicts };
    const message = [
      `Revert "${c.intentTitle}" (${c.intent})`,
      "",
      why,
      "",
      trailerBlock([
        ["Revokes", c.commit],
        ["Revocation", crlId],
        ["Intent-Id", c.intent],
        ["Landed-By", `trunk/${this.s!.project}`],
      ]),
      "",
    ].join("\n");
    const commit = await git.commitFiles({ files: m.files, parents: [tip], message, author: BOT, tree: m.tree });
    return { clean: true, commit, conflicts: [] };
  }

  private async runRevocation(job: RevocationJob): Promise<void> {
    const s = this.s!;
    const git = this.git();
    const L = ledger(this.env);
    const t0 = Date.now();
    s.paused = true;
    this.gen++; // batch checks in flight or pending were computed on a live that still has the revoked code
    this.verifiedPending = null;
    await this.save();
    await this.publish("revoke.started", { crlId: job.crlId, principals: job.principals, reason: job.reason });

    // Queued winners by the revoked principals never land.
    const isRevoked = (w: { agent: string; model: string; key: string }) => job.principals.some((p) => [w.agent, w.model, w.key].includes(p));
    const droppedQueue = s.queue.filter(isRevoked);
    s.queue = s.queue.filter((w) => !isRevoked(w));
    // Pending reviews of winners by the revoked principals are dropped: nobody can approve them now.
    // (A gate card's intent is re-opened below with the principals excluded; a contract card's intent
    // stays in needs-replan.)
    const droppedReviews: ReviewCard[] = [];
    for (const card of await this.getCards(s.review.pending)) {
      if (!isRevoked(card.winner)) continue;
      card.status = "dropped";
      card.decidedAt = Date.now();
      card.reason = `principal revoked (${job.crlId})`;
      card.outcome = { status: "dropped: principal revoked", at: Date.now() };
      s.review.stats.dropped++;
      await this.putCard(card);
      droppedReviews.push(card);
    }
    if (droppedReviews.length) await this.save();

    // Blast radius: commits, files and lines on verified, intents.
    const blast = await L.blast(s.project, job.principals);
    const blastSet = new Set(blast.map((b) => b.commit));
    const files = [...new Set(blast.flatMap((b) => b.files))].sort();
    const fileLines: { path: string; lines: number; ref: string }[] = [];
    let totalLines = 0;
    for (const ref of ["verified", "live"] as const) {
      const tip = ref === "verified" ? s.verifiedTip : s.liveTip;
      if (ref === "live" && fileLines.length) break;
      for (const f of files) {
        try {
          const bl = await git.blame(tip, f);
          const n = bl.filter((l) => blastSet.has(l.commit)).length;
          if (n) {
            fileLines.push({ path: f, lines: n, ref });
            totalLines += n;
          }
        } catch {
          /* file not present at this tip */
        }
      }
    }
    const intents = [...new Set([...blast.map((b) => b.intent), ...droppedQueue.map((w) => w.intentId), ...droppedReviews.filter((c) => c.kind === "gate").map((c) => c.intent.id)])];
    // Taint: later landed commits that touched a file a revoked commit touched were authored and
    // judged on a tree containing revoked code. They are reverted with it and must re-earn their
    // evidence on the cleaned tree (codemods are re-derived, llm/manual recipes re-raced).
    const landings = await L.landings(s.project, { limit: 10_000, statuses: ["live", "verified"] });
    const tainted = landings
      .filter((l) => !blastSet.has(l.commit) && blast.some((b) => b.seq < l.seq && b.files.some((f) => l.files.includes(f))))
      .sort((a, b) => a.seq - b.seq);
    const blastMs = Date.now() - t0;
    const report: Record<string, unknown> = {
      id: job.crlId,
      principals: job.principals,
      reason: job.reason,
      requestedAt: job.requestedAt,
      startedAt: t0,
      status: "quarantining",
      blastRadius: {
        commits: blast.map((b) => ({ commit: b.commit, intent: b.intent, title: b.intentTitle, agent: b.agent, model: b.model, status: b.status, rederivedFrom: b.rederivedFrom })),
        files: fileLines,
        lines: totalLines,
        intents,
        tainted: tainted.map((t) => ({ commit: t.commit, intent: t.intent, title: t.intentTitle, agent: t.agent, recipeKind: t.recipeKind, files: t.files.filter((f) => files.includes(f)) })),
        queuedDropped: droppedQueue.map((w) => ({ intent: w.intentId, attempt: w.attemptId })),
        reviewsDropped: droppedReviews.map((c) => ({ review: c.id, kind: c.kind, intent: c.intent.id, attempt: c.attempt.id })),
      },
      timings: { blastMs },
    };
    await L.saveRevocation(job.crlId, s.project, report);
    await this.publish("revoke.blast_radius", { crlId: job.crlId, ...(report.blastRadius as object), ms: blastMs });

    // Quarantine: revert newest-first on live. Tainted commits (and any later commit a revert
    // conflicts with) are reverted as collateral and re-derived afterwards.
    const tr = Date.now();
    const reverts: { revert: string; reverts: string; intent: string; collateral: boolean }[] = [];
    const collateral: Landing[] = [];
    const failed: { commit: string; conflicts: string[] }[] = [];
    let tip = s.liveTip;
    const done = new Set<string>();
    const revertOne = async (c: Landing, isCollateral: boolean): Promise<boolean> => {
      const why = isCollateral
        ? `Collateral of revocation ${job.crlId}: this change built on revoked code. It will be re-derived on the cleaned trunk.`
        : `Quarantined by revocation ${job.crlId} (${job.principals.join(", ")}): ${job.reason}`;
      let r = await this.revertCommit(c, tip, job.crlId, why);
      if (!r.clean && !isCollateral) {
        const conflicts = new Set(r.conflicts);
        const deps = landings
          .filter((l) => l.seq > c.seq && !blastSet.has(l.commit) && !done.has(l.commit) && l.files.some((f) => conflicts.has(f)))
          .sort((a, b) => b.seq - a.seq);
        for (const d of deps) {
          if (await revertOne(d, true)) collateral.push(d);
        }
        r = await this.revertCommit(c, tip, job.crlId, why);
      }
      if (!r.clean || !r.commit) {
        failed.push({ commit: c.commit, conflicts: r.conflicts });
        return false;
      }
      tip = r.commit;
      done.add(c.commit);
      reverts.push({ revert: r.commit, reverts: c.commit, intent: c.intent, collateral: isCollateral });
      return true;
    };
    const taintedSet = new Set(tainted.map((t) => t.commit));
    for (const c of [...blast, ...tainted].sort((a, b) => b.seq - a.seq)) {
      if (done.has(c.commit)) continue;
      const isCollateral = taintedSet.has(c.commit);
      if ((await revertOne(c, isCollateral)) && isCollateral) collateral.push(c);
    }

    // Full checks on the cleaned tip: every repo test plus the contracts of every landed intent that
    // is still on it (not reverted, not superseded): verified fast-forwards to this tree without a
    // stage-2 batch. Anything still red becomes collateral too.
    const revertedIntents = new Set([...reverts.map((r) => r.intent)]);
    let checks: SuiteResult | null = null;
    for (let round = 0; round < 3; round++) {
      const keep = this.contracts(Object.keys(s.landed).filter((id) => !revertedIntents.has(id)));
      const filesAtTip = await git.readFiles(tip);
      checks = await this.eval(filesAtTip, await Promise.all(keep.map((id) => this.intentTests(id))));
      if (checks.ok) break;
      const failingIntents = this.brokenOwners(checks).filter((o) => s.landed[o]);
      if (failingIntents.length === 0) break;
      for (const id of failingIntents) {
        const row = landings.find((l) => l.commit === s.landed[id].commit);
        if (row && !done.has(row.commit) && (await revertOne(row, true))) {
          collateral.push(row);
          revertedIntents.add(id);
        }
      }
    }
    const revertMs = Date.now() - tr;
    if (tip !== s.liveTip) {
      const pushed = await git.push(s.project, "refs/heads/live", tip, s.liveTip);
      if (!pushed.ok) {
        await this.publish("trunk.error", { error: `revocation push failed: ${pushed.error}` });
        const cur = await git.fetchRef(s.project, "live");
        if (cur) s.liveTip = cur;
        await this.save();
        return; // retried by the pump loop (job stays queued)
      }
    }
    const oldLive = s.liveTip;
    s.liveTip = tip;
    const now = Date.now();
    s.stats.reverts += reverts.length;
    for (const r of reverts) {
      const row = blast.find((b) => b.commit === r.reverts) ?? collateral.find((b) => b.commit === r.reverts);
      if (r.collateral) await L.setStatus(r.reverts, "evicted", { reason: `collateral of ${job.crlId}`, revertedBy: r.revert, crlId: job.crlId });
      else await L.setStatus(r.reverts, "revoked", { reason: job.reason, revertedBy: r.revert, crlId: job.crlId });
      this.stripMark(r.reverts, r.collateral ? "evicted" : "revoked", r.collateral ? `collateral of ${job.crlId}` : `revoked by ${job.crlId}`);
      this.stripAdd({ commit: r.revert, kind: "revert", intentId: row?.intent ?? null, title: `revert ${row?.intentTitle ?? r.reverts.slice(0, 8)}`, agent: null, model: null, at: now, status: "live", note: `Revokes ${r.reverts.slice(0, 8)}` });
      s.onLive.push({ commit: r.revert, intentId: null, kind: "revert", landedAt: now });
    }
    for (const id of revertedIntents) delete s.landed[id];
    await this.save();
    await this.publish("revoke.reverted", { crlId: job.crlId, reverts, failed, oldLive, newLive: tip, ms: revertMs });

    // Fast-forward verified to the cleaned tip (checks were run on exactly this tree) - only if every
    // revoked commit really was reverted; otherwise stay dirty and leave it to an operator.
    let cleanAt: number | null = null;
    const blastLeft = failed.filter((f) => blastSet.has(f.commit));
    // Review fix: a tainted commit whose revert failed stays on live without re-earned evidence,
    // which the taint rule forbids; treat it like a revoked commit that could not be removed.
    const taintLeft = failed.filter((f) => taintedSet.has(f.commit));
    if (blastLeft.length) await this.publish("trunk.error", { error: `revocation ${job.crlId}: ${blastLeft.length} revoked commit(s) could not be reverted cleanly`, commits: blastLeft });
    if (taintLeft.length) await this.publish("trunk.error", { error: `revocation ${job.crlId}: ${taintLeft.length} tainted commit(s) could not be reverted cleanly`, commits: taintLeft });
    if (checks?.ok && blastLeft.length === 0 && taintLeft.length === 0) {
      const batch = s.onLive.slice();
      if (await this.advanceVerified(tip, batch, tr, checks)) cleanAt = Date.now();
    }
    const msToClean = cleanAt ? cleanAt - job.requestedAt : null;
    report.status = cleanAt ? "clean" : "dirty";
    report.reverts = reverts;
    report.collateral = collateral.map((c) => ({ commit: c.commit, intent: c.intent, title: c.intentTitle, agent: c.agent }));
    report.failedReverts = failed;
    report.cleanVerified = cleanAt ? tip : null;
    report.timings = { blastMs, revertMs, msToCleanVerified: msToClean, totalMs: Date.now() - t0 };
    report.outcomes = [];
    await L.saveRevocation(job.crlId, s.project, report);
    s.revocations.shift();
    // Every revoked commit the review gate had let land unreviewed is a miss: tighten the threshold.
    for (const b of blast) {
      const g = (b.evidence as { gate?: { decision?: string } } | null)?.gate;
      if (g?.decision === "auto") await this.tuneThreshold({ kind: "miss", cause: "revoked" }, `${b.commit.slice(0, 10)} (${b.intentTitle}) revoked by ${job.crlId}`);
    }
    // A revocation that could not remove every revoked commit keeps stage 2 paused: verified must
    // not absorb revoked code. An operator resumes it (POST /trunk/:project/config {resume: true}).
    // Review fix: any dirty outcome (also red checks after the reverts) keeps it paused; otherwise
    // the next batch fails, bisection blames a revert, and the revoked code returns.
    s.paused = s.revocations.length > 0 || !cleanAt;
    if (!cleanAt && blastLeft.length === 0 && taintLeft.length === 0) {
      const why = checks?.ok ? "the verified fast-forward failed" : `checks on the cleaned tip are red (${checks?.failingOwners?.join(", ") ?? "unknown"})`;
      await this.publish("trunk.error", { error: `revocation ${job.crlId}: ${why}; stage 2 paused for an operator` });
    }
    await this.save();
    await this.publish("revoke.clean", { crlId: job.crlId, ok: !!cleanAt, verified: s.verifiedTip, msToCleanVerified: msToClean, reverts: reverts.length, collateral: collateral.length, failing: checks?.ok ? [] : checks?.failingOwners ?? [] });

    // Re-open revoked intents to trusted agents; re-derive collateral (codemods) or re-open it.
    for (const id of intents) await this.intent(id).reopen({ reason: `revoked: ${job.reason} (${job.crlId})`, cause: "revoke", exclude: job.principals });
    for (const w of droppedQueue) await this.release({ attemptId: w.attemptId });
    for (const c of collateral) {
      const w = landings.find((l) => l.commit === c.commit);
      const li = await this.collateralWinner(c);
      if (li && replayable(li)) { // REVIEW #12: only attested codemods are replayed
        s.queue.unshift({ ...li, review: undefined, forceRederive: { reason: `collateral of ${job.crlId}`, from: c.commit }, queuedAt: Date.now() });
        await this.intent(c.intent).requeued({ reason: `collateral of revocation ${job.crlId}: re-deriving on the cleaned trunk`, commit: c.commit, cause: "revoke" });
      } else if (w) {
        await this.intent(c.intent).reopen({ reason: `collateral of revocation ${job.crlId}`, cause: "revoke", exclude: job.principals });
      }
    }
    await this.save();
  }

  /** Winner record for a landed commit (kept from landing time, also after it left `landed`). */
  private async collateralWinner(c: Landing): Promise<Winner | null> {
    const s = this.s!;
    const fromLanded = Object.values(s.landed).find((l) => l.commit === c.commit)?.winner;
    if (fromLanded) return fromLanded;
    const stored = await this.ctx.storage.get<Winner>(`winner:${c.intent}:${c.attempt}`);
    return stored ?? null;
  }

  /** Winner records for audit/collateral (one storage write) and re-landing outcomes of revocations (one ledger read) for a group. */
  private async trackRevocationOutcomes(landed: { w: Winner; commit: string }[]): Promise<void> {
    const entries: Record<string, Winner> = {};
    for (const { w } of landed) entries[`winner:${w.intentId}:${w.attemptId}`] = { ...w, forceRederive: undefined, changes: undefined };
    await this.ctx.storage.put(entries);
    const L = ledger(this.env);
    const reports = await L.revocations(this.s!.project);
    if (!reports.length) return;
    for (const rep of reports) {
      const r = rep as { id: string; requestedAt: number; blastRadius?: { intents?: string[] }; collateral?: { intent: string }[]; outcomes?: unknown[] };
      if (!Array.isArray(r.outcomes)) continue;
      const affected = new Set([...(r.blastRadius?.intents ?? []), ...(r.collateral ?? []).map((c) => c.intent)]);
      let changed = false;
      for (const { w, commit } of landed) {
        if (!affected.has(w.intentId) || (r.outcomes as { intent: string }[]).some((o) => o.intent === w.intentId)) continue;
        (r.outcomes as unknown[]).push({ intent: w.intentId, commit, agent: w.agent, model: w.model, mode: w.forceRederive ? "rederived" : "re-raced", msAfterRevoke: Date.now() - r.requestedAt });
        changed = true;
        await this.publish("revoke.outcome", { crlId: r.id, intentId: w.intentId, commit, agent: w.agent, model: w.model, msAfterRevoke: Date.now() - r.requestedAt });
      }
      if (changed) await L.saveRevocation(r.id, this.s!.project, rep);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // the review queue (operator API: GET /reviews, POST /reviews/:id/approve | reject)

  /** Review cards (operator view): pending first, then the most recently decided. */
  async reviewQueue(o: { status?: string; limit?: number } = {}): Promise<Record<string, unknown> | null> {
    const s = this.s;
    if (!s) return null;
    const R = s.review;
    const ids = o.status === "pending" ? R.pending : [...R.pending, ...R.recent.slice().reverse()];
    const cards = await this.getCards(ids.slice(0, Math.max(1, Math.min(200, o.limit ?? 100))));
    return { project: s.project, ...this.reviewSummary(), reviews: cards.map(cardView) };
  }

  private reviewSummary(): Record<string, unknown> {
    const R = this.s!.review;
    return {
      config: this.reviewConfigView(),
      threshold: R.config.threshold,
      pending: R.pending.length,
      streak: R.streak,
      stats: { ...R.stats, humanReviews: R.stats.approved + R.stats.rejected },
      thresholdLog: R.thresholdLog.slice(-20),
    };
  }

  /**
   * A human approves a pending review. The winner goes back to the end of the landing queue and
   * through the normal pipeline (merge or re-derive on the then-current live tip, fast checks, CAS
   * push); only the judge is skipped. A contract approval adds the broken contracts to the intent's
   * `supersedes`, so stage 2 stops enforcing them once this change lands.
   */
  async approveReview(o: { id: string; reviewer: string; reason: string; acknowledgeTruncated?: boolean }): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown project" });
    const card = await this.getCard(o.id);
    if (!card) return reply(404, { error: `unknown review ${o.id}` });
    if (card.status !== "pending") return reply(409, { error: `review ${o.id} is already ${card.status}`, review: cardView(card) });
    if (isSelfReview(o.reviewer, card.winner)) return reply(403, { error: "a change cannot be approved by its own agent, model or key" });
    const truncated = truncatedApprovalRefusal(card, o.acknowledgeTruncated === true);
    if (truncated) return reply(409, { error: truncated, truncated: true });
    const w = card.winner;
    const drop = async (why: string): Promise<Reply> => {
      card.status = "dropped";
      card.decidedAt = Date.now();
      card.reason = why;
      card.outcome = { status: `dropped: ${why}`, at: Date.now() };
      s.review.stats.dropped++;
      await this.putCard(card);
      await this.save();
      return reply(409, { error: `review ${o.id} can no longer be approved: ${why}`, review: cardView(card) });
    };
    const revoked = await ledger(this.env).revokedAmong([w.agent, w.model, w.key]);
    if (revoked) return drop(`principal ${revoked.principal} is revoked (${revoked.crlId ?? "crl"})`);
    const supersedes = card.kind === "contract" ? (card.brokenContracts ?? []).map((b) => b.id) : [];
    const ok = await this.intent(w.intentId).reviewApproved({ reviewId: card.id, kind: card.kind, attemptId: w.attemptId, reviewer: o.reviewer, supersedes });
    if (!ok) return drop("the intent is no longer waiting for this review");
    const now = Date.now();
    card.status = "approved";
    card.decidedAt = now;
    card.reviewer = o.reviewer;
    card.reason = o.reason;
    card.outcome = { status: "queued for landing", at: now };
    s.review.stats.approved++;
    s.queue.push({
      ...w,
      supersedes: supersedes.length ? [...new Set([...(w.supersedes ?? []), ...supersedes])] : w.supersedes,
      review: { id: card.id, kind: card.kind, reviewer: o.reviewer, reason: o.reason, at: now },
      queuedAt: now,
      failures: 0,
    });
    // in flight again until verified (approved work is not subject to the admission cap)
    if (!s.inFlight.includes(w.attemptId)) s.inFlight.push(w.attemptId);
    await this.putCard(card);
    await this.save();
    await this.publish("review.approved", {
      reviewId: card.id, kind: card.kind, intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent,
      reviewer: o.reviewer, reason: o.reason, p: card.gate?.p ?? null, threshold: card.gate?.threshold ?? null, ...(supersedes.length ? { supersedes } : {}),
    });
    await this.kick();
    return reply(200, { review: cardView(card), queued: true });
  }

  /**
   * A human rejects a pending review: the intent re-opens to agents with the reviewer's feedback
   * (scrubbed of anything naming a hidden test). `exclude` bars the attempt's agent from the re-race.
   */
  async rejectReview(o: { id: string; reviewer: string; reason: string; exclude?: boolean }): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown project" });
    const card = await this.getCard(o.id);
    if (!card) return reply(404, { error: `unknown review ${o.id}` });
    if (card.status !== "pending") return reply(409, { error: `review ${o.id} is already ${card.status}`, review: cardView(card) });
    const w = card.winner;
    let reason = o.reason; // scrubbed per intent: hidden test paths of different intents may coincide
    for (const id of scrubSourcesOf(card)) reason = scrubHiddenText(reason, await this.hiddenTests(id));
    const feedback = `rejected in review by ${o.reviewer}${reason ? `: ${reason}` : ""}`;
    const reopened = await this.intent(w.intentId).reviewRejected({
      reviewId: card.id,
      reason: feedback,
      exclude: o.exclude ? [w.agent] : [],
      detail: { reviewId: card.id, kind: card.kind, ...(card.kind === "contract" ? { brokenContracts: card.brokenContracts } : {}) },
    });
    const now = Date.now();
    card.status = reopened ? "rejected" : "dropped";
    card.decidedAt = now;
    card.reviewer = o.reviewer;
    card.reason = reason;
    card.outcome = { status: reopened ? `intent re-opened${o.exclude ? ` without ${w.agent}` : ""}` : "dropped: the intent is no longer waiting for this review", at: now };
    if (reopened) s.review.stats.rejected++;
    else s.review.stats.dropped++;
    await this.putCard(card);
    await this.save();
    if (!reopened) return reply(409, { error: `review ${o.id}: the intent is no longer waiting for this review`, review: cardView(card) });
    await ledger(this.env).adjustTrust([w.agent, w.model, w.key], -0.05, "rejection");
    await this.publish("review.rejected", {
      reviewId: card.id, kind: card.kind, intentId: w.intentId, intentKey: w.intentKey, title: w.title, attemptId: w.attemptId, agent: w.agent,
      reviewer: o.reviewer, reason, excluded: o.exclude ? [w.agent] : [], p: card.gate?.p ?? null,
    });
    return reply(200, { review: cardView(card), reopened: true });
  }

  /**
   * Re-run the judgement recorded in a landed commit's evidence note: verify the recorded state and
   * question set against their SHA-256, ask the same judge kind/model again, and compare. (The mock
   * is deterministic; Clef's weights are open, so a pinned version reproduces too.)
   */
  /** The per-project HMAC key that binds a note to its sealed evidence (never leaves this DO). */
  private async sealKey(): Promise<string> {
    let k = await this.ctx.storage.get<string>("sealKey");
    if (!k) {
      k = newSealKey();
      await this.ctx.storage.put("sealKey", k);
    }
    return k;
  }

  /** A landing's sealed evidence, checked against the HMAC in its public note. */
  private async readSealed(commit: string): Promise<{ note: Record<string, unknown> | null; sealed: SealedEvidence | null; intact: boolean }> {
    let note: Record<string, unknown> | null = null;
    try {
      const text = await this.git().readNote(NOTES_REF, commit);
      note = text ? JSON.parse(text) : null;
    } catch {
      note = null;
    }
    const raw = await this.ctx.storage.get<string>(`sealed:${commit}`);
    const mac = (note?.evidence as { sealed?: { hmacSha256?: string } } | undefined)?.sealed?.hmacSha256;
    const intact = !!raw && !!mac && (await hmacHex(await this.sealKey(), raw)) === mac;
    return { note, sealed: raw ? (JSON.parse(raw) as SealedEvidence) : null, intact };
  }

  /** Operator view of a landing's evidence: the public note plus the sealed part. */
  async evidence(o: { commit: string }): Promise<Reply> {
    if (!this.s) return reply(404, { error: "unknown project" });
    if (!/^[0-9a-f]{40}$/.test(o.commit)) return reply(400, { error: "commit must be a full 40-hex object id" });
    const r = await this.readSealed(o.commit);
    if (!r.note) return reply(404, { error: `no evidence note for ${o.commit}` });
    return reply(200, { commit: o.commit, note: r.note, sealed: r.sealed, intact: r.intact });
  }

  async rejudge(o: { commit: string }): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown project" });
    if (!/^[0-9a-f]{40}$/.test(o.commit)) return reply(400, { error: "commit must be a full 40-hex object id" });
    const sealedRec = await this.readSealed(o.commit);
    if (!sealedRec.note) return reply(404, { error: `no evidence note for ${o.commit}` });
    if (sealedRec.sealed && !sealedRec.intact) return reply(409, { error: `sealed evidence of ${o.commit} does not match its note's HMAC` });
    const gate = (sealedRec.sealed?.gate ?? undefined) as (GateRecord & { questionSet?: typeof GATE_QUESTIONS }) | undefined;
    if (!gate?.state || !gate.questionSet) return reply(404, { error: `${o.commit} carries no re-runnable judgement (gate ${gate?.decision ?? "absent"})` });
    const integrity = {
      state: (await sha256Hex(JSON.stringify(gate.state))) === gate.stateSha256,
      questions: (await sha256Hex(JSON.stringify(gate.questionSet))) === gate.questions.sha256,
    };
    const specOf = (j: { kind: string; model: string }) => (j.kind === "mock" ? "mock" : j.kind === "jev" ? "jev" : j.model.endsWith("clef-flash") ? "clef-flash" : "clef");
    const rerun = await Promise.all(
      gate.judges.map(async (j) => {
        try {
          const judge = makeJudge(this.env, specOf(j));
          const r = await judge.ask({ state: gate!.state, questions: gate!.questionSet! });
          return { kind: r.judge.kind, model: r.judge.model, version: r.judge.version, p: noulOf(r.answers, DECISION_QUESTION), recordedP: j.p, recordedVersion: j.version };
        } catch (e) {
          return { kind: j.kind, model: j.model, version: "", p: null, recordedP: j.p, recordedVersion: j.version, error: errMsg(e) };
        }
      }),
    );
    const reproduced = integrity.state && integrity.questions && rerun.length > 0 && rerun.every((r) => r.p !== null && r.p === r.recordedP && r.version === r.recordedVersion);
    return reply(200, { commit: o.commit, decision: gate.decision, threshold: gate.threshold, questions: gate.questions, stateSha256: gate.stateSha256, integrity, rerun, reproduced });
  }

  // ---------------------------------------------------------------------------------------------
  // why(path, line)

  /** `operator`: include hidden-test counts (review fix: agent-facing callers, e.g. MCP, get no holdout counts). */
  async why(o: { path: string; line: number; ref?: string; operator?: boolean }): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown project" });
    const ref = o.ref === "live" ? "live" : "verified";
    const tip = ref === "live" ? s.liveTip : s.verifiedTip;
    const git = this.git();
    let lines;
    try {
      lines = await git.blame(tip, o.path);
    } catch (e) {
      return reply(404, { error: `cannot blame ${o.path} at ${ref}: ${errMsg(e)}` });
    }
    const l = lines.find((x) => x.line === o.line);
    if (!l) return reply(404, { error: `${o.path} has ${lines.length} lines at ${ref}` });
    const info = await git.readCommit(l.commit);
    const trailers = parseTrailers(info.message);
    const row = await ledger(this.env).landing(l.commit);
    let note: Record<string, unknown> | null = null;
    try {
      const text = await git.readNote(NOTES_REF, l.commit);
      note = text ? JSON.parse(text) : null;
    } catch {
      note = null;
    }
    const pubEv = (note?.evidence as { attempt?: Evidence; landing?: Record<string, unknown> } | undefined) ?? undefined;
    // hidden results come from the sealed store, and only for operators
    const sealedEv = o.operator && pubEv ? (await this.readSealed(l.commit)).sealed : null;
    const ev = pubEv ? { ...pubEv, attempt: pubEv.attempt ? ({ ...pubEv.attempt, ...(sealedEv?.attempt ?? {}) } as Evidence) : undefined } : undefined;
    const kind = l.commit === s.seedCommit ? "seed" : trailers["Revokes"] ? "revert" : row?.kind ?? (trailers["Intent-Id"] ? "landing" : "unknown");
    const g = ((sealedEv?.gate ?? pubEv?.landing?.gate) as GateRecord | undefined) ?? undefined;
    const gate = g
      ? { decision: g.decision, threshold: g.threshold, judges: (g.judges ?? []).map((j) => ({ kind: j.kind, model: j.model, version: j.version, ...(o.operator ? { p: j.p } : {}) })), questions: g.questions, ...(o.operator ? { p: g.p, stateSha256: g.stateSha256 } : {}), reviewer: g.review?.reviewer ?? (g as { reviewer?: string | null }).reviewer ?? null }
      : null;
    return reply(200, {
      path: o.path,
      line: o.line,
      ref,
      tip,
      content: l.content,
      commit: l.commit,
      kind,
      subject: info.message.split("\n")[0],
      intent: trailers["Intent-Id"] ? { id: trailers["Intent-Id"], title: row?.intentTitle ?? info.message.split("\n")[0].replace(/ \(int_[0-9a-f]+\)$/, "") } : null,
      attempt: trailers["Attempt-Id"] ?? null,
      agent: trailers["Agent-Id"] ?? null,
      model: trailers["Model"] ?? null,
      key: trailers["Key-Id"] ?? null,
      recipe: trailers["Recipe"] ? { hash: trailers["Recipe"], kind: row?.recipeKind ?? (note?.recipe as { kind?: string } | null)?.kind ?? null } : null,
      evidence: ev?.attempt
        ? { hash: trailers["Evidence"] ?? null, visible: ev.attempt.visible, ...(o.operator ? { hidden: ev.attempt.hidden, goodhartGap: ev.attempt.goodhartGap } : {}), landing: ev.landing?.mode ?? null, inputsHash: ev.attempt.inputsHash }
        : trailers["Evidence"] ? { hash: trailers["Evidence"] } : null,
      rederivedFrom: trailers["Rederived-From"] ?? null,
      revokes: trailers["Revokes"] ?? null,
      revocation: trailers["Revocation"] ?? null,
      gate,
      supersedes: trailers["Supersedes"] ? trailers["Supersedes"].split(",") : [],
      status: row?.status ?? (kind === "seed" ? "verified" : null),
      landedAt: row?.liveAt ?? null,
      verifiedAt: row?.verifiedAt ?? null,
      trailers,
    });
  }

  /** Re-run checks on a trunk ref: every repo test, plus the contracts of every landed intent (superseded ones excluded and listed). */
  async check(o: { ref?: string; intents?: boolean } = {}): Promise<Reply> {
    const s = this.s;
    if (!s) return reply(404, { error: "unknown project" });
    const tip = o.ref === "live" ? s.liveTip : s.verifiedTip;
    const files = await this.git().readFiles(tip);
    // on verified, only the intents whose code is there (stage 1 may have landed more on live)
    const unverified = new Set(s.onLive.map((x) => x.commit));
    const onRef = Object.keys(s.landed).filter((id) => o.ref === "live" || !unverified.has(s.landed[id].commit));
    const ids = o.intents === false ? [] : this.contracts(onRef);
    const superseded = o.intents === false ? [] : onRef.filter((id) => !ids.includes(id));
    const r = await this.eval(files, await Promise.all(ids.map((id) => this.intentTests(id))));
    return reply(200, {
      ref: o.ref === "live" ? "live" : "verified", tip, ok: r.ok, intents: ids.length, superseded,
      repo: Object.values(r.perOwner).length ? r.perOwner.repo?.repo ?? null : null,
      visible: r.raw.visible, hidden: { passed: r.raw.hidden.passed, total: r.raw.hidden.total },
      failing: r.failingOwners, ms: r.durationMs, inputsHash: r.inputsHash,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // views

  state(): Record<string, unknown> | null {
    const s = this.s;
    if (!s) return null;
    const now = Date.now();
    const med = (a: number[]) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
    return {
      project: s.project,
      live: s.liveTip,
      verified: s.verifiedTip,
      seed: s.seedCommit,
      lag: { commits: s.onLive.length, ms: s.onLive.length ? now - s.onLive[0].landedAt : 0 },
      queue: s.queue.map((w) => ({ intentId: w.intentId, attemptId: w.attemptId, agent: w.agent, title: w.title, rederive: !!w.forceRederive })),
      batch: { size: s.onLive.length, max: s.batchSize, timerMs: s.batchTimerMs, dueAt: s.batchDueAt, dueInMs: s.batchDueAt ? Math.max(0, s.batchDueAt - now) : null, group: s.groupSize ?? DEFAULTS.groupSize },
      onLive: s.onLive,
      paused: s.paused,
      verifying: this.verify ? { candidate: this.verify.candidate, commits: this.verify.batch.length, sinceMs: now - this.verify.t0 } : null,
      throughput: {
        lastMinute: this.landTimes.filter((t) => now - t <= 60_000).length,
        per10s: Array.from({ length: 12 }, (_, i) => this.landTimes.filter((t) => now - t > (11 - i) * 10_000 && now - t <= (12 - i) * 10_000).length),
      },
      verifiedPending: this.verifiedPending ? { candidate: this.verifiedPending.candidate, commits: this.verifiedPending.batch.length } : null,
      revoking: s.revocations.map((r) => r.crlId),
      admission: { inFlight: s.inFlight.length, max: s.maxInFlight, throttled: s.stats.throttled },
      prof: { ...this.prof },
      strip: s.strip.slice(-40),
      verifiedLog: s.verifiedLog,
      stats: {
        ...s.stats,
        medians: { timeToLiveMs: med(s.stats.timeToLiveMs), timeToVerifiedMs: med(s.stats.timeToVerifiedMs), rederiveMs: med(s.stats.rederiveMs), bisectMs: med(s.stats.bisectMs) },
      },
      review: this.reviewSummary(),
      contracts: { enforced: this.contracts(Object.keys(s.landed)).length, landed: Object.keys(s.landed).length },
    };
  }

  config(c: { batchSize?: number; batchTimerMs?: number; maxInFlight?: number; groupSize?: number; resume?: boolean; review?: unknown }): Record<string, unknown> | null {
    const s = this.s;
    if (!s) return null;
    let reviewErrors: string[] = [];
    if (c.review !== undefined) {
      const r = normalizeReviewConfig(c.review, s.review.config);
      reviewErrors = r.errors;
      if (!r.errors.length) s.review.config = r.config;
    }
    if (reviewErrors.length) return { error: `config: ${reviewErrors.join("; ")}` };
    if (c.resume && s.revocations.length === 0) {
      s.paused = false;
      void this.kick();
    }
    if (c.batchSize) s.batchSize = Math.max(1, Math.min(32, c.batchSize));
    if (c.batchTimerMs) s.batchTimerMs = Math.max(100, Math.min(60_000, c.batchTimerMs));
    if (c.maxInFlight) s.maxInFlight = Math.max(1, Math.min(10_000, c.maxInFlight));
    if (c.groupSize) s.groupSize = Math.max(1, Math.min(32, c.groupSize));
    void this.save();
    return { batchSize: s.batchSize, batchTimerMs: s.batchTimerMs, maxInFlight: s.maxInFlight, groupSize: s.groupSize ?? DEFAULTS.groupSize, paused: s.paused, review: this.reviewConfigView() };
  }
}

/**
 * The token create() returns (24 h TTL) is never used: the Worker mints short-lived ones. Revoke it
 * without failing the project: on the real service get() right after create() may still answer
 * CREATE_IN_PROGRESS (withRepo waits that out), and a fresh token may not be revocable at once.
 */
async function dropInitialToken(A: Artifacts, name: string, token: string): Promise<void> {
  try {
    if (!(await withRepo(A, name, (repo) => revokeWithRetry(repo, token, 2)))) log("trunk", `initial token of ${name} not revocable yet; it expires on its own`);
  } catch (e) {
    log("trunk", `could not revoke the initial token of ${name}: ${errMsg(e)}`);
  }
}
