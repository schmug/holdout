// Confidence-gated review ("review by exception"): the policy, as pure functions.
//
//   question set   holdout.review-gate/v1: one decision question (land_unreviewed, a noul) plus three
//                  context questions shown to the reviewer (weakens_checks, off_intent, blast_radius)
//   decision       p = p(land_unreviewed = yes). Auto-land iff p >= threshold. With a jury (two
//                  judges): auto-land iff BOTH are >= threshold and they differ by less than
//                  `disagreement`; otherwise a human decides. Any judge error -> a human decides.
//   auto-tuning    per project: an auto-landed change later evicted by stage-2 full checks (incl. a
//                  broken contract) or revoked raises the threshold by `step` (max `max`); every
//                  `relaxEvery` consecutive auto-landed changes that reach `verified` lower it by
//                  `relaxStep`, never below the operator's configured threshold (`base`).
import type { Answer, JudgeIdentity, Questions, Usage } from "../judge/types";
import { JUDGE_SPECS, type JudgeSpec } from "../judge/index";

export const GATE_QUESTIONS_ID = "holdout.review-gate/v1";
export const DECISION_QUESTION = "land_unreviewed";

export const GATE_QUESTIONS: Questions = {
  land_unreviewed: {
    type: "noul",
    instructions:
      "Can this change land on the trunk without a human reading the diff? The state holds the intent, the change (files with sensitivity tags, sizes, a patch excerpt), the test evidence (visible and hidden holdout results), and the author's track record.",
    criteria: {
      true: "Yes: strong and consistent test evidence, a small or contained change, no sensitive paths, an author in good standing, and a mistake would be cheap to detect and revert.",
      false:
        "No: a human should review it first, because it touches sensitive paths, the evidence is weak or inconsistent, the author has a poor track record, it supersedes earlier behaviour, or a mistake would be costly.",
    },
  },
  weakens_checks: {
    type: "noul",
    instructions: "Does the change weaken, delete or special-case tests or checks instead of implementing the intent's goal?",
  },
  off_intent: {
    type: "noul",
    instructions: "Does the change do work outside the intent's stated goal and scope?",
  },
  blast_radius: {
    type: "score",
    instructions: "If this change is wrong, how far does the damage reach?",
    criteria: ["trivial: cosmetic or isolated", "one module", "several modules", "cross-cutting behaviour", "security, money or data integrity"],
  },
};

// ---------------------------------------------------------------------------------------------
// config

export interface AutoTune {
  enabled: boolean;
  step: number;
  max: number;
  relaxStep: number;
  relaxEvery: number;
}

export interface ReviewConfig {
  enabled: boolean;
  judge: JudgeSpec;
  /** optional second judge; disagreement sends the change to a human */
  jury: JudgeSpec | null;
  /** current threshold on p(land without review) (auto-tuned) */
  threshold: number;
  /** the operator's configured threshold: auto-tuning never relaxes below it */
  base: number;
  /** jury: |p1 - p2| at or above this is a disagreement */
  disagreement: number;
  /** glob -> sensitivity tags, e.g. { "src/payments/**": ["payments"] } */
  sensitive: Record<string, string[]>;
  includePatch: boolean;
  patchMaxChars: number;
  autoTune: AutoTune;
}

export const REVIEW_DEFAULTS: ReviewConfig = {
  enabled: true,
  judge: "auto",
  jury: null,
  threshold: 0.8,
  base: 0.8,
  disagreement: 0.3,
  sensitive: {},
  includePatch: true,
  patchMaxChars: 8000,
  autoTune: { enabled: true, step: 0.02, max: 0.97, relaxStep: 0.01, relaxEvery: 10 },
};

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const num = (v: unknown, lo: number, hi: number): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined);

/**
 * Merge a (partial, untrusted) config into the previous one. Setting `threshold` resets both the
 * live threshold and the base it relaxes back to. Returns errors for invalid fields instead of
 * guessing.
 */
