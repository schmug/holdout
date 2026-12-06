// Bindings and vars of the holdout Worker (see wrangler.jsonc, wrangler.real.jsonc, wrangler.production.jsonc).
import type { IntentDO } from "./do/intent";
import type { TrunkDO } from "./do/trunk";
import type { LedgerDO } from "./do/ledger";
import type { RadarDO } from "./do/radar";
import type { GateDO } from "./do/gate";
import type { AiLike } from "./judge/clef";

export interface Env {
  INTENT: DurableObjectNamespace<IntentDO>;
  TRUNK: DurableObjectNamespace<TrunkDO>;
  LEDGER: DurableObjectNamespace<LedgerDO>;
  RADAR: DurableObjectNamespace<RadarDO>;
  /** Worker Loader: Dynamic Workers for evaluation and re-derive. */
  LOADER: WorkerLoader;
  /** Real Artifacts binding (wrangler.real.jsonc / production). Absent locally: the emulator client is used instead. */
  ARTIFACTS?: Artifacts;
  /** Artifacts events queue producer (local tests only: the emulator's webhook can feed the queue consumer through it). */
  EVENTS_QUEUE?: Queue<unknown>;
  /** Emulator mode only. */
  EMULATOR_URL: string;
  /** Account id: emulator account, or the real account (the real git origin is https://<ACCOUNT_ID>.artifacts.cloudflare.net). */
  ACCOUNT_ID: string;
  NAMESPACE: string;
  /** Emulator API token (.dev.vars). Never logged, never returned. Unused in real mode. */
  ARTIFACTS_API_TOKEN?: string;
  /**
   * Workers AI binding for the review gate's Clef judge (wrangler.production.jsonc: "ai": { "binding": "AI" }).
   * Typed structurally (src/judge/clef.ts): workers-types 5.20261003.1 does not list Clef in AiModels.
   * Absent locally and in wrangler.real.jsonc: judge "auto" falls back to the mock.
   */
  AI?: AiLike;
  /** TypeSafe Jev API key (secret: wrangler secret put TYPESAFE_API_KEY). Never logged, never returned. */
  TYPESAFE_API_KEY?: string;
  /** Override of the git origin (scheme://host[:port]); default derives from the mode. */
  ARTIFACTS_GIT_ORIGIN?: string;
  /** Every repo the Worker touches must start with this prefix ("*" = any). Required in real mode. */
  REPO_PREFIX?: string;
  /** Hard cap on Artifacts operations (binding calls + git HTTP requests + estimated agent git requests). 0/unset = count only. */
  MAX_OPS?: string;
  /** Operations kept for cleanup once the cap is near (default 10% of MAX_OPS, at least 20). */
  OPS_RESERVE?: string;
  /** Agent-side git requests charged per claim (clone + push; default 5). */
  AGENT_OPS_PER_CLAIM?: string;
  /** Fallback poll of open attempt forks' refs, in ms (0/unset = off). */
  PUSH_POLL_MS?: string;
  /** Minutes an issue claim lasts without activity by its holder (default 30, docs/issues.md). */
  ISSUE_CLAIM_MINUTES?: string;
  /** "1": the operator may mint short-lived read tokens for audits (POST /api/audit-token). Dev configs only. */
  AUDIT_TOKENS?: string;
  // ----- merge gate (src/gate-worker.ts, wrangler.gate.jsonc; docs/merge-gate.md) -----
  GATE?: DurableObjectNamespace<GateDO>;
  /** canonical repo (only the gate writes it) */
  GATE_CANONICAL_REPO?: string;
  /** intake repo (humans and agents push refs/heads/land/<name>) */
  GATE_INTAKE_REPO?: string;
  /** comma-separated required check names */
  GATE_REQUIRED_CHECKS?: string;
  /** CI pipeline version a check result must carry */
  GATE_PIPELINE?: string;
  /** reconcile interval in ms (default 3,600,000) */
  GATE_RECONCILE_MS?: string;
  /** owner unfreeze: the current canonical main SHA, acknowledged by deploying it */
  GATE_UNFREEZE_MAIN?: string;
}

/**
 * DO stubs typed as "every public method returns a promise of its result". (workers-types'
 * RPC inference turns results that mention `unknown` into `never`, so we type stubs ourselves.)
 */
export type Remote<T> = {
  [K in keyof T as T[K] extends (...a: never[]) => unknown ? K : never]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
} & { fetch(request: Request): Promise<Response> };

// idFromName() hashes the name on every call and every publish/ledger call needs an id: memoize
// the ids per namespace binding (stubs themselves are created fresh, so a broken stub never sticks).
const ids = new WeakMap<object, Map<string, DurableObjectId>>();
function idOf(ns: DurableObjectNamespace, name: string): DurableObjectId {
  let m = ids.get(ns);
  if (!m) ids.set(ns, (m = new Map()));
  let id = m.get(name);
  if (!id) {
    id = ns.idFromName(name);
    m.set(name, id);
    if (m.size > 8192) m.delete(m.keys().next().value as string);
  }
  return id;
}

export function ledger(env: Env): Remote<LedgerDO> {
  return env.LEDGER.get(idOf(env.LEDGER, "global")) as unknown as Remote<LedgerDO>;
}

export function radar(env: Env): Remote<RadarDO> {
  return env.RADAR.get(idOf(env.RADAR, "global")) as unknown as Remote<RadarDO>;
}

export function trunk(env: Env, project: string): Remote<TrunkDO> {
  return env.TRUNK.get(idOf(env.TRUNK, `trunk:${project}`)) as unknown as Remote<TrunkDO>;
}

export function intentStub(env: Env, intentId: string): Remote<IntentDO> {
  return env.INTENT.get(idOf(env.INTENT, `intent:${intentId}`)) as unknown as Remote<IntentDO>;
}

/** Attempt ids embed their intent: att_<intent hex>_<n> belongs to int_<intent hex>. */
export function intentIdOfAttempt(attemptId: string): string | null {
  const m = /^att_([0-9a-f]+)_\d+$/.exec(attemptId);
  return m ? `int_${m[1]}` : null;
}
