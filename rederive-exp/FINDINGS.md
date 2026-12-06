# Findings: re-derive vs textual merge

Date: 2026-10-03. Reproduce with `npm run experiment` (5 min 43 s on 2 cores). Every table, with 95% bootstrap CIs, is in `results/tables.md`; raw data in `results/` (JSON, CSV). Charts: `results/landed_share.png` (main), `results/outcomes.png`, `results/noise.png`, `results/cost.png`.

## Headline

Of 3,000 changes written in parallel against the same base:

- **Textual 3-way merge landed 63.3%** [61.9, 64.7]. 31.4% hit textual conflicts; 5.3% merged cleanly but failed tests.
- **Merge, then re-derive on failure landed 84.8%** [83.4, 86.3] with name-addressed recipes, and **93.9%** [93.0, 94.8] when recipe targets follow landed renames (symbol tracking). Always re-deriving lands the same share.
- **No re-derived change failed tests.** 6.1% were correctly refused and sent to re-plan: 113 concurrent changes to the same value, 56 rename-vs-rename, 14 changed shapes.

This is the best case for re-derive: deterministic codemods. LLM-like replays are covered below.

## Design

- **Codebase:** a generated ESM project, 15 or 35 modules (~750 / ~2,240 LOC), with a node:test suite covering 70% of functions.
- **Recipes:** 10 codemod types (recast + @babel/parser). They find targets by name, check old values before overwriting, and fail cleanly with "needs re-plan" when the target is gone. Recipes that change behaviour recompute only the test values their edit affects.
- **Workload:** K ∈ {5, 10, 20, 40} changes from one base; low-overlap vs hot-spot recipe mixes; 2 codebase sizes; 10 seeds; 160 runs; one shared random integration order per run.
- **Strategies:**
  - A: `git merge-tree` plus tests.
  - B: A, then re-derive on failure.
  - B+sym: B with targets following landed renames.
  - C: always re-derive.
  - B-noisy: 30% LLM-like replays, with and without a postcondition gate.
- **Oracle:** each merge landing's behaviour is compared with the recipe re-derived on the same trunk, to find green-but-wrong merges.
- **Test runs:** in-process via `vm.SourceTextModule`; real `node --test` agreed on 30 of 30 sampled trees.

## Results

| Strategy | Landed | Silent semantic deviation | Textual conflict | Semantic conflict | Needs re-plan | Still failing |
|---|---|---|---|---|---|---|
| A textual 3-way merge | 63.3% | 0.03% | 31.4% | 5.3% | 0% | 0% |
| B merge, re-derive on failure | 84.8% | 0.03% | 0% | 0% | 15.2% | 0% |
| B+sym with symbol tracking | 93.9% | 0.03% | 0% | 0% | 6.1% | 0% |
| C always re-derive | 84.8% | 0.00% | 0% | 0% | 15.2% | 0% |
| B-noisy LLM-like replays (q=0.3) | 89.7% | 4.17% | 0% | 0% | 5.9% | 4.4% |
| B-noisy + postcondition gate | 85.3% | 0.00% | 0% | 0% | 5.5% | 4.3% |

- **Rescue rate (with symbol tracking):** re-derive landed 85.0% of 1,220 textual conflicts and 100% of 167 clean-merge-but-red-test conflicts. Name-addressed only: 65.2% / 79.4%. 331 of the 455 name-addressed re-plans were targets someone else had renamed.
- **By setting:** the gain over textual merge ranges from +2 pp (medium codebase, low overlap, K=5) to +52.8 pp (small codebase, hot spot, K=40). Hot spots are where re-derive matters.
- **Test-only conflicts:** 28% of textual conflicts touched only test files; re-derive landed all of them.
- **Silent conflicts:** tests caught 159 broken clean merges. The oracle found 1 green-but-wrong merge, which postconditions also flagged. At 30% test coverage, silent cases rose from 1 to 4 of 1,200.
- **LLM-like replays:** 4.17% of all changes landed silently wrong. Tests caught 0 of 172 drifted replays, because each replay rewrote its own tests; they caught 75% of incomplete replays. Postconditions written at authoring time cut silent errors to 0%, with 123 true catches and 25 false rejects.
- **Cost:** a replay takes a median 4 ms vs 8 ms for a git merge. With real `node --test` (~1 s per run), every strategy costs ~1.0–1.1 s per landed change, so test time dominates.

## Outside numbers (verified)

- Merge-Bench: the best LLMs resolve under 60% of real conflict hunks.
- AgenticFlict: 27.67% of agent PRs conflicted; the low-overlap runs here span 2–31%.
- Ouyang et al., 2024: ChatGPT code output varies across identical requests, even at temperature 0.
- Google's *Software Engineering at Google*, ch. 22: tool-made large-scale changes are regenerated on conflict, not hand-merged.

## Limitations

- Synthetic, pure-function JavaScript.
- Perfect, hand-written codemods (the best case for replay).
- Test values are snapshots, and the oracle treats the recipe as the spec.
- Conflicting goals on separate symbols aren't modelled.
- Plain git merge; a structured merge tool would cut textual conflicts, but not semantic ones.
- Serial integration only; timings are in-process; the noise model is crude.

## Recommendations for Holdout

**Recipe format**

- A typed edit plan over stable symbol IDs (worth +9.1 pp over name lookup).
- Old-value checks, and treating an identical already-landed change as done.
- Executable postconditions written when the change is authored, not when it is replayed.
- Derived files (test values, snapshots, lockfiles) recomputed, never edited.
- Store a codemod first, then the tool-call log plus model settings; a fresh agent re-plan is the last resort.

**Conflict policy**

- Deterministic recipe: always re-derive.
- LLM recipe: merge first; accept only if tests *and* postconditions pass; replay only on failure (0.46 vs 1.0 replays per change).
- Send same-value and rename-vs-rename conflicts to the planner: they are real disagreements, not merge mechanics.
- Never land a replay on its own tests alone.
