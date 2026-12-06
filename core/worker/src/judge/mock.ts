// The offline mock judge: "mock — not a model". This sandbox cannot reach Workers AI or TypeSafe,
// so local dev and the end-to-end test use a deterministic stand-in that answers the review gate's
// questions from the evidence features in the gate state (src/review/state.ts). It never reads the
// code or the patch. Its numbers are a transparent logistic score, not a calibrated probability:
//
//   z = 3.5 − Σ penalties           p(land without review) = 1 / (1 + e^−z)
//
// so a clean, small change by a principal in good standing gets about 0.96, a change touching a
// sensitivity-tagged path about 0.7, and one from a principal with trust 0.15 about 0.5.
// It answers any System One question set: unknown questions get neutral answers.
import { validateQuestions } from "./system-one";
import type { Answer, DecisionJudge, Judgement, Questions } from "./types";
import type { GateState } from "../review/state";

export const MOCK_VERSION = "holdout-mock-judge/1";
export const MOCK_LABEL = "mock — not a model";

/** Penalties on the logit (documented in docs/review-by-exception.md). */
export const MOCK_WEIGHTS = {
  prior: 3.5,
  goodhartGap: 4.0, // per unit of gap (winners usually have 0)
  sensitive: 2.5, // any file carrying a sensitivity tag
  sensitiveExtra: 0.3, // each further tagged file
  lowTrust: 5.0, // per unit of (0.5 − min trust) when min trust < 0.5
  veryLowTrust: 1.5, // min trust < 0.3
  flag: 0.8, // each non-blocking evidence flag
  size: 0.35, // per doubling of (changed lines / 25)
  manyFiles: 0.15, // each non-test file beyond 3
  rederived: 0.3, // landed through a recipe replay
  notReplayable: 0.3, // llm / manual recipe
  outOfScope: 0.4, // each non-test file outside the scope (max 3 counted)
  supersedes: 0.4, // each earlier contract the change declares it supersedes
  noHoldouts: 0.7, // the intent has no hidden tests
  testsDeleted: 2.0, // repo tests removed
  risk: { low: -0.3, normal: 0, high: 1.6 } as Record<string, number>,
};

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const r3 = (x: number) => Math.round(x * 1000) / 1000;

/** Defensive reads: the mock only trusts the gate-state shape, and degrades to neutral. */
function view(state: unknown): GateState | null {
  const s = state as GateState;
  return s && typeof s === "object" && s.schema === "holdout.gate-state/v1" && s.change && s.evidence && s.author ? s : null;
}

export function mockLandProbability(s: GateState): { p: number; z: number; explain: { feature: string; value: unknown; effect: number }[] } {
  const W = MOCK_WEIGHTS;
  const explain: { feature: string; value: unknown; effect: number }[] = [];
  let z = W.prior;
  const pen = (feature: string, value: unknown, effect: number) => {
    if (!effect) return;
    z -= effect;
    explain.push({ feature, value, effect: -r3(effect) });
  };
  pen("goodhart gap", s.evidence.goodhartGap, W.goodhartGap * Math.max(0, s.evidence.goodhartGap));
  const tagged = s.change.sensitive.length;
  pen("sensitive paths", s.change.sensitive.map((f) => `${f.path} [${f.tags.join(",")}]`), tagged ? W.sensitive + W.sensitiveExtra * (tagged - 1) : 0);
  const t = s.author.minTrust;
  pen("min author trust", t, t < 0.5 ? W.lowTrust * (0.5 - t) + (t < 0.3 ? W.veryLowTrust : 0) : 0);
  pen("flags", s.evidence.flags, W.flag * s.evidence.flags.length);
  const changedLines = s.change.linesAdded + s.change.linesRemoved;
  pen("changed lines", changedLines, W.size * Math.log2(1 + changedLines / 25));
  const srcFiles = s.change.files.filter((f) => !f.test).length;
  pen("source files", srcFiles, W.manyFiles * Math.max(0, srcFiles - 3));
  pen("re-derived", s.evidence.rederived, s.evidence.rederived ? W.rederived : 0);
  pen("recipe kind", s.change.recipeKind, s.change.recipeKind !== "codemod" ? W.notReplayable : 0);
  pen("outside scope", s.change.outOfScope, W.outOfScope * Math.min(3, s.change.outOfScope.length));
  pen("supersedes", s.intent.supersedes, W.supersedes * s.intent.supersedes.length);
  pen("hidden holdouts", s.evidence.hidden.total, s.evidence.hidden.total === 0 ? W.noHoldouts : 0);
  pen("repo tests removed", s.evidence.repoTestsDelta, s.evidence.repoTestsDelta < 0 ? W.testsDeleted : 0);
  pen("intent risk", s.intent.risk, W.risk[s.intent.risk] ?? 0);
  return { p: r3(sigmoid(z)), z: r3(z), explain };
}

