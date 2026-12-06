// The "System One API" shared by Clef and Jev: question-set validation (before anything is sent)
// and strict parsing of the answers (anything off-schema is an error, and the review gate fails
// closed on errors).
//
// Limits from the Clef input schema (developers.cloudflare.com/workers-ai/models/clef/schema-input.json):
//   1-64 questions; ids use letters, digits, '_', '.', '-' (max 100 chars);
//   choice: 2-255 options; score: 2-10 levels (lowest first, indexed from 0);
//   instructions: a non-empty string, or an object/array holding the question.
// TypeSafe's API reference (docs.typesafe.ai/api) gives the same shapes (max 255 options,
// 2-10 levels) and does not state a question-count limit; we apply Clef's 64 to both.
import { JudgeError, type Answer, type Question, type Questions, type Usage } from "./types";

export const SYSTEM_ONE = {
  maxQuestions: 64,
  idPattern: /^[A-Za-z0-9_.-]{1,100}$/,
  choiceOptions: { min: 2, max: 255 },
  scoreLevels: { min: 2, max: 10 },
  /** tolerance for "values sum to 1" (vendors round probabilities) */
  sumTolerance: 0.02,
} as const;

function nonEmptyInstructions(v: unknown): boolean {
  if (typeof v === "string") return v.trim().length > 0;
  return v !== null && typeof v === "object";
}

/** Throws JudgeError("bad-request") when the question set breaks a documented limit. */
export function validateQuestions(questions: Questions): void {
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) throw new JudgeError("bad-request", "questions must be an object");
  const ids = Object.keys(questions);
  if (ids.length < 1 || ids.length > SYSTEM_ONE.maxQuestions) throw new JudgeError("bad-request", `1 to ${SYSTEM_ONE.maxQuestions} questions per request (got ${ids.length})`);
  for (const id of ids) {
    if (!SYSTEM_ONE.idPattern.test(id)) throw new JudgeError("bad-request", `question id ${JSON.stringify(id.slice(0, 120))}: letters, digits, '_', '.', '-' only, max 100 chars`);
    const q = questions[id] as Question;
    if (!q || typeof q !== "object") throw new JudgeError("bad-request", `question ${id}: not an object`);
    if (!nonEmptyInstructions(q.instructions)) throw new JudgeError("bad-request", `question ${id}: instructions are required`);
    switch (q.type) {
      case "noul":
        if (q.criteria !== undefined && (typeof q.criteria !== "object" || q.criteria === null || Array.isArray(q.criteria))) {
          throw new JudgeError("bad-request", `question ${id}: noul criteria must be {true?, false?}`);
        }
        break;
      case "choice": {
        const opts = q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria) ? Object.keys(q.criteria) : [];
        if (opts.length < SYSTEM_ONE.choiceOptions.min || opts.length > SYSTEM_ONE.choiceOptions.max) {
          throw new JudgeError("bad-request", `question ${id}: choice needs ${SYSTEM_ONE.choiceOptions.min}-${SYSTEM_ONE.choiceOptions.max} options (got ${opts.length})`);
        }
        if (opts.some((o) => o === "")) throw new JudgeError("bad-request", `question ${id}: option ids must be non-empty`);
        break;
      }
      case "score": {
        const n = Array.isArray(q.criteria) ? q.criteria.length : 0;
        if (n < SYSTEM_ONE.scoreLevels.min || n > SYSTEM_ONE.scoreLevels.max) {
          throw new JudgeError("bad-request", `question ${id}: score needs ${SYSTEM_ONE.scoreLevels.min}-${SYSTEM_ONE.scoreLevels.max} levels (got ${n})`);
        }
        break;
      }
      default:
        throw new JudgeError("bad-request", `question ${id}: unknown type ${JSON.stringify((q as { type?: unknown }).type)}`);
    }
  }
}

const isProb = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;

function probabilities(id: string, raw: unknown, allowed: string[]): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new JudgeError("bad-response", `answer ${id}: probabilities must be an object`);
  const out: Record<string, number> = {};
  let sum = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.includes(k)) throw new JudgeError("bad-response", `answer ${id}: probability for unknown option ${JSON.stringify(k)}`);
    if (!isProb(v)) throw new JudgeError("bad-response", `answer ${id}: probability of ${k} is not in [0, 1]`);
    out[k] = v;
    sum += v;
  }
  if (Math.abs(sum - 1) > SYSTEM_ONE.sumTolerance) throw new JudgeError("bad-response", `answer ${id}: probabilities sum to ${sum.toFixed(3)}, not 1`);
  return out;
}

