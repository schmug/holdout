// Reuses eval-loader's evaluator unchanged (relative import). POST /evaluate -> EvaluateResult.
import { evaluate, type EvaluateInput } from "../../../eval-loader/src/evaluator";

interface Env {
  LOADER: unknown;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/evaluate" && request.method === "POST") {
      const body = (await request.json()) as EvaluateInput;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return Response.json(await evaluate(env.LOADER as any, body));
    }
    return new Response("not found", { status: 404 });
  },
};
