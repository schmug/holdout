// Test Worker: POST /run -> runRecipeInWorker(env.LOADER, body). GET /health.
import { runRecipeInWorker, type LoaderLike, type RecipeRunInput } from "../../src/runner";

interface Env {
  LOADER: LoaderLike;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    if (url.pathname === "/run" && request.method === "POST") {
      const body = (await request.json()) as RecipeRunInput;
      return Response.json(await runRecipeInWorker(env.LOADER, body));
    }
    return new Response("not found", { status: 404 });
  },
};