function parseAnswer(id: string, q: Question, raw: unknown): Answer {
  if (!raw || typeof raw !== "object") throw new JudgeError("bad-response", `missing answer for question ${id}`);
  const a = raw as Record<string, unknown>;
  if (a.type !== q.type) throw new JudgeError("bad-response", `answer ${id}: type ${JSON.stringify(a.type)}, expected ${q.type}`);
  switch (q.type) {
    case "noul":
      if (!isProb(a.noul)) throw new JudgeError("bad-response", `answer ${id}: noul must be a probability in [0, 1]`);
      return { type: "noul", noul: a.noul };
    case "choice": {
      const options = Object.keys(q.criteria);
      if (typeof a.choice !== "string" || !options.includes(a.choice)) throw new JudgeError("bad-response", `answer ${id}: choice ${JSON.stringify(a.choice)} is not one of the options`);
      if (!isProb(a.confidence)) throw new JudgeError("bad-response", `answer ${id}: confidence must be in [0, 1]`);
      return { type: "choice", choice: a.choice, probabilities: probabilities(id, a.probabilities, options), confidence: a.confidence };
    }
    case "score": {
      const levels = q.criteria.map((_, i) => String(i));
      if (typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < 0 || a.score > q.criteria.length - 1) {
        throw new JudgeError("bad-response", `answer ${id}: score must be between 0 and ${q.criteria.length - 1}`);
      }
      if (!isProb(a.confidence)) throw new JudgeError("bad-response", `answer ${id}: confidence must be in [0, 1]`);
      const legend = a.legend && typeof a.legend === "object" && !Array.isArray(a.legend) ? (a.legend as Record<string, unknown>) : null;
      if (!legend) throw new JudgeError("bad-response", `answer ${id}: legend must be an object`);
      return { type: "score", score: a.score, legend, probabilities: probabilities(id, a.probabilities, levels), confidence: a.confidence };
    }
  }
}

export interface ParsedResponse {
  /** the response's `model` field: "the model that performed the evaluation" */
  model: string;
  answers: Record<string, Answer>;
  usage: Usage | null;
}

/**
 * Parse `{model, answers, usage}` (Clef output schema = Jev response). A REST envelope
 * (`{result: {...}, success: true}`, as returned by the Workers AI REST API) is unwrapped; the
 * Workers AI binding returns the object itself. Every asked question must be answered with the
 * asked type; answers to questions we did not ask are dropped.
 */
export function parseSystemOneResponse(raw: unknown, questions: Questions): ParsedResponse {
  let body = raw;
  if (body && typeof body === "object" && "result" in body && !("answers" in body)) body = (body as { result: unknown }).result;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      throw new JudgeError("bad-response", "response is not JSON");
    }
  }
  if (!body || typeof body !== "object") throw new JudgeError("bad-response", "response is not an object");
  const r = body as { model?: unknown; answers?: unknown; usage?: unknown };
  if (!r.answers || typeof r.answers !== "object" || Array.isArray(r.answers)) throw new JudgeError("bad-response", "response has no answers object");
  const answers: Record<string, Answer> = {};
  for (const [id, q] of Object.entries(questions)) answers[id] = parseAnswer(id, q, (r.answers as Record<string, unknown>)[id]);
  let usage: Usage | null = null;
  if (r.usage && typeof r.usage === "object") {
    const u = r.usage as { input_tokens?: unknown; output_tokens?: unknown };
    if (Number.isInteger(u.input_tokens) && Number.isInteger(u.output_tokens)) usage = { input_tokens: u.input_tokens as number, output_tokens: u.output_tokens as number };
  }
  return { model: typeof r.model === "string" ? r.model : "", answers, usage };
}

/** p(yes) of a noul answer, or null. */
export function noulOf(answers: Record<string, Answer> | undefined, id: string): number | null {
  const a = answers?.[id];
  return a && a.type === "noul" ? a.noul : null;
}
