// Merge gate for Holdout's own repository (.claude/plans/merge-gate.md, docs/merge-gate.md).
//
// Invariants (security boundary; changes need Schmug's approval):
//   - `main` on the canonical repo moves only by a CAS push from this gate, and only as a fast-forward
//     to exactly the SHA on which every required check reported `success` (no merge commits, no
//     git merge: candidate .gitattributes drivers never run next to the write token).
//   - A check result counts only for (sha, check) with the configured pipeline version. A pass on an
//     older SHA never satisfies a newer one. A run's terminal verdict is final (runId).
//   - The required-check list and pipeline version come from Worker config, never from repo content.
//   - Any canonical ref change the gate did not make, a deletion of main, or drift found by the
//     reconcile freezes the gate. No auto-revert. Unfreeze requires acknowledging the current main.
//   - Events are wakeups, not authorization: before a landing the gate re-reads canonical main and
//     the land ref.
//   - Nothing here logs, stores or returns a token (tokens live only inside GitOps).
import type { GitOps } from "../git";
import { Mutex } from "../lib/util";

export type CheckStatus = "success" | "failure" | "error" | "pending";
const STATUSES = new Set<CheckStatus>(["success", "failure", "error", "pending"]);
const OID = /^[0-9a-f]{40}$/;
const ZERO = "0".repeat(40);
const MAIN = "refs/heads/main";
const LAND = "refs/heads/land/";
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const LANDED_KEEP = 500;

export interface GateConfig {
  /** canonical repo: only the gate writes it */
  canonical: string;
  /** intake repo: humans and agents push `refs/heads/land/<name>` here */
  intake: string;
  required: string[];
  /** CI pipeline version a result must carry to count */
  pipeline: string;
}

export interface StorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

export interface CheckResult {
  status: CheckStatus;
  runId: string;
  pipeline: string;
  at: number;
}

export interface LandRequest {
  sha: string;
  at: number;
  status: "waiting" | "blocked" | "landed";
  reason?: string;
  missing?: string[];
}

export interface GateState {
  main: string | null;
  /** SHAs this gate CAS-pushed to main (recent first); a canonical event for one of them is ours */
  landed: string[];
  /** a CAS push in flight: its event may arrive before the push call returns */
  landing: { sha: string; from: string } | null;
  frozen: { reason: string; at: number; observed: string | null } | null;
  requests: Record<string, LandRequest>;
  /** acknowledged SHAs already used to unfreeze: an acknowledgement works once */
  acks?: string[];
}

export interface ReportInput {
  sha: string;
  check: string;
  status: string;
  runId: string;
  pipeline: string;
}

export interface PushInput {
  ref: string;
  before?: string;
  after: string;
}

export class Gate {
  private s: GateState | null = null;
  /**
   * Serializes every public method: a DO's input gate stays open across outbound fetches, so two
   * reports could otherwise both reach land() and the loser of the CAS would freeze the gate.
   */
  private lock = new Mutex();
  private readonly storage: StorageLike;
  private readonly git: GitOps;
  private readonly cfg: GateConfig;
  private readonly publish: (type: string, data: Record<string, unknown>) => void | Promise<void>;
  private readonly log: (...a: unknown[]) => void;

  constructor(o: {
    storage: StorageLike;
    git: GitOps;
    config: GateConfig;
    publish?: (type: string, data: Record<string, unknown>) => void | Promise<void>;
    log?: (...a: unknown[]) => void;
  }) {
    if (!o.config.canonical || !o.config.intake || o.config.canonical === o.config.intake) throw new Error("gate: canonical and intake must be two different repos");
    if (!o.config.required.length) throw new Error("gate: at least one required check");
    if (!o.config.pipeline) throw new Error("gate: pipeline version required");
    this.storage = o.storage;
    this.git = o.git;
    this.cfg = { ...o.config, required: [...new Set(o.config.required)].sort() };
    this.publish = o.publish ?? (() => {});
    this.log = o.log ?? (() => {});
  }

  private async state(): Promise<GateState> {
    if (!this.s) this.s = (await this.storage.get<GateState>("gate")) ?? { main: null, landed: [], landing: null, frozen: null, requests: {} };
    return this.s;
  }

  private async save(): Promise<void> {
    if (this.s) await this.storage.put("gate", this.s);
  }

  private async canonicalMain(): Promise<string | null> {
    return (await this.git.lsRefs(this.cfg.canonical))[MAIN] ?? null;
  }

  private async freeze(reason: string, observed: string | null): Promise<void> {
    const s = await this.state();
    if (!s.frozen) {
      s.frozen = { reason, at: Date.now(), observed };
      await this.save();
      this.log("gate", `frozen: ${reason}`);
      await this.publish("gate.frozen", { reason, observed, main: s.main });
    }
  }

  /** First run only: adopt canonical main as the gate's main (trust on first use; runbook step 4.5 checks it). No git op afterwards. */
  bootstrap(): Promise<{ main: string | null }> {
    return this.lock.run(() => this._bootstrap());
  }

