// TypeSafe Jev over HTTPS (early access; API keys from console.typesafe.ai).
//
//   POST https://api.typesafe.ai/v1/systemone
//   Authorization: Bearer <API_KEY>
//   Content-Type: application/json
//   { "state": ..., "model": "jev-latest", "questions": { ... } }
//   -> { "model": "jev-1.13.0", "answers": { ... }, "usage": { "input_tokens": 307, "output_tokens": 20 } }
//
//   401 missing or invalid API key · 422 the request body failed validation ·
//   429 rate limit exceeded ("retry the request with exponential backoff") · 529 temporarily overloaded
//
// Source: docs.typesafe.ai/api and docs.typesafe.ai/introduction/quickstart. The key comes from a
// secret binding (TYPESAFE_API_KEY); it travels only in the Authorization header and never appears
// in an error message, log line or evidence record.
import { parseSystemOneResponse, validateQuestions } from "./system-one";
import { JudgeError, type DecisionJudge, type Judgement, type Questions } from "./types";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_DEFAULT_MODEL = "jev-latest";

export interface JevRequest {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: string };
}

export function buildJevRequest(o: { apiKey: string; state: unknown; questions: Questions; model?: string; endpoint?: string }): JevRequest {
  if (!o.apiKey) throw new JudgeError("unavailable", "Jev: no API key (set the TYPESAFE_API_KEY secret)");
  validateQuestions(o.questions);
  return {
    url: o.endpoint ?? JEV_ENDPOINT,
    init: {
      method: "POST",
      headers: { authorization: `Bearer ${o.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ state: o.state, model: o.model ?? JEV_DEFAULT_MODEL, questions: o.questions }),
    },
  };
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface JevOptions {
  apiKey: string;
  fetch?: FetchLike;
  endpoint?: string;
  model?: string;
  /** retries for 429 / 529 / network errors (default 2) */
  retries?: number;
  /** first backoff in ms, doubled per retry (default 250) */
  backoffMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Short, key-free description of an error body. */
async function errorDetail(res: Response): Promise<string> {
  try {
    const text = (await res.text()).slice(0, 2000);
    try {
      const j = JSON.parse(text) as { error?: unknown; message?: unknown; detail?: unknown };
      const d = j.error ?? j.message ?? j.detail;
      return typeof d === "string" ? d.slice(0, 200) : d !== undefined ? JSON.stringify(d).slice(0, 200) : "";
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return "";
  }
}

export class JevJudge implements DecisionJudge {
  readonly kind = "jev" as const;
  readonly model: string;
  readonly label = "Jev (TypeSafe API)";
  private readonly o: Required<Omit<JevOptions, "endpoint">> & { endpoint: string };

  constructor(opts: JevOptions) {
    this.model = opts.model ?? JEV_DEFAULT_MODEL;
    this.o = {
      apiKey: opts.apiKey,
      fetch: opts.fetch ?? ((u, i) => fetch(u, i)),
      endpoint: opts.endpoint ?? JEV_ENDPOINT,
      model: this.model,
      retries: opts.retries ?? 2,
      backoffMs: opts.backoffMs ?? 250,
      timeoutMs: opts.timeoutMs ?? 5_000,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    };
  }

  async ask({ state, questions }: { state: unknown; questions: Questions }): Promise<Judgement> {
    const req = buildJevRequest({ apiKey: this.o.apiKey, state, questions, model: this.o.model, endpoint: this.o.endpoint });
    const t0 = Date.now();
    let last: JudgeError | null = null;
    let retryAfterMs: number | null = null;
    for (let attempt = 0; attempt <= this.o.retries; attempt++) {
      // exponential backoff, or the server's Retry-After when it sent one (capped at 5 s)
      if (attempt > 0) await this.o.sleep(Math.min(5_000, retryAfterMs ?? this.o.backoffMs * 2 ** (attempt - 1)));
      retryAfterMs = null;
      let res: Response;
      try {
        res = await this.o.fetch(req.url, { ...req.init, signal: AbortSignal.timeout(this.o.timeoutMs) });
      } catch (e) {
        last = new JudgeError("network", `Jev: request failed (${e instanceof Error ? e.name : "error"})`);
        continue;
      }
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const parsed = parseSystemOneResponse(body, questions);
        return {
          judge: { kind: "jev", model: this.o.model, version: parsed.model || this.o.model, label: this.label },
          answers: parsed.answers,
          usage: parsed.usage,
          latencyMs: Date.now() - t0,
        };
      }
      const detail = await errorDetail(res);
      if (res.status === 401) throw new JudgeError("auth", "Jev: missing or invalid API key (401)", 401);
      if (res.status === 422) throw new JudgeError("validation", `Jev: the request body failed validation (422)${detail ? `: ${detail}` : ""}`, 422);
      if (res.status === 429 || res.status === 529) {
        last = new JudgeError(res.status === 429 ? "rate-limited" : "overloaded", `Jev: ${res.status === 429 ? "rate limit exceeded" : "temporarily overloaded"} (${res.status})`, res.status);
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
        continue;
      }
      throw new JudgeError("http", `Jev: HTTP ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
    }
    throw last ?? new JudgeError("network", "Jev: request failed");
  }
}
