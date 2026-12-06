# rederive-exp: does re-running a change's recipe rescue what textual merge breaks?

Holdout's bet: when an agent's change collides with a moving trunk, don't hand-merge the
diff, **re-derive** it by re-running the change's recipe (the program that produced it)
against the new trunk. This experiment measures how often that rescues changes that a
textual 3-way merge breaks, either loudly (textual conflict) or quietly (clean merge, red
tests), and how often a merge is silently wrong even with green tests.

Results: **[`results/tables.md`](results/tables.md)** (every table with 95% CIs, regenerated
by `npm run analyze`) and the charts in `results/` (`landed_share.png`, `outcomes.png`,
`cost.png`, `noise.png`). Raw rows: `results/integrations.csv`.

## Run it

```bash
npm install          # recast + @babel/parser (only dependencies)
npm run experiment   # sweep (160 runs) + coverage sweep (40) + node --test cross-check + analysis, ~5.5 min on 2 cores
```

Needs Node >= 22, git >= 2.38 (`merge-tree --write-tree`), Python 3 with numpy, pandas
and matplotlib (`pip install --break-system-packages numpy pandas matplotlib`).

| Command | What it does |
| --- | --- |
| `npm run smoke` | 8-run sweep + validation + analysis into `results-smoke/` (~20 s) |
| `npm run sweep` | full sweep from `configs/default.json` into `results/` |
| `npm run sweep:coverage` | sensitivity sweep (`configs/coverage.json`: 30% test coverage, K=20/40, seeds 0-4) into `results/coverage/` |
| `npm run validate` | re-runs a sample of evaluated trees with real `node --test`, compares verdicts |
| `npm run analyze` | CIs, tables and charts from `results/` |

Flags for `src/run.mjs`: `--config <file> --out <dir> --workers <n> --seeds <n>`.
Every random choice is seeded from (size, mix, K, seed): reruns reproduce the outcome
columns exactly; only the timing columns vary.

All experiment git repositories live under `.work/` with an isolated config
(`.gitcfg/gitconfig`: no signing, `gc.auto=0`) and are deleted after each run.

## How it works

```
generator ──> base tree (src/*.js + test/*.test.js, node:test)
                │
sampler ──────> K recipes, all authored against the SAME base commit
                │   each recipe applied to base = the change's commit (must be green)
                ▼
integrate ───> one random order, every strategy:
                 A     git merge-tree (cherry-pick semantics) + tests
                 B     A, and on textual conflict or red tests: replay the recipe on trunk
                 Bsym  B, recipe targets resolved through renames that landed (symbol identity)
                 C     always replay (never merge); Csym with symbol tracking
                 Bnoisy      Bsym with LLM-like replays (30% plausible-but-wrong)
                 BnoisyPost  Bnoisy gated by recipe postconditions
                ▼
oracle ──────> every merge landing is compared, by behavioural fingerprint over all exports,
               with the recipe re-derived on the same trunk -> silent semantic conflicts
```

| File | Role |
| --- | --- |
| `src/generator.mjs` | synthetic ESM codebase (DAG of modules, constants, functions, describe/report functions) and a partial-coverage `node:test` suite whose expectations are computed by running the code |
| `src/recipes.mjs` | 10 recipe types as recast/@babel codemods; name-addressed, compare-and-swap preconditions, fail clean with `needs-replan`; workload sampler (low-overlap vs hot-spot) |
| `src/integrate.mjs` | one run: authoring, strategies, oracle, content-addressed caches, cost attribution |
| `src/gitstore.mjs` | loose-object writer/reader around a real bare repo; textual merge = `git merge-tree --write-tree --merge-base` |
| `src/evaluator*.mjs` | runs test files / probes in-process with `vm.SourceTextModule` (real V8 module semantics) inside a recycled worker thread |
| `src/noise.mjs`, `src/postcheck.mjs` | LLM-like replay perturbations; recipe postconditions |
| `src/run.mjs`, `src/worker.mjs` | config expansion and process pool |
| `src/validate.mjs` | cross-check of the in-process verdicts against real `node --test` |
| `analysis/analyze.py` | bootstrap CIs, tables (`results/tables.md`), charts (`results/*.png`) |

## Outputs (`results/`)

| File | Content |
| --- | --- |
| `integrations.csv` | one row per (run, strategy, change): outcome, merge/replay/test verdicts, oracle, postcheck, noise variant, cost in ms, reason |
| `runs.json` | per run: base codebase stats, authoring stats, the K recipes (type + params), integration order, per-strategy final trunk |
| `cells.csv` | per (size, mix, K) cell: mean correct-landed share with 95% CI per strategy, paired lifts |
| `summary.json`, `tables.md` | all aggregate results (headline, rescue rates, per-cell lifts, semantic conflicts, conflict locations, re-plan reasons, per recipe type, cost, noisy replays, coverage sensitivity, integrity checks), machine-readable and as markdown |
| `coverage/` | raw output of the coverage-sensitivity sweep |
| `landed_share.png`, `outcomes.png`, `cost.png`, `noise.png` | charts |
| `validation.json` | vm backend vs `node --test`, per tree |
| `meta.json` | config, versions, wall time |
