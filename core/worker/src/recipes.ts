// Recipe re-derive inside a Dynamic Worker, via core/recipes' runRecipeInWorker(). Kept behind
// one function so the trunk integrator does not depend on that package's exact shape.
import type { Files } from "./eval/checks";

export interface RecipeRun {
  ok: boolean;
  changed: Files;
  deleted: string[];
  renames: { from: string; to: string }[];
  needsReplan?: string;
  error?: string;
  ms: number;
}

export interface RecipeInput {
  recipeSource: string;
  files: Files;
  /** landed renames, oldest first: ctx.symbols.resolve() follows them */
  renames: { from: string; to: string }[];
  /** ctx.intent: attestation passes the object the agent received at claim time */
  intent?: { id: string; title: string; goal?: string; [k: string]: unknown };
  base?: string;
}

let runner: ((loader: WorkerLoader, input: RecipeInput) => Promise<RecipeRun>) | null = null;

export function registerRecipeRunner(f: (loader: WorkerLoader, input: RecipeInput) => Promise<RecipeRun>): void {
  runner = f;
}

export async function runRecipe(loader: WorkerLoader, input: RecipeInput): Promise<RecipeRun> {
  if (!runner) return { ok: false, changed: {}, deleted: [], renames: [], error: "recipe runner not available (core/recipes not integrated yet)", ms: 0 };
  return runner(loader, input);
}

export function applyRecipe(files: Files, run: RecipeRun): Files {
  const out: Files = { ...files };
  for (const p of run.deleted) delete out[p];
  for (const [p, s] of Object.entries(run.changed)) out[p] = s;
  return out;
}
