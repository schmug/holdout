// Artifacts events -> the control plane. One router for every delivery path:
//
//   POST /events      the emulator's webhook (local)
//   queue()           production: an Artifacts event subscription delivers to a Queue whose consumer
//                     is this Worker (wrangler.production.jsonc); locally the same consumer can be fed
//                     through POST /events?via=queue (tests) with the EVENTS_QUEUE producer binding
//
// Deliveries are at-least-once and may be duplicated, delayed or reordered: RadarDO de-duplicates
// on (namespace, repo, ref, before, after) before routing, and a routing failure "forgets" the key
// so the redelivery is processed. Pushes to `<project>--<attemptId>` go to IntentDO.onPush, pushes
// to a trunk become a `trunk.pushed` event. Receipts (POST /attempts/:id/pushed) and the fallback
// poll reach IntentDO without this router; IntentDO.onPush is idempotent across all paths.
//
// Envelope (docs: queues/event-subscriptions/events-schemas, source "artifacts.repo"):
//   { type: "cf.artifacts.repo.pushed", source: { type, namespace, repoName },
//     payload: { ref, before, after, commits, totalCommitsCount, commitsTruncated },
//     metadata: { accountId, eventSubscriptionId, eventSchemaVersion, eventTimestamp } }
import { intentIdOfAttempt, intentStub, radar, type Env } from "./env";
import { errMsg, log } from "./lib/util";

export interface ArtifactsEvent {
  type?: string;
  source?: { type?: string; namespace?: string; repoName?: string };
  payload?: Record<string, unknown>;
  metadata?: { accountId?: string; eventSubscriptionId?: string; eventSchemaVersion?: number; eventTimestamp?: string };
}

export type EventVia = "webhook" | "queue";

export interface RouteResult {
  ok: boolean;
  duplicate?: boolean;
  routed: "intent" | "trunk" | "none";
  accepted?: boolean;
  reason?: string;
}

/**
 * A Queue message body as an event envelope. Event subscriptions deliver JSON; a test producer may
 * send an object, a JSON string or bytes. Returns null for anything that is not an envelope.
 */
export function parseEventBody(body: unknown): ArtifactsEvent | null {
  let v: unknown = body;
  try {
    if (v instanceof ArrayBuffer) v = new TextDecoder().decode(v);
    else if (ArrayBuffer.isView(v)) v = new TextDecoder().decode(v as Uint8Array);
    if (typeof v === "string") v = JSON.parse(v);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const ev = v as ArtifactsEvent;
  if (typeof ev.type !== "string" || !ev.type.startsWith("cf.artifacts.")) return null;
  if (ev.source !== undefined && (typeof ev.source !== "object" || ev.source === null)) return null;
  return ev;
}

const OID = /^[0-9a-f]{40}$/;

/** Route one envelope (both delivery paths). Throws when routing failed and the delivery should be retried. */
export async function routeEvent(env: Env, ev: ArtifactsEvent, o: { receivedAt: number; via: EventVia }): Promise<RouteResult> {
  // An event from another account (a misrouted subscription) is never routed.
  if (ev.metadata?.accountId && env.ACCOUNT_ID && ev.metadata.accountId !== env.ACCOUNT_ID) {
    return { ok: true, routed: "none", reason: "event from another account" };
  }
  const R = radar(env);
  const { duplicate, key } = await R.ingest(ev);
  if (duplicate) return { ok: true, duplicate: true, routed: "none" };
  const repo = ev.source?.repoName ?? "";
  try {
    if (ev.type === "cf.artifacts.repo.pushed" && ev.source?.namespace === env.NAMESPACE) {
      const sep = repo.indexOf("--");
      const p = ev.payload ?? {};
      const ref = String(p.ref ?? "");
      const before = String(p.before ?? "");
      const after = String(p.after ?? "");
      if (!ref || !OID.test(after)) return { ok: true, routed: "none", reason: "malformed push payload" };
      if (sep > 0 && !repo.endsWith("--oracle")) {
        const attemptId = repo.slice(sep + 2);
        const intentId = intentIdOfAttempt(attemptId);
        if (intentId) {
          if (ev.metadata?.eventTimestamp) await R.noteLatency(Math.max(0, o.receivedAt - Date.parse(ev.metadata.eventTimestamp)));
          const r = await intentStub(env, intentId).onPush({ repo, ref, before, after, eventTs: ev.metadata?.eventTimestamp, receivedAt: o.receivedAt, via: o.via });
          return { ok: true, routed: "intent", accepted: r.accepted, ...(r.reason ? { reason: r.reason } : {}) };
        }
      } else if (sep < 0) {
        await R.publish("trunk.pushed", repo, { ref, before, after, via: o.via });
        return { ok: true, routed: "trunk" };
      }
    }
  } catch (e) {
    // Review fix (kept): dedupe marked this delivery as seen before routing; a failed route must not
    // turn the sender's retry into a "duplicate" (the push would never be evaluated).
    await R.forget(key).catch(() => {});
    throw e;
  }
  return { ok: true, routed: "none" };
}

/** Queue consumer: route each message; ack what is done or unusable, retry what failed. */
export async function consumeEventBatch(batch: MessageBatch<unknown>, env: Env): Promise<{ routed: number; duplicates: number; dropped: number; retried: number }> {
  const out = { routed: 0, duplicates: 0, dropped: 0, retried: 0 };
  for (const msg of batch.messages) {
    const ev = parseEventBody(msg.body);
    if (!ev) {
      out.dropped++;
      log("queue", `dropping a message that is not an Artifacts event (id ${msg.id})`);
      msg.ack(); // a poison message never becomes valid by retrying
      continue;
    }
    try {
      const r = await routeEvent(env, ev, { receivedAt: Date.now(), via: "queue" });
      if (r.duplicate) out.duplicates++;
      else out.routed++;
      msg.ack();
    } catch (e) {
      out.retried++;
      log("queue", `routing ${ev.type} for ${ev.source?.repoName ?? "?"} failed (attempt ${msg.attempts}): ${errMsg(e)}`);
      msg.retry({ delaySeconds: Math.min(60, 2 ** Math.min(msg.attempts, 6)) });
    }
  }
  return out;
}
