// Intent creation (POST /intents and issue promotion, docs/issues.md). Operator-only at both callers.
import { intentStub, ledger, trunk, type Env } from "./env";
import { HttpError, randomHex, type Reply } from "./lib/util";

export interface IntentInput {
  project?: string; key?: string; title?: string; goal?: string; scope?: unknown;
  budget?: Record<string, number>; visibleTests?: Record<string, string>; hiddenTests?: Record<string, string>;
  supersedes?: unknown; risk?: unknown;
  /** test hooks (hardening e2e): fault point -> count; ignored when the real Artifacts binding is present */
  faults?: Record<string, number>;
}

/** Validates, hands hidden tests to TrunkDO, creates the IntentDO. The reply is {intentId}: no hidden-test detail. */
export async function createIntent(env: Env, body: IntentInput): Promise<Reply> {
  const project = String(body.project ?? "");
  if (!(await trunk(env, project).state())) throw new HttpError(404, `unknown project ${project}`);
  if (!body.title) throw new HttpError(400, "title is required");
  for (const [k, m] of [["visibleTests", body.visibleTests], ["hiddenTests", body.hiddenTests]] as const) {
    if (m !== undefined && (typeof m !== "object" || Object.values(m).some((v) => typeof v !== "string"))) throw new HttpError(400, `${k} must map path -> source`);
  }
  if (body.risk !== undefined && !["low", "normal", "high"].includes(body.risk as string)) throw new HttpError(400, "risk: low, normal or high");
  // supersedes: the earlier intents (keys or ids, in this project) whose contracts this intent
  // may break. Declared by the operator who files the intent, i.e. human-approved.
  const refs = body.supersedes === undefined ? [] : Array.isArray(body.supersedes) ? body.supersedes : [body.supersedes];
  if (refs.some((r) => typeof r !== "string" || !r)) throw new HttpError(400, "supersedes: a list of intent keys or ids");
  const supersedes: string[] = [];
  if (refs.length) {
    const known = await ledger(env).intents(project);
    for (const ref of refs as string[]) {
      const hit = known.filter((i) => i.id === ref || i.key === ref).map((i) => i.id);
      if (!hit.length) throw new HttpError(400, `supersedes: unknown intent ${ref} in project ${project}`);
      supersedes.push(...hit);
    }
  }
  const hidden = body.hiddenTests ?? {};
  for (let i = 0; i < 5; i++) {
    const intentId = `int_${randomHex(3)}`;
    const stub = intentStub(env, intentId);
    if (await stub.info()) continue;
    if (Object.keys(hidden).length) await trunk(env, project).addHiddenTests(intentId, hidden);
    return stub.create({
      intentId, project, key: body.key ?? null, title: body.title, goal: body.goal, scope: body.scope,
      budget: body.budget, visibleTests: body.visibleTests ?? {}, hiddenCount: Object.keys(hidden).length,
      risk: (body.risk as "low" | "normal" | "high" | undefined) ?? "normal", supersedes: [...new Set(supersedes)], supersedesRefs: refs as string[],
      faults: body.faults ?? null,
    });
  }
  throw new HttpError(500, "could not allocate an intent id");
}
