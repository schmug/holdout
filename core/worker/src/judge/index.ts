// Judge factory. A project's review config names its judge(s); the bindings decide what exists:
//
//   "auto"        Clef (27B) when the Workers AI binding `AI` is bound, else the offline mock
//   "clef"        @cf/cloudflare/clef        (needs env.AI)
//   "clef-flash"  @cf/cloudflare/clef-flash  (needs env.AI)
//   "jev"         TypeSafe Jev               (needs the TYPESAFE_API_KEY secret)
//   "mock"        deterministic stand-in, "mock — not a model"
//
// A judge that cannot be built (missing binding or key) is an error, and the review gate fails
// closed: the change waits for a human instead of landing unjudged.
import { ClefJudge, type AiLike } from "./clef";
import { JevJudge } from "./jev";
import { MockJudge } from "./mock";
import { JudgeError, type DecisionJudge } from "./types";

export type JudgeSpec = "auto" | "mock" | "clef" | "clef-flash" | "jev";
export const JUDGE_SPECS: JudgeSpec[] = ["auto", "mock", "clef", "clef-flash", "jev"];

export interface JudgeEnv {
  AI?: AiLike;
  TYPESAFE_API_KEY?: string;
}

export function makeJudge(env: JudgeEnv, spec: JudgeSpec, deps: { fetch?: (url: string, init: RequestInit) => Promise<Response> } = {}): DecisionJudge {
  switch (spec) {
    case "auto":
      return env.AI ? new ClefJudge(env.AI, "clef") : new MockJudge();
    case "clef":
    case "clef-flash":
      if (!env.AI) throw new JudgeError("unavailable", `${spec}: no Workers AI binding (wrangler.production.jsonc binds "ai": { "binding": "AI" }; local configs have none)`);
      return new ClefJudge(env.AI, spec);
    case "jev":
      if (!env.TYPESAFE_API_KEY) throw new JudgeError("unavailable", "jev: no TYPESAFE_API_KEY secret (wrangler secret put TYPESAFE_API_KEY)");
      return new JevJudge({ apiKey: env.TYPESAFE_API_KEY, fetch: deps.fetch });
    case "mock":
      return new MockJudge();
    default:
      throw new JudgeError("bad-request", `unknown judge ${JSON.stringify(spec)}`);
  }
}

export { ClefJudge, JevJudge, MockJudge, JudgeError };
export type { AiLike, DecisionJudge };
