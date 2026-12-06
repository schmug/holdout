// The merge-gate Worker (wrangler.gate.jsonc; docs/merge-gate.md). Deployed on its own, in the gate
// account, so the deployment exposes only:
//   queue()                 Artifacts `pushed` events for the canonical and intake repos -> GateDO.onPush
//   GateEntrypoint.report   check results from the CI Worker over a service binding (no shared secret)
//   GET /gate               status: main, requests, frozen (no tokens). Put Cloudflare Access in front.
//   GET /health
//   POST /events            emulator webhook, emulator mode only (no ARTIFACTS binding)
// There is no HTTP route that reports checks, lands, or unfreezes.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import { parseEventBody, type ArtifactsEvent } from "./events";
import { gateConfig } from "./do/gate";
import type { ReportInput } from "./gate/gate";
import { errMsg, json, log } from "./lib/util";

export { GateDO } from "./do/gate";

function gate(env: Env) {
  if (!env.GATE) throw new Error("GATE binding missing");
  return env.GATE.get(env.GATE.idFromName(gateConfig(env).canonical));
}

/** Route one envelope; throws to have the delivery retried. */
async function routeGateEvent(env: Env, ev: ArtifactsEvent): Promise<string> {
  if (ev.metadata?.accountId && env.ACCOUNT_ID && ev.metadata.accountId !== env.ACCOUNT_ID) return "other account";
  if (ev.type !== "cf.artifacts.repo.pushed" || ev.source?.namespace !== env.NAMESPACE) return "not a push in this namespace";
  const cfg = gateConfig(env);
  const repo = String(ev.source?.repoName ?? "");
  if (repo !== cfg.canonical && repo !== cfg.intake) return "not a gated repo";
  const p = ev.payload ?? {};
  const r = await gate(env).onPush(repo, { ref: String(p.ref ?? ""), before: String(p.before ?? ""), after: String(p.after ?? "") });
  return r.routed;
}

export class GateEntrypoint extends WorkerEntrypoint<Env> {
  /** Called by the CI orchestrator (never by a sandbox step) with the verdict of one required check. */
  async report(r: ReportInput): Promise<{ accepted: boolean; stale?: boolean; reason?: string }> {
    return gate(this.env).report(r);
  }
}

export default {
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    for (const m of batch.messages) {
      const ev = parseEventBody(m.body);
      if (!ev) {
        m.ack();
        continue;
      }
      try {
        await routeGateEvent(env, ev);
        m.ack();
      } catch (e) {
        log("gate", `event routing failed, retrying: ${errMsg(e)}`);
        m.retry();
      }
    }
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/health") return json({ ok: true, service: "holdout-gate" });
      if (request.method === "GET" && url.pathname === "/gate") return json(await gate(env).status());
      if (request.method === "POST" && url.pathname === "/events" && !env.ARTIFACTS) {
        const ev = parseEventBody(await request.text());
        if (!ev) return json({ error: "not an Artifacts event" }, 400);
        return json({ routed: await routeGateEvent(env, ev) });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      log("gate", `request failed: ${errMsg(e)}`);
      return json({ error: "internal error" }, 500);
    }
  },
};
