// DecisionJudge: one interface over decision models that answer typed questions with
// probabilities instead of text:
//
//   - Cloudflare Clef / Clef-flash on Workers AI (env.AI.run("@cf/cloudflare/clef", ...)),
//   - TypeSafe Jev over HTTPS (POST https://api.typesafe.ai/v1/systemone),
//   - an offline mock (deterministic, computed from evidence features; NOT a model).
//
// Clef "follows the System One API, so you can switch an existing Jev integration to Clef by
// changing the endpoint and model" (Cloudflare changelog, 2026-10-01), so the question and answer
// shapes below are shared. Field-by-field sources: docs/review-by-exception.md.

export type JudgeKind = "clef" | "jev" | "mock";

/** A yes/no question. The answer is the probability of yes. */
export interface NoulQuestion {
  type: "noul";
  instructions: unknown;
  criteria?: { true?: unknown; false?: unknown };
}

/** Pick one option (2-255 options; option id -> description or null). */
export interface ChoiceQuestion {
  type: "choice";
  instructions: unknown;
  criteria: Record<string, unknown>;
}

/** Rate on an ordered rubric (2-10 levels, lowest first, indexed from 0). */
export interface ScoreQuestion {
  type: "score";
  instructions: unknown;
  criteria: unknown[];
}

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion;
/** question id ([A-Za-z0-9_.-], max 100 chars) -> question; 1 to 64 per request */
export type Questions = Record<string, Question>;

export interface NoulAnswer {
  type: "noul";
  /** probability the answer is yes, 0..1 */
  noul: number;
}

export interface ChoiceAnswer {
  type: "choice";
  /** the highest-probability option */
  choice: string;
  /** probability per option; sums to 1 */
  probabilities: Record<string, number>;
  /** 0..1, "derived from the probabilities" (derivation not documented) */
  confidence: number;
}

export interface ScoreAnswer {
  type: "score";
  /** probability-weighted level; can land between levels */
  score: number;
  /** level index (string) -> its description */
  legend: Record<string, unknown>;
  /** probability per level ("0", "1", ...); sums to 1 */
  probabilities: Record<string, number>;
  confidence: number;
}

export type Answer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export interface JudgeIdentity {
  kind: JudgeKind;
  /** what was asked for: "@cf/cloudflare/clef-flash", "jev-latest", "mock" */
  model: string;
  /** what answered: the response's `model` field (e.g. "jev-1.13.0"), or the mock's version */
  version: string;
  /** for people: "Clef (Workers AI)", "Jev (TypeSafe API)", "mock — not a model" */
  label: string;
}

export interface Judgement {
  judge: JudgeIdentity;
  answers: Record<string, Answer>;
  usage: Usage | null;
  latencyMs: number;
  /** mock only: the feature contributions behind its numbers (real models give no reasons) */
  explain?: { feature: string; value: unknown; effect: number }[];
}

export interface DecisionJudge {
  readonly kind: JudgeKind;
  /** model id this judge asks for */
  readonly model: string;
  readonly label: string;
  ask(req: { state: unknown; questions: Questions }): Promise<Judgement>;
}

export type JudgeErrorCode =
  | "bad-request" // our question set violates the documented limits (never sent)
  | "auth" // 401: missing or invalid API key
  | "validation" // 422: the request body failed validation
  | "rate-limited" // 429 (after retries)
  | "overloaded" // 529 (after retries)
  | "http" // any other non-2xx
  | "network" // fetch threw / timed out
  | "bad-response" // the answer does not match the documented schema
  | "unavailable"; // no binding / no key configured, or the binding call threw

export class JudgeError extends Error {
  constructor(
    readonly code: JudgeErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "JudgeError";
  }
}

export function isJudgeError(e: unknown): e is JudgeError {
  return e instanceof JudgeError || (!!e && typeof e === "object" && (e as { name?: string }).name === "JudgeError");
}
