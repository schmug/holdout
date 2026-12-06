// Recipe attestation (REVIEW #12): at evaluation time the platform replays the attempt's recipe on
// the attempt's base inside a Dynamic Worker and compares the result with the pushed tree
// (.holdout/ excluded). A codemod whose replay does not reproduce what was pushed (and judged) is
// untrusted for re-derive: it is re-raced on conflict, like a manual change, and the agent's trust
// drops. The attempt may still win on its evidence. Renames recorded in the ledger come only from
// an attested replay, verified against the trees (REVIEW #11), never from .holdout/meta.json.
import { applyRecipe, runRecipe, type RecipeInput, type RecipeRun } from "../recipes";
import { withoutHoldout, type Files } from "./checks";
import { verifyRenames, type Rename } from "./policy";

export type AttestationStatus = "match" | "mismatch" | "error" | "not-replayable" | "none";

export interface Attestation {
  status: AttestationStatus;
  kind: string | null;
  /** paths where the replay differs from the pushed tree (at most 20) */
  differs?: string[];
  /** replay failure (NeedsReplan or error), clipped */
  error?: string;
  /** renames from the replay, verified against base -> pushed tree (only when status is match) */
  renames: Rename[];
  rejectedRenames?: number;
  /** landed renames the replay followed (renames at or before the attempt's base) */
  symbols: number;
  ms: number;
}

/** Can the trunk replay this winner's recipe on a newer tree (re-derive)? */
export function replayable(w: { recipe: { kind: string } | null; evidence?: { attestation?: { status?: string } | null } | null }): boolean {
  return !!w.recipe && w.recipe.kind === "codemod" && w.evidence?.attestation?.status === "match";
}

export async function attestRecipe(
  loader: WorkerLoader,
  o: { recipe: { source: string; kind: string } | null; base: Files; pushed: Files; intent: { id: string; title: string; [k: string]: unknown }; baseCommit: string; symbols: { from: string; to: string }[] },
  /** test seam: the replay runner (default: a Dynamic Worker via core/recipes) */
  runner: (loader: WorkerLoader, input: RecipeInput) => Promise<RecipeRun> = runRecipe,
): Promise<Attestation> {
  const t0 = Date.now();
  const kind = o.recipe?.kind ?? null;
  if (!o.recipe || !o.recipe.source || kind === "manual") return { status: "none", kind, renames: [], symbols: 0, ms: 0 };
  const base = withoutHoldout(o.base);
  const pushed = withoutHoldout(o.pushed);
  const run = await runner(loader, { recipeSource: o.recipe.source, files: base, renames: o.symbols, intent: o.intent, base: o.baseCommit });
  const ms = Date.now() - t0;
  const failed = (error: string): Attestation => ({ status: kind === "llm" ? "not-replayable" : "error", kind, error: error.slice(0, 300), renames: [], symbols: o.symbols.length, ms });
  if (!run.ok) return failed(run.needsReplan ? `needs re-plan: ${run.needsReplan}` : `replay failed: ${run.error ?? "unknown error"}`);
  // Everything the replay produced counts, reserved paths included: a replay that writes .holdout/
  // cannot match a pushed tree compared without .holdout/.
  const expected = applyRecipe(base, run);
  const differs: string[] = [];
  for (const p of new Set([...Object.keys(expected), ...Object.keys(pushed)])) if (expected[p] !== pushed[p]) differs.push(p);
  differs.sort();
  if (differs.length) return { status: kind === "llm" ? "not-replayable" : "mismatch", kind, differs: differs.slice(0, 20), renames: [], symbols: o.symbols.length, ms };
  const v = verifyRenames(base, pushed, run.renames);
  return { status: "match", kind, renames: v.verified, ...(v.rejected.length ? { rejectedRenames: v.rejected.length } : {}), symbols: o.symbols.length, ms };
}
