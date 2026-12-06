// Registers the re-derive runner backed by core/recipes' runRecipeInWorker: the recipe module
// (.holdout/recipe.mjs) runs in a Dynamic Worker with the bundled holdout:edit helper, no network, no
// bindings; ctx.symbols.resolve() follows the renames the ledger recorded for landed commits.
import { runRecipeInWorker } from "../../recipes/src/runner.ts";
import { registerRecipeRunner, type RecipeRun } from "./recipes";

registerRecipeRunner(async (loader, input): Promise<RecipeRun> => {
  const symbols: Record<string, string | null> = {};
  for (const r of input.renames) symbols[r.from] = r.to === "" ? null : r.to;
  const r = await runRecipeInWorker(loader as unknown as Parameters<typeof runRecipeInWorker>[0], {
    recipeSource: input.recipeSource,
    files: input.files,
    symbols,
    intent: input.intent ?? null,
    base: input.base ?? null,
  });
  return {
    ok: r.ok,
    changed: r.changed,
    deleted: r.deleted,
    renames: r.renames.map((x) => ({ from: x.from, to: x.to ?? "" })),
    ...(r.needsReplan ? { needsReplan: r.needsReplan } : {}),
    ...(r.error ? { error: r.error } : {}),
    ms: r.ms,
  };
});
