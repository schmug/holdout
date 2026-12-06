# Holdout integration simulator

A seeded discrete-event simulator that compares code-integration strategies when many AI
coding agents change one codebase at once. Its question: which design keeps up as you go from
10 to 100,000 agents, and with which parameters. The findings write-up (FINDINGS.md) was handed
back with this spike; every number in it comes from `results/`, and `results/parameters.csv`
lists each parameter with its source or ASSUMED status.

```bash
pip install --break-system-packages numpy matplotlib   # matplotlib for charts; the core is stdlib
python3 run.py              # all results + charts: ~3 min on 2 cores (475 simulations)
python3 run.py --quick      # 1 seed, short horizons: ~1 min smoke test (writes results_quick/)
python3 tests/test_sanity.py   # determinism, Little's law, capacity bounds (~5 s)
```

Python 3.13; no other dependencies. Everything is seeded and reproducible across processes.
`run.py` uses a process pool (`--jobs N`, default min(cpus, 4)) and leaves no processes behind.

## What is simulated

**Codebase.** F files (default 20,000) in 25-file modules. Module and in-module file popularity
are both Zipf(1), so 16% of files take 80% of edits and the hottest file is touched by 11% of
changes. A task picks a home module and touches k files (lognormal, median 3, as measured for
agentic PRs). Each extra file comes from another module with p = 0.2, which keeps the median at
one directory.

**Agents.** N agents in a closed loop: claim a task, fork or fetch, work (lognormal, median
15 min), submit, then wait until the change lands before claiming again (holdout: until it lands
on `live`). Bounced changes come back for rework. A human replan is counted when an agent
fails to resolve a textual conflict (p = 0.2) or a change bounces more than 5 times.

**Conflicts** (calibrated; see `holdoutsim/calibrate.py` and `results/calibration.json`):
- *Textual:* every (file, earlier change that touched it since my base) pair conflicts with
  h = 0.3. Draws are deterministic per pair of revisions, so a rebuilt speculative chain asks
  the same question and gets the same answer.
- *Semantic* (merges clean, tests fail): q depends on whether the pair shares a file, only a
  module, or nothing. A 15% minority of "fragile" changes carries most of the risk. That is
  what reproduces Uber's curve: 10% of changes break main at 1 h stale, 20% at 10 h. A hit
  names a specific partner change, and the change fails every test whose state contains that
  partner.
- *Intrinsic:* 10% of changes fail full CI even after the agent's own checks. Fast checks
  catch 60% of those. CI runs are spuriously red 3% of the time.

**CI.** A shared pool of sandboxes (default 1,000). Full suite lognormal, median 10 min;
fast checks 2 min.

**Cloudflare Artifacts.** Token buckets enforce 2,000 git requests / 10 s per repo and 2,000
control-plane requests / 10 s per namespace. Fetch and push cost 2 git requests each; a Holdout
attempt costs 3 control-plane requests (fork + token + delete).

## Strategies

| key | strategy | mechanics |
|---|---|---|
| `cas` | 1. direct push, CAS + retest | Fetch (the snapshot is the CAS base), rebase, run the full suite, push. A non-fast-forward push backs off with jitter and retries. |
| `cas_noretest` | 1b. Cursor-style push | Same, but no retest. A postsubmit loop on main finds culprits and a sheriff reverts them. |
| `serial` | 2. PR + serial merge queue | PR CI on the merge with current main, then a queue that tests one change at a time. A failing change is ejected (GitHub MQ). |
| `batched` | 3. batched speculative MQ | Batches of B, up to S batches tested on top of each other. A head failure cancels everything behind it; singletons are ejected, larger batches are bisected (binary). Tuned over B×S. |
| `holdout` | 4. Holdout | Fork per attempt, plus fork CI rebased on `live` that runs in parallel. A per-lane integrator lands merge rounds on `live` after fast checks. Full tests on batches of `live` advance `verified`. Culprits are reverted from `live`, a lone failing change at once, otherwise via parallel prefix bisection. Scoped tests restart only the batches whose scope saw the culprit. Conflicts are re-derived (p, cost). Optional: lanes, claim-time conflict prediction (effectiveness e), WIP admission control. |

Topologies: `mono` (one 20k-file trunk; Holdout may split it into lanes) and `poly` (the same
code split into 16 repos, each with its own trunk; a change that spans repos lands as
non-atomic parts). `results/federation.csv` composes independent Holdout trunks to reach 100k
agents.

## Files

```
run.py                  regenerates everything in results/
holdoutsim/params.py       Params dataclass, strategy presets, SOURCES (provenance of every parameter)
holdoutsim/codebase.py     files/modules/popularity, task footprints, lane/repo partitions
holdoutsim/core.py         event loop, CI sandbox pool, GCRA rate limiters, pairwise hash
holdoutsim/world.py        agents, trunks, conflict model, strategies (DirectPush, Pipeline)
holdoutsim/metrics.py      one run -> one metrics row
holdoutsim/calibrate.py    Monte Carlo calibration checks and first-order capacity bounds
holdoutsim/plots.py        charts (validated colour-blind-safe palette; markers as backup encoding)
tests/test_sanity.py    invariants
results/                CSV/JSON tables + PNG charts (each chart has a CSV twin)
```

## Outputs (`results/`)

| file | content |
|---|---|
| `scale.csv` (`scale_runs.csv`) | 5 strategies × N ∈ {10, 100, 300, 1k, 3k, 10k, 100k} × {mono, 16 repos}, seed means (raw runs) |
| `tuning.csv` | batched MQ grid: B ∈ {1,2,4,8,16} × window ∈ {4,8,16,32} |
| `holdout_grid.csv` | Holdout joint grid over controllable knobs (WIP, lanes, batch policy, window) |
| `sensitivity.csv` | one-at-a-time sweeps around the recommended Holdout config (10k agents) |
| `ablation.csv` | tuned batched MQ → Holdout, one feature at a time (1k and 10k agents) |
| `robustness.csv` | Holdout vs tuned batched MQ under 13 alternative assumptions |
| `poly_wip.csv`, `federation.csv` | 16-repo WIP sweep; federated scale-out |
| `calibration.json`, `summary.json`, `timeseries_n1000.json` | calibration, picks + bounds + provenance, queue time series |
| `parameters.csv` | every parameter: default, status (CITED / DERIVED / CALIBRATED / ASSUMED), source |
| `throughput_vs_agents.png`, `p95_time_to_land.png`, `green_and_humans.png`, `waste_and_compute.png`, `holdout_sensitivity.png`, `ablation.png`, `queue_length.png`, `platform_limits.png`, `calibration.png` | charts |

Metrics per run: landings/h (net of reverts), p50/p95 submit→landed (holdout: →verified, and
→live separately), Little's-law mean, share unfinished, wasted agent-hours per landing,
agent utilisation, share of time main/`live` is green, human replans per 1,000 landings,
integrator stage-1 utilisation and CI-window occupancy, sandbox-hours per landing and pool
utilisation, conflict rates, git and control-plane request rates against Artifacts limits,
and verified-pointer lag.