  private async _bootstrap(): Promise<{ main: string | null }> {
    const s = await this.state();
    if (s.main === null) {
      s.main = await this.canonicalMain();
      await this.save();
    }
    return { main: s.main };
  }

  async status(): Promise<GateState & { required: string[]; pipeline: string }> {
    const s = await this.state();
    return { ...structuredClone(s), required: this.cfg.required, pipeline: this.cfg.pipeline };
  }

  /** Periodic check that canonical main is what the gate last landed. */
  reconcile(): Promise<{ ok: boolean }> {
    return this.lock.run(() => this._reconcile());
  }

  private async _reconcile(): Promise<{ ok: boolean }> {
    const s = await this.state();
    let cur: string | null;
    try {
      cur = await this.canonicalMain();
    } catch (e) {
      // Monitoring that cannot run fails closed when the op budget is gone (it would stay gone all month).
      if (/OP_BUDGET_EXCEEDED|budget exhausted/.test(String((e as { code?: string })?.code ?? "") + String((e as Error)?.message ?? e))) {
        await this.freeze("reconcile cannot run: Artifacts op budget exhausted", null);
        return { ok: false };
      }
      throw e;
    }
    if (cur === s.main) {
      if (s.landing) { s.landing = null; await this.save(); }
      return { ok: true };
    }
    if (s.landing && cur === s.landing.sha && s.main === s.landing.from) {
      await this.recordLanding(s.landing.sha, s.landing.from);
      return { ok: true };
    }
    await this.freeze("canonical main differs from the gate's main (reconcile)", cur);
    return { ok: false };
  }

  /** Owner action (deploy with GATE_UNFREEZE_MAIN): accept the current canonical main after review. */
  unfreeze(acknowledgedMain: string): Promise<{ ok: boolean; reason?: string }> {
    return this.lock.run(() => this._unfreeze(acknowledgedMain));
  }

  private async _unfreeze(acknowledgedMain: string): Promise<{ ok: boolean; reason?: string }> {
    const s = await this.state();
    if (!s.frozen) return { ok: true };
    if ((s.acks ?? []).includes(acknowledgedMain)) return { ok: false, reason: "this acknowledgement was already used; acknowledge again with a new deploy" };
    const cur = await this.canonicalMain();
    if (!cur || cur !== acknowledgedMain) return { ok: false, reason: "acknowledged SHA is not the current canonical main" };
    s.acks = [acknowledgedMain, ...(s.acks ?? [])].slice(0, 50);
    s.main = cur;
    s.frozen = null;
    s.landing = null;
    await this.save();
    await this.publish("gate.unfrozen", { main: cur });
    return { ok: true };
  }

  /** A push event on the canonical repo. Only the gate's own landings are expected there. */
  onCanonicalPush(p: PushInput): Promise<{ ours: boolean }> {
    return this.lock.run(() => this._onCanonicalPush(p));
  }

  private async _onCanonicalPush(p: PushInput): Promise<{ ours: boolean }> {
    const s = await this.state();
    const after = String(p.after ?? "");
    const valid = p.ref === MAIN && OID.test(after) && after !== ZERO;
    if (valid && (after === s.main || after === s.landing?.sha)) return { ours: true };
    if (valid && s.landed.includes(after)) {
      // An older landing: a redelivered/reordered event, or a rollback of main to it. Re-read main;
      // if that is impossible (Artifacts down, budget gone), fail closed.
      const cur = await this.canonicalMain().catch(() => undefined);
      if (cur !== undefined && cur === s.main) return { ours: true };
      await this.freeze("canonical main was moved back to an earlier landing", cur ?? after);
      return { ours: false };
    }
    await this.freeze(p.ref === MAIN ? (after === ZERO ? "canonical main was deleted" : "canonical main moved outside the gate") : `canonical ref ${String(p.ref).slice(0, 100)} changed outside the gate`, OID.test(after) ? after : null);
    return { ours: false };
  }

  /** A push event on the intake repo. `refs/heads/land/<name>` opens, updates or (deleted) closes a request. */
  onIntakePush(p: PushInput): Promise<{ request: string | null }> {
    return this.lock.run(() => this._onIntakePush(p));
  }

  private async _onIntakePush(p: PushInput): Promise<{ request: string | null }> {
    if (!p.ref.startsWith(LAND)) return { request: null };
    const name = p.ref.slice(LAND.length);
    if (!NAME.test(name)) return { request: null };
    const after = String(p.after ?? "");
    if (!OID.test(after)) return { request: null };
    const s = await this.state();
    if (after === ZERO) {
      delete s.requests[name];
      await this.save();
      return { request: name };
    }
    const prev = s.requests[name];
    // A redelivered or reordered older event must not roll the request back: the land ref is re-read before landing anyway.
    if (!prev || prev.sha !== after) s.requests[name] = { sha: after, at: Date.now(), status: "waiting" };
    await this.save();
    await this._evaluate(name);
    return { request: name };
  }

