// Clef / Clef-flash through the Workers AI binding.
//
//   const r = await env.AI.run("@cf/cloudflare/clef-flash", {
//     model: "clef-flash",            // required selector: "clef" | "clef-flash"
//     state,                          // required: string or structured data (object/array)
//     questions: { id: { type: "noul" | "choice" | "score", instructions, criteria? } },
//   });
//   // r = { model, answers: { id: {...} }, usage: { input_tokens, output_tokens } }
//
// Source: developers.cloudflare.com/workers-ai/models/clef/ (and clef-flash/), including the
// published schema-input.json / schema-output.json. The optional `images` field (a Clef extension,
// max 4) is not used by holdout. Cloudflare does not publish an example response; parsing follows
// the output schema, which matches TypeSafe's documented examples.
import { parseSystemOneResponse, validateQuestions } from "./system-one";
import { JudgeError, type DecisionJudge, type Judgement, type Questions } from "./types";

export type ClefVariant = "clef" | "clef-flash";

export const CLEF_MODELS: Record<ClefVariant, string> = {
  clef: "@cf/cloudflare/clef",
  "clef-flash": "@cf/cloudflare/clef-flash",
};

/** The slice of the Workers AI binding we use (env.AI). */
export interface AiLike {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface ClefRequest {
  model: string;
  inputs: { model: ClefVariant; state: unknown; questions: Questions };
}

export function buildClefRequest(variant: ClefVariant, state: unknown, questions: Questions): ClefRequest {
  if (!(variant in CLEF_MODELS)) throw new JudgeError("bad-request", `unknown Clef variant ${variant}`);
  validateQuestions(questions);
  return { model: CLEF_MODELS[variant], inputs: { model: variant, state, questions } };
}

export class ClefJudge implements DecisionJudge {
  readonly kind = "clef" as const;
  readonly model: string;
  readonly label: string;
  private readonly retries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly ai: AiLike,
    readonly variant: ClefVariant = "clef",
    opts: { retries?: number; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.model = CLEF_MODELS[variant];
    this.label = variant === "clef-flash" ? "Clef-flash (Workers AI)" : "Clef (Workers AI)";
    this.retries = opts.retries ?? 1;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async ask({ state, questions }: { state: unknown; questions: Questions }): Promise<Judgement> {
    const req = buildClefRequest(this.variant, state, questions);
    const t0 = Date.now();
    let raw: unknown;
    for (let attempt = 0; ; attempt++) {
      try {
        raw = await this.ai.run(req.model, req.inputs);
        break;
      } catch (e) {
        // Workers AI errors (capacity, timeouts) are not typed in the docs: retry once, then fail
        // closed (the review gate sends the change to a human).
        if (attempt >= this.retries) throw new JudgeError("unavailable", `Workers AI ${req.model}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
        await this.sleep(100 * 2 ** attempt);
      }
    }
    const parsed = parseSystemOneResponse(raw, questions);
    return {
      judge: { kind: "clef", model: req.model, version: parsed.model || this.variant, label: this.label },
      answers: parsed.answers,
      usage: parsed.usage,
      latencyMs: Date.now() - t0,
    };
  }
}