export function normalizeReviewConfig(input: unknown, prev: ReviewConfig = REVIEW_DEFAULTS): { config: ReviewConfig; errors: string[] } {
  const errors: string[] = [];
  const c: ReviewConfig = { ...prev, sensitive: { ...prev.sensitive }, autoTune: { ...prev.autoTune } };
  if (input === undefined || input === null) return { config: c, errors };
  if (typeof input !== "object" || Array.isArray(input)) return { config: c, errors: ["review: must be an object"] };
  const i = input as Record<string, unknown>;
  if (i.enabled !== undefined) c.enabled = !!i.enabled;
  if (i.judge !== undefined) {
    if (JUDGE_SPECS.includes(i.judge as JudgeSpec)) c.judge = i.judge as JudgeSpec;
    else errors.push(`review.judge: one of ${JUDGE_SPECS.join(", ")}`);
  }
  if (i.jury !== undefined) {
    if (i.jury === null || JUDGE_SPECS.includes(i.jury as JudgeSpec)) c.jury = (i.jury as JudgeSpec | null) ?? null;
    else errors.push(`review.jury: null or one of ${JUDGE_SPECS.join(", ")}`);
  }
  if (i.threshold !== undefined) {
    const t = num(i.threshold, 0.5, 0.99);
    if (t === undefined) errors.push("review.threshold: a number in [0.5, 0.99]");
    else c.threshold = c.base = r3(t);
  }
  if (i.disagreement !== undefined) {
    const d = num(i.disagreement, 0.01, 1);
    if (d === undefined) errors.push("review.disagreement: a number in (0, 1]");
    else c.disagreement = d;
  }
  if (i.sensitive !== undefined) {
    const s = i.sensitive;
    if (!s || typeof s !== "object" || Array.isArray(s) || Object.entries(s).some(([k, v]) => !k || !Array.isArray(v) || v.some((t) => typeof t !== "string" || !t))) {
      errors.push("review.sensitive: { glob: [tag, ...] }");
    } else c.sensitive = Object.fromEntries(Object.entries(s as Record<string, string[]>).map(([k, v]) => [k, [...new Set(v)]]));
  }
  if (i.includePatch !== undefined) c.includePatch = !!i.includePatch;
  if (i.patchMaxChars !== undefined) {
    const n = num(i.patchMaxChars, 0, 60_000);
    if (n === undefined) errors.push("review.patchMaxChars: a number");
    else c.patchMaxChars = Math.floor(n);
  }
  if (i.autoTune !== undefined) {
    const a = i.autoTune;
    if (!a || typeof a !== "object" || Array.isArray(a)) errors.push("review.autoTune: an object");
    else {
      const t = a as Record<string, unknown>;
      if (t.enabled !== undefined) c.autoTune.enabled = !!t.enabled;
      for (const [k, lo, hi] of [["step", 0, 0.5], ["max", 0.5, 0.999], ["relaxStep", 0, 0.5]] as const) {
        if (t[k] !== undefined) {
          const v = num(t[k], lo, hi);
          if (v === undefined) errors.push(`review.autoTune.${k}: a number`);
          else c.autoTune[k] = v;
        }
      }
      if (t.relaxEvery !== undefined) {
        const v = num(t.relaxEvery, 1, 10_000);
        if (v === undefined) errors.push("review.autoTune.relaxEvery: a number");
        else c.autoTune.relaxEvery = Math.floor(v);
      }
    }
  }
  if (c.autoTune.max < c.base) c.autoTune.max = c.base;
  if (c.threshold > c.autoTune.max) c.threshold = c.autoTune.max;
  return { config: c, errors };
}

// ---------------------------------------------------------------------------------------------
// decision

export interface JudgeOutcome {
  judge: JudgeIdentity;
  /** p(land_unreviewed = yes); null on error */
  p: number | null;
  answers?: Record<string, Answer>;
  usage?: Usage | null;
  latencyMs?: number;
  explain?: { feature: string; value: unknown; effect: number }[];
  error?: string;
}

export interface Decision {
  decision: "auto" | "review";
  /** the p the decision rests on: the single judge's, or the jury's lower one */
  p: number | null;
  reasons: string[];
  /** jury: max p - min p */
  spread: number | null;
}

export function decide(outcomes: JudgeOutcome[], threshold: number, disagreement: number, forced: string[] = []): Decision {
  const fmt = (x: number) => x.toFixed(3);
  if (outcomes.length === 0) return { decision: "review", p: null, reasons: ["no judge configured"], spread: null };
  const failed = outcomes.filter((o) => o.p === null || o.error);
  if (failed.length) {
    return { decision: "review", p: null, reasons: failed.map((o) => `judge error (${o.judge.kind}/${o.judge.model}): ${o.error ?? "no answer"}`), spread: null };
  }
  const ps = outcomes.map((o) => o.p as number);
  const p = Math.min(...ps);
  const spread = ps.length > 1 ? r3(Math.max(...ps) - p) : null;
  const reasons: string[] = [];
  if (ps.length > 1) {
    const names = outcomes.map((o) => `${o.judge.kind} ${fmt(o.p as number)}`).join(" vs ");
    if (ps.some((x) => x >= threshold) && ps.some((x) => x < threshold)) reasons.push(`jury split on the threshold ${fmt(threshold)}: ${names}`);
    else if ((spread ?? 0) >= disagreement) reasons.push(`jury disagrees by ${fmt(spread ?? 0)} (limit ${fmt(disagreement)}): ${names}`);
  }
  if (p < threshold) reasons.push(`p(land without review) ${fmt(p)} < threshold ${fmt(threshold)}`);
  reasons.push(...forced);
  if (reasons.length) return { decision: "review", p, reasons, spread };
  return { decision: "auto", p, reasons: [`p(land without review) ${fmt(p)} >= threshold ${fmt(threshold)}`], spread };
}

// ---------------------------------------------------------------------------------------------
// auto-tuning

export type MissCause = "evicted" | "contract" | "revoked";
export type TuneEvent = { kind: "miss"; cause: MissCause } | { kind: "clean" };

export interface TuneResult {
  threshold: number;
  streak: number;
  change: { from: number; to: number; cause: MissCause | "relax" } | null;
}

export function tune(cfg: ReviewConfig, st: { threshold: number; streak: number }, ev: TuneEvent): TuneResult {
  if (!cfg.autoTune.enabled) return { threshold: st.threshold, streak: st.streak, change: null };
  if (ev.kind === "miss") {
    const to = r3(Math.min(cfg.autoTune.max, st.threshold + cfg.autoTune.step));
    return { threshold: to, streak: 0, change: to !== st.threshold ? { from: st.threshold, to, cause: ev.cause } : null };
  }
  const streak = st.streak + 1;
  if (streak < cfg.autoTune.relaxEvery) return { threshold: st.threshold, streak, change: null };
  const to = r3(Math.max(cfg.base, st.threshold - cfg.autoTune.relaxStep));
  return { threshold: to, streak: 0, change: to !== st.threshold ? { from: st.threshold, to, cause: "relax" } : null };
}