  /** A check result from the CI orchestrator (service binding; never from the sandbox). */
  report(r: ReportInput): Promise<{ accepted: boolean; stale?: boolean; reason?: string }> {
    return this.lock.run(() => this._report(r));
  }

  private async _report(r: ReportInput): Promise<{ accepted: boolean; stale?: boolean; reason?: string }> {
    const sha = String(r.sha ?? "");
    const check = String(r.check ?? "");
    const status = String(r.status ?? "") as CheckStatus;
    const runId = String(r.runId ?? "").slice(0, 200);
    if (!OID.test(sha) || sha === ZERO) return { accepted: false, reason: "sha must be a full commit id" };
    if (!STATUSES.has(status)) return { accepted: false, reason: "unknown status" };
    if (!runId) return { accepted: false, reason: "runId required" };
    if (!this.cfg.required.includes(check)) return { accepted: false, reason: "not a required check" };
    const key = `check:${sha}:${check}`;
    const prev = await this.storage.get<CheckResult>(key);
    if (prev && prev.runId === runId && prev.status !== "pending") return { accepted: false, reason: "this run already reported a final verdict" };
    await this.storage.put<CheckResult>(key, { status, runId, pipeline: String(r.pipeline ?? ""), at: Date.now() });
    const s = await this.state();
    const names = Object.keys(s.requests).filter((n) => s.requests[n].sha === sha && s.requests[n].status !== "landed");
    for (const n of names) await this._evaluate(n);
    return { accepted: true, ...(names.length ? {} : { stale: true }) };
  }

  /** Decide one request: land it, or record why not. */
  evaluate(name: string): Promise<LandRequest | null> {
    return this.lock.run(() => this._evaluate(name));
  }

  private async _evaluate(name: string): Promise<LandRequest | null> {
    const s = await this.state();
    const req = s.requests[name];
    if (!req || req.status === "landed") return req ?? null;
    const set = async (status: LandRequest["status"], reason?: string, missing?: string[]) => {
      req.status = status;
      if (reason) req.reason = reason; else delete req.reason;
      if (missing?.length) req.missing = missing; else delete req.missing;
      await this.save();
      return req;
    };
    if (s.frozen) return set("blocked", `gate frozen: ${s.frozen.reason}`);
    const missing: string[] = [];
    const red: string[] = [];
    for (const c of this.cfg.required) {
      const r = await this.storage.get<CheckResult>(`check:${req.sha}:${c}`);
      if (!r || r.pipeline !== this.cfg.pipeline || r.status === "pending") missing.push(c);
      else if (r.status !== "success") red.push(`${c}: ${r.status}`);
    }
    if (red.length) return set("blocked", `checks failed: ${red.join(", ")}`);
    if (missing.length) return set("waiting", "required checks missing", missing);
    return this.land(name, req, set);
  }

  private async land(name: string, req: LandRequest, set: (status: LandRequest["status"], reason?: string) => Promise<LandRequest>): Promise<LandRequest> {
    const s = await this.state();
    const sha = req.sha;
    const from = s.main;
    if (!from) return set("blocked", "gate has no main (bootstrap first)");
    // Events are wakeups: re-read canonical main and the land ref before acting.
    const cur = await this.canonicalMain();
    if (cur !== from) {
      await this.freeze("canonical main differs from the gate's main", cur);
      return set("blocked", "gate frozen: canonical main moved outside the gate");
    }
    const head = await this.git.fetchRef(this.cfg.intake, `${LAND}${name}`);
    if (head !== sha) return set("waiting", "land ref moved; waiting for checks on the new head");
    if (sha === from) {
      await set("landed");
      return req;
    }
    if (!(await this.git.isAncestor(from, sha))) return set("blocked", "not a fast-forward of main: rebase onto main and re-run the checks");
    s.landing = { sha, from };
    await this.save();
    const pushed = await this.git.push(this.cfg.canonical, MAIN, sha, from);
    s.landing = null;
    if (!pushed.ok) {
      await this.save();
      const now = await this.canonicalMain().catch(() => null);
      if (now === sha) {
        // the push went through but its response was lost: this is our landing
        await this.recordLanding(sha, from, name);
        return req;
      }
      if (now !== from) await this.freeze("CAS on main lost to a push the gate did not make", now);
      this.log("gate", `CAS lost for ${name}`);
      return set("waiting", "CAS on main lost; not landed");
    }
    await this.recordLanding(sha, from, name);
    return req;
  }

  /** Bookkeeping of a landing whose CAS push succeeded (also used by reconcile to recover one cut short). */
  private async recordLanding(sha: string, from: string, name?: string): Promise<void> {
    const s = await this.state();
    s.main = sha;
    s.landing = null;
    s.landed = [sha, ...s.landed.filter((x) => x !== sha)].slice(0, LANDED_KEEP);
    for (const [n, r] of Object.entries(s.requests)) {
      if (r.sha === sha) {
        r.status = "landed";
        delete r.reason;
        delete r.missing;
        if (!name) name = n;
      }
    }
    await this.save();
    await this.publish("gate.landed", { request: name ?? null, sha, from });
  }
}
