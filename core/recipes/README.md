# @holdout/recipes

The `holdout:edit` helper, the recipe runners (Node for agents, Dynamic Worker for re-derive) and
`performAttempt()` for scripted agents. A recipe is an ES module that expresses a change as a
**typed edit plan over stable symbol ids** (`path#exportName`) rather than a textual diff, so the
platform can re-derive it on a moving trunk (see `../../rederive-exp/FINDINGS.md`: re-derive raised the landed
share from 63% to 85–94%, rescuing 67% of failed merges, 87% with symbol tracking, which was worth +9 pp).

```js
import { edit, NeedsReplan } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#formatCurrency"] };
export default async function apply(files, ctx) {           // files: Record<path,string> (no .holdout/)
  const e = edit(files, ctx);                                // ctx: { symbols.resolve(id), intent, base }
  e.renameExport("src/money.js#formatCurrency", "formatMoney");
  e.setConst("src/pricing.js#DEFAULT_RATE", 0.075, { expectOld: 0.07 });
  return e.result();                                         // { changed, deleted, renames, alreadyApplied? }
}
```

Deterministic by contract: no `Date`, `Math.random` or network. Every symbol-addressed op first maps
its id through `ctx.symbols.resolve(id)` (identity when absent), so a recipe authored on an old base
follows renames that landed since. A missing target or a failed `expectOld` throws `NeedsReplan`
(a real disagreement goes to the planner, never a guess). An op whose effect is already present is a
no-op, and a result made only of such no-ops reports `alreadyApplied: true`.

## Build

```sh
npm run build        # esbuild bundles src/edit-lib.mjs (+ acorn) -> dist/edit-lib.bundle.mjs
                     #   and dist/edit-lib.source.mjs (the bundle as a string, for Dynamic Workers)
```

`dist/` is committed so the worker package can import the runner without a build step. `npm test`
and `npm run test:workerd` rebuild it when the inputs change (`build.mjs --check`).

## API

### `holdout:edit` — `src/edit-lib.mjs` (shipped as `dist/edit-lib.bundle.mjs`)

`edit(files, ctx)` returns an editor (chainable). All symbol ids are resolved through `ctx.symbols`.

| op | effect |
|---|---|
| `renameExport(id, newName)` | definition + module-local refs; named import specifiers (aliases kept) and their refs in importing modules; namespace member accesses (`ns.x`); re-exports through barrels, transitively. Records each rename in `renames`. |
| `setConst(id, value, {expectOld})` | replace an exported literal constant (number/string/bool/null/array/object). `expectOld` is a compare-and-swap precondition. |
| `addToModule(path, source, {after?})` | append top-level code (imports in `source` are merged); `after` is an export name or symbol id to insert after. |
| `replaceInFunction(id, from, to, {expectCount?})` | textual replace inside one function's range. |
| `replaceText(path, from, to, {expectCount?})` | textual replace anywhere in a file. |
| `addParam(id, paramSource)` | append a parameter (`"opts = {}"`) to a function. |
| `insertImport(path, names, from)` | ensure `import { names } from <from>`; `names` may be symbol ids (then `from` is derived and follows renames). |
| `createFile(path, source, {overwrite?})` / `deleteFile(path)` | create / delete a file. |
| `resolve/has/nameOf/pathOf/read/paths/files` | queries (all resolve through `ctx.symbols`). |
| `result()` | `{ changed: Record<path,string>, deleted: string[], renames: {from,to}[], alreadyApplied?, ops }`. |

Also exported: `NeedsReplan` (class, with `.reason`), `isNeedsReplan`, `makeContext`, `makeResolver`,
`normalizeResult`, `parseSymbolId`, `symbolId`, `serializeLiteral`, `resolveSpecifier`,
`relativeSpecifier`, `normalizePath`, `isValidIdentifier`. `.holdout/` and `.git/` paths are reserved.

### Node runner — `src/run-node.mjs`

`runRecipeNode({ recipeSource, files, ctx })` → `{ ok, changed, deleted, renames, alreadyApplied?, ms }`
or `{ ok:false, needsReplan | error, changed:{}, deleted:[], renames:[], ms }`. Loads the recipe with
`holdout:edit` rewritten to the bundle (via a `data:` URL; no temp files). Node offers no sandbox — it is
the agent-side runner; the platform replays recipes only in Dynamic Workers.

### Dynamic Worker runner — `src/runner.ts`

`runRecipeInWorker(loader, { recipeSource, files, symbols?, intent?, base?, timeoutMs?, cpuMs? })` →
`{ ok, changed, deleted, renames, alreadyApplied?, needsReplan?, error?, phase?, ms, cacheId }`. Runs the
recipe inside a Dynamic Worker (`env.LOADER`) with `globalOutbound:null` (so `fetch`/`connect` throw),
`env:{}`, `Math.random` disabled, `limits.cpuMs` (production), and a parent-side wall-clock deadline.
`files`/`symbols`/`intent`/`base` travel in the request body; the isolate id is a content hash of the
**code only** (`recipeCacheId`), so `LOADER.get(id)` reuses a warm isolate for the same recipe on any
tree (Worker Loader caches by id only). Produces byte-identical results to `runRecipeNode`.

### Scripted-agent attempt — `src/perform-attempt.mjs`

`performAttempt({ remote, token, base, intent, recipePath|recipeSource, postPath?, agent:{agentId,
model,keyId}, attemptId, recipeKind, summary, workdir, gitEnv, symbols? })` →
`{ commit, recipeHash, ms, base, changed, deleted, renames, dir }`. Clones the fork, snapshots the
text files (excluding `.holdout/` and binaries), runs the recipe with `runRecipeNode`, applies the
result, writes `.holdout/{recipe.mjs, post.test.js?, meta.json}`, commits with trailers `Intent-Id`,
`Attempt-Id`, `Agent-Id`, `Model`, `Key-Id`, and pushes to `live`. The token is passed only via the
git environment (`GIT_CONFIG_COUNT`/`http.extraHeader`) — never in a URL, a config file or an error
message. Throws `AttemptError` with `code` in `NEEDS_REPLAN | RECIPE_ERROR | NO_CHANGE | GIT | INPUT`.

## Test

```sh
npm test             # node --test: edit-lib (source + bundle), run-node, performAttempt (vs the emulator)
npm run test:workerd # the Dynamic Worker runner inside workerd (wrangler :8815); parity, isolation, caching
npm run typecheck    # tsc on src/runner.ts and the test worker
```