function blastLevel(s: GateState, levels: number): number {
  const src = s.change.files.filter((f) => !f.test).length;
  const lvl = s.change.sensitive.length ? 4 : src >= 4 ? 3 : src >= 2 ? 2 : src === 1 ? 1 : 0;
  return Math.min(levels - 1, lvl);
}

function peaked(levels: number, at: number): Record<string, number> {
  const p: Record<string, number> = {};
  for (let i = 0; i < levels; i++) p[String(i)] = 0;
  const nb = [at - 1, at + 1].filter((i) => i >= 0 && i < levels);
  p[String(at)] = 0.8;
  for (const i of nb) p[String(i)] = r3(0.2 / nb.length);
  if (!nb.length) p[String(at)] = 1;
  return p;
}

export class MockJudge implements DecisionJudge {
  readonly kind = "mock" as const;
  readonly model = "mock";
  readonly label = MOCK_LABEL;

  async ask({ state, questions }: { state: unknown; questions: Questions }): Promise<Judgement> {
    validateQuestions(questions);
    const s = view(state);
    const land = s ? mockLandProbability(s) : null;
    const answers: Record<string, Answer> = {};
    for (const [id, q] of Object.entries(questions)) {
      if (q.type === "noul") {
        let p = 0.5;
        if (s && land) {
          if (id === "land_unreviewed") p = land.p;
          else if (id === "weakens_checks") p = s.evidence.repoTestsDelta < 0 ? 0.9 : 0.04;
          else if (id === "off_intent") p = s.change.outOfScope.length ? Math.min(0.95, 0.15 + 0.25 * s.change.outOfScope.length) : 0.05;
        }
        answers[id] = { type: "noul", noul: r3(p) };
      } else if (q.type === "choice") {
        const opts = Object.keys(q.criteria);
        const probabilities = Object.fromEntries(opts.map((o) => [o, r3(1 / opts.length)]));
        answers[id] = { type: "choice", choice: opts[0], probabilities, confidence: r3(1 / opts.length) };
      } else {
        const levels = q.criteria.length;
        const at = s && id === "blast_radius" ? blastLevel(s, levels) : Math.floor((levels - 1) / 2);
        const probabilities = s && id === "blast_radius" ? peaked(levels, at) : Object.fromEntries(q.criteria.map((_, i) => [String(i), r3(1 / levels)]));
        const score = r3(Object.entries(probabilities).reduce((acc, [k, v]) => acc + Number(k) * v, 0));
        const legend = Object.fromEntries(q.criteria.map((c, i) => [String(i), c]));
        answers[id] = { type: "score", score, legend, probabilities, confidence: r3(Math.max(...Object.values(probabilities))) };
      }
    }
    return {
      judge: { kind: "mock", model: this.model, version: MOCK_VERSION, label: MOCK_LABEL },
      answers,
      usage: null,
      latencyMs: 0,
      ...(land ? { explain: land.explain } : {}),
    };
  }
}
