// HTTP front for the evaluator.
//   GET  /health          -> { ok, harness }
//   POST /evaluate        -> body EvaluateInput  -> EvaluateResult
//   POST /evaluate-many   -> { jobs: EvaluateInput[], concurrency? } -> { results: EvaluateResult[] }
import { evaluate, evaluateMany, type EvaluateInput } from "./evaluator";
import { HARNESS_VERSION } from "./harness";

export interface Env {
  LOADER: WorkerLoader;
  /** Stand-in secret: the security checks prove attempts cannot read it. */
  SECRET_TOKEN: string;
}

const MAX_BODY_BYTES = 16 << 20;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, harness: HARNESS_VERSION });
    }
    if (request.method === "POST" && url.pathname === "/evaluate") {
      const body = await readJson<EvaluateInput>(request);
      if (body instanceof Response) return body;
      const result = await evaluate(env.LOADER, body);
      return json(result, result.phase === "input" ? 400 : 200);
    }
    if (request.method === "POST" && url.pathname === "/evaluate-many") {
      const body = await readJson<{ jobs: EvaluateInput[]; concurrency?: number }>(request);
      if (body instanceof Response) return body;
      if (!Array.isArray(body.jobs)) return json({ ok: false, error: "jobs must be an array" }, 400);
      return json({ results: await evaluateMany(env.LOADER, body.jobs, { concurrency: body.concurrency }) });
    }
    return json({ ok: false, error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function readJson<T>(request: Request): Promise<T | Response> {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > MAX_BODY_BYTES) return json({ ok: false, error: `body too large (${len} bytes)` }, 413);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ ok: false, error: "body too large" }, 413);
  try {
    return JSON.parse(text) as T;
  } catch {
    return json({ ok: false, error: "body must be JSON" }, 400);
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}
