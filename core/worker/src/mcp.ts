// Minimal MCP server (Streamable HTTP transport, JSON responses) so tool-using agents can drive
// holdout without a custom client: list_intents, claim_intent, report_push, attempt_status, why,
// and the issue tools (docs/issues.md): create_issue, list_issues, get_issue, claim_issue,
// close_issue, comment_issue. The issue tools act as `agentId` (or X-Agent-Id); with neither,
// the caller is the operator, as on the REST routes. Promotion is not an MCP tool (operator, REST).
//
//   POST /mcp  {"jsonrpc":"2.0","id":1,"method":"tools/list"}
//
// Spike limits: no sessions, no SSE streaming, no auth (localhost only, like the rest of the API).
import type { Env } from "./env";
import { intentStub, intentIdOfAttempt, ledger, trunk } from "./env";
import { claimIssue, closeIssue, commentIssue, createIssue, getIssue, listIssues, reopenIssue, type Caller } from "./issues";
import { HttpError } from "./lib/util";

const PROTOCOL = "2025-06-18";

const TOOLS = [
  {
    name: "list_intents",
    description: "List intents of a project. Returns id, title, status, round and free attempt slots. Hidden holdout tests are never included.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, status: { type: "string", enum: ["open", "landing", "awaiting-review", "live", "verified", "needs-replan"] } }, required: ["project"] },
  },
  {
    name: "claim_intent",
    description: "Claim an attempt slot on an open intent. Returns a fork remote, a 15-minute write token scoped to that fork, the base commit and the intent's visible tests. Push your change to branch `live` of the fork; evaluation starts on push.",
    inputSchema: { type: "object", properties: { intentId: { type: "string" }, agentId: { type: "string" }, model: { type: "string" }, keyId: { type: "string" } }, required: ["intentId", "agentId", "model", "keyId"] },
  },
  {
    name: "report_push",
    description: "Report that you pushed your change to branch `live` of your attempt fork (a push receipt). The platform verifies the commit against the fork's refs before evaluating; it never trusts the claim alone. Call it right after `git push`.",
    inputSchema: { type: "object", properties: { attemptId: { type: "string" }, attemptSecret: { type: "string" }, commit: { type: "string", pattern: "^[0-9a-f]{40}$" } }, required: ["attemptId", "attemptSecret", "commit"] },
  },
  {
    name: "attempt_status",
    description: "Status and feedback of an attempt: visible test failures in full; hidden holdouts as a single bit (passed/rejected).",
    inputSchema: { type: "object", properties: { attemptId: { type: "string" }, attemptSecret: { type: "string" } }, required: ["attemptId", "attemptSecret"] },
  },
  {
    name: "why",
    description: "Provenance of one line on the trunk: the commit, intent, agent, model, recipe hash and evidence summary that put it there.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, path: { type: "string" }, line: { type: "integer", minimum: 1 }, ref: { type: "string", enum: ["live", "verified"] } }, required: ["project", "path", "line"] },
  },
  {
    name: "create_issue",
    description: "File an issue (a non-executable work item). Give `body` as markdown, or the prompt shape: task, pointers (path:line), constraints, acceptance, outOfScope.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string" }, title: { type: "string" }, agentId: { type: "string" }, body: { type: "string" }, task: { type: "string" },
        pointers: { type: "array", items: { type: "string" } }, constraints: { type: "array", items: { type: "string" } },
        acceptance: { type: "array", items: { type: "string" } }, outOfScope: { type: "array", items: { type: "string" } }, labels: { type: "array", items: { type: "string" } },
      },
      required: ["project", "title"],
    },
  },
  {
    name: "list_issues",
    description: "List issues of a project, optionally by status and label.",
    inputSchema: { type: "object", properties: { project: { type: "string" }, status: { type: "string", enum: ["open", "claimed", "closed"] }, label: { type: "string" } }, required: ["project"] },
  },
  {
    name: "get_issue",
    description: "One issue with its event log (created, claimed, commented, claim.expired, promoted, closed, reopened).",
    inputSchema: { type: "object", properties: { issueId: { type: "string" } }, required: ["issueId"] },
  },
  {
    name: "claim_issue",
    description: "Claim an issue. Atomic: fails (409) when someone else holds it. The claim lapses after ttlMinutes (default 30) without a re-claim or a comment by you.",
    inputSchema: { type: "object", properties: { issueId: { type: "string" }, agentId: { type: "string" }, ttlMinutes: { type: "number", exclusiveMinimum: 0 } }, required: ["issueId", "agentId"] },
  },
  {
    name: "close_issue",
    description: "Close an issue you claimed or filed, with a reason and optionally the commit or intent that resolved it.",
    inputSchema: { type: "object", properties: { issueId: { type: "string" }, agentId: { type: "string" }, reason: { type: "string" }, commit: { type: "string", pattern: "^[0-9a-f]{40}$" }, intentId: { type: "string" } }, required: ["issueId", "agentId", "reason"] },
  },
  {
    name: "reopen_issue",
    description: "Reopen a closed issue you filed, with a reason. It goes back to open, unclaimed.",
    inputSchema: { type: "object", properties: { issueId: { type: "string" }, agentId: { type: "string" }, reason: { type: "string" } }, required: ["issueId", "agentId", "reason"] },
  },
  {
    name: "comment_issue",
    description: "Comment on an issue. A comment by the claim holder extends the claim.",
    inputSchema: { type: "object", properties: { issueId: { type: "string" }, agentId: { type: "string" }, body: { type: "string" } }, required: ["issueId", "agentId", "body"] },
  },
];

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: RpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: RpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function callTool(env: Env, name: string, args: Record<string, unknown>, headerAgent: string | null): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean; structuredContent?: unknown }> {
  const out = (value: unknown, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], structuredContent: value, ...(isError ? { isError } : {}) });
  switch (name) {
    case "list_intents": {
      const list = await ledger(env).intents(String(args.project ?? ""), args.status ? String(args.status) : undefined);
      return out({ intents: list.map((i) => ({ id: i.id, key: i.key, title: i.title, status: i.status, round: (i.summary as { round?: number }).round, slots: (i.summary as { slots?: unknown }).slots })) });
    }
    case "claim_intent": {
      const r = await intentStub(env, String(args.intentId ?? "")).claim({ agentId: String(args.agentId ?? ""), model: String(args.model ?? ""), keyId: String(args.keyId ?? "") });
      return out(r.body, r.status !== 200);
    }
    case "report_push": {
      const attemptId = String(args.attemptId ?? "");
      const intentId = intentIdOfAttempt(attemptId);
      if (!intentId) return out({ error: "unknown attempt" }, true);
      const r = await intentStub(env, intentId).onReceipt({ attemptId, commit: String(args.commit ?? ""), secret: args.attemptSecret ? String(args.attemptSecret) : null });
      return out(r.body, r.status >= 400);
    }
    case "attempt_status": {
      const attemptId = String(args.attemptId ?? "");
      const intentId = intentIdOfAttempt(attemptId);
      if (!intentId) return out({ error: "unknown attempt" }, true);
      const r = await intentStub(env, intentId).attempt(attemptId, 0, args.attemptSecret ? String(args.attemptSecret) : null);
      return out(r.body, r.status !== 200);
    }
    case "why": {
      const r = await trunk(env, String(args.project ?? "")).why({ path: String(args.path ?? ""), line: Number(args.line), ref: args.ref ? String(args.ref) : "verified" });
      return out(r.body, r.status !== 200);
    }
    case "create_issue":
    case "list_issues":
    case "get_issue":
    case "claim_issue":
    case "close_issue":
    case "reopen_issue":
    case "comment_issue": {
      const agent = typeof args.agentId === "string" && args.agentId ? args.agentId : headerAgent;
      const caller: Caller = agent ? { actor: agent, operator: false } : { actor: "operator", operator: true };
      const id = String(args.issueId ?? "");
      try {
        const r =
          name === "create_issue" ? await createIssue(env, caller, { ...args, agentId: undefined, promote: undefined })
          : name === "list_issues" ? await listIssues(env, { project: String(args.project ?? ""), status: args.status ? String(args.status) : undefined, label: args.label ? String(args.label) : undefined })
          : name === "get_issue" ? await getIssue(env, id)
          : name === "claim_issue" ? await claimIssue(env, caller, id, args)
          : name === "close_issue" ? await closeIssue(env, caller, id, args)
          : name === "reopen_issue" ? await reopenIssue(env, caller, id, args)
          : await commentIssue(env, caller, id, args);
        return out(r.body, r.status >= 400);
      } catch (e) {
        if (e instanceof HttpError) return out({ error: e.message, status: e.status }, true);
        throw e;
      }
    }
    default:
      return out({ error: `unknown tool ${name}` }, true);
  }
}

async function handleOne(env: Env, msg: RpcRequest, headerAgent: string | null): Promise<unknown | null> {
  const isNotification = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case "initialize":
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "holdout", version: "0.1.0" },
        instructions: "Claim an intent, push your change to branch live of your fork, call report_push with the commit, then poll attempt_status. Hidden holdouts decide; you only learn whether they passed.",
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        return rpcResult(msg.id, await callTool(env, name, args, headerAgent));
      } catch (e) {
        return rpcResult(msg.id, { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
      }
    }
    default:
      return isNotification ? null : rpcError(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

export async function handleMcp(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  if (request.method === "GET") return new Response("SSE streams are not supported by this MCP endpoint; POST JSON-RPC instead.", { status: 405, headers: { allow: "POST" } });
  if (request.method === "DELETE") return new Response(null, { status: 204 });
  if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, "parse error"), { status: 400 });
  }
  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as RpcRequest[];
  const headerAgent = request.headers.get("x-agent-id");
  const results = (await Promise.all(msgs.map((m) => handleOne(env, m, headerAgent)))).filter((r) => r !== null);
  if (results.length === 0) return new Response(null, { status: 202 });
  return Response.json(batch ? results : results[0], { headers: { "mcp-protocol-version": PROTOCOL } });
}
