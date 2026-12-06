# Findings: which integration strategy keeps up with 10 to 100,000 agents

All numbers come from `python3 run.py` (475 seeded simulations, ~3 min on 2 cores). They are seed means: 3 seeds up to 1k agents with 6-hour measurement windows, 2 seeds at 3k-10k and 1 at 100k with 3-hour windows, all after a warm-up. The tables behind every number are in `results/`. A "landing" counts only when the change is on a green ref: main for strategies 1-3, Holdout's `verified` for Holdout. The exception is Cursor-style push, which lands on a main that is red almost all the time.

## 1. Headline

One 20k-file trunk (monorepo), landings per hour:

| agents | Direct push, CAS + retest | Cursor-style push (no retest) | Serial MQ | Batched MQ (tuned) | **Holdout** |
|---:|---:|---:|---:|---:|---:|
| 10 | 5.6 | 24.8 (main green 67%) | 5.7 | 12.6 | **23.8** |
| 100 | 7.1 | 233 (green 1%) | 5.6 | 28.3 | **216** |
| 1,000 | 8.1 | 721 (green 0%) | 5.6 | 41.3 | **605** |
| 10,000 | 0.7 | 33.5 | 5.3 | 48.2 | **622** |
| 100,000 | 0 | 3.0 | 0 | 0.7 | **632** |

- **Agents' raw output** is 2.9 changes per agent-hour. At 100 agents Holdout lands **75%** of it, with p50 13.6 min and p95 48 min from submit to verified. The tuned batched queue lands 10%, with p95 3.9 h.
- **At 1,000 agents** Holdout lands **14.7×** what the tuned batched queue does and **108×** what the serial queue does. Across 13 alternative assumptions the ratio over the tuned queue stays between **9.6× and 20×** (`results/robustness.csv`).
- **`verified` is green 100% of the time** by construction. It trails `live` by a mean of 27 min (p95 40 min) at 10k agents. `live` is a staging ref, and at scale it is red almost all the time: about 70 semantic culprits/h land on it, each reverted within about one CI run.
- **One trunk saturates at about 600-1,000 verified landings/h however many agents you add.** The limit is conflict density in hot code, not integrator throughput. **100k agents means many trunks.** A federation of 1,000 independent Holdout trunks with 100 agents each lands about **216,000/h (75% of raw output)**. It stays inside Artifacts limits with 2 namespaces (306 control-plane req/s, 0.13 git req/s per trunk) but needs about **105,000 concurrent CI sandboxes**, 7-100× Cloudflare's default per-account sandbox concurrency. At that scale CI compute is the platform bottleneck, not git.

Charts for judges: `results/throughput_vs_agents.png`, `results/ablation.png`, `results/ngit_sensitivity.png`, and as a fourth `results/green_and_humans.png`.

## 2. Where each strategy breaks

**Direct push, CAS + retest (1).** Each landing invalidates every retest in flight, so capacity is about one landing per CI run: the bound is 8.5/h, and the simulation peaks at 8.1/h. More agents only burn compute and people. At 1k agents it spends 116 sandbox-hours per landing, keeps the 1,000-sandbox pool 95% busy, and needs 1,864 human replans per 1,000 landings. This matches Cursor's report that 20 agents with locking ran at the throughput of 2-3.

**Cursor-style push, no retest (1b).** Capacity is set by the CAS race window. Fetch, rebase and push take ~4 s, which bounds one ref at about 900 pushes/h. The simulation peaks at 721/h at 1k agents, the same order as Cursor's ~1,000 commits/hour. Main is red 99% of the time from 100 agents up, because untested semantic conflicts and residual broken changes land; Uber saw 52% green main before SubmitQueue. From 3k agents on, the retry storm saturates the repo's 200 req/s Artifacts git budget. Throttling stretches the race window (43 s per request at 10k agents, 491 s at 100k) and throughput collapses to 33/h and then 3/h. Sharded into 16 repos it reaches 3,169/h at 10k agents, still with a red main.

**Serial MQ (2).** Hard cap of 1/T_test = 6/h; the simulation gives 5.3-5.7/h at every N. Uber: "a thousand changes per day, where each change takes 30 minutes [...] the turnaround time of the last enqueued change will be over 20 days."

**Batched speculative MQ (3).** The tuning grid picks batch 1, window 32: Zuul's dependent pipeline, or GitHub MQ with group size 1 and concurrency 32. Every larger batch loses to bisection stalls. It peaks at about 48/h with p95 of 4-7 h. About 12% of queue entries fail (3% flakes plus semantic conflicts with queued or recently landed changes), and every head failure flushes the speculative window. Textual conflicts with PRs ahead in the queue bounce changes back to agents (0.9 per submission at 1k agents, about 200 human replans per 1,000 landings).

**Holdout (4).** It scales until conflict density binds: 0.8 textual conflicts per submission at the recommended WIP limit, and about 70 semantic culprits/h on `live`. In the hottest scope (module share 13.8%), chains of culprits unwind at about one per CI run. Throughput rises almost linearly with the WIP limit (WIP 1,000 gives 1,028/h), but human replans pass 10% of landings and the verified lag grows. Without admission control, 10k agents drive it into conflict storms: 217-343/h with p95 4 h (ablation steps 5-8). The integrator is not the bottleneck: on the busiest lane the merge stage is pipelined and busy ~100% with small rounds, the CI window is ~70% occupied, the sandbox pool is 36% used, and trunk git traffic is 0.35 req/s.

## 3. Ablation (1,000 agents, one trunk)

| step | landings/h | p95 min | human replans / 1k |
|---|---:|---:|---:|
| 1 batched MQ, tuned | 38 | 438 | 218 |
| 2 + two-speed trunk (unscoped) | 22 | 415 | 196 |
| 3 + fork CI per attempt | 52 | 390 | 338 |
| 4 + scoped tests | 147 | 322 | 414 |
| 5 + lanes | 890 | 115 | 359 |
| 6 + adaptive batches, parallel bisection, eager revert | 1,265 | 77 | 386 |
| 7 + re-derive (p=0.5) | 1,209 | 83 | 294 |
| 8 + claim-time prediction (e=0.5) | 1,363 | 77 | 224 |
| 9 + WIP admission (= recommended) | 611 | 54 | 99 |

- **The two-speed trunk alone makes things worse.** Without scoped tests and attribution, one culprit on `live` turns every later test red.
- **The large gains come from target-aware isolation:** scoped tests, then lanes.
- **Re-derive and prediction mainly reduce human load.**
- **WIP admission trades raw throughput for staying inside the latency and human-load budget.** At 10k agents it is the difference between 343/h with p95 4 h and 622/h with p95 52 min.

## 4. Recommended Holdout parameters (per ~20k-file trunk, 10-min CI)

The picking rule: maximize verified landings/h subject to at most 100 human replans per 1,000 landings and p95 of at most 60 min. Picks come from a joint grid over the controllable knobs (`results/ngit_grid.csv`). Prediction quality e and re-derive success p are properties of the tooling, so they are held at 0.5 and only swept (`results/sensitivity.csv`, 10k agents).

| parameter | recommend | evidence |
|---|---|---|
| WIP limit (claimed, not yet verified) | **400-500 per trunk**; ~16-31 per repo if the same code is split 16 ways | 100→155/h, 300→427, 500→622 (98 replans/1k, at the limit), 700→767 (140/1k), 1000→1,028 (171/1k) |
| Lanes (one integrator Durable Object each) | **32-64** | 1→137, 2→409, 4→495, 8→527, 16→574, 32→616, 64→622; capped by the hottest module (13.8% of traffic, at most 7.3× from partitioning by module) |
| Speculation depth per lane | **8** | 1→305 (p95 136 min), 2→473, 4→577, 8→622, 16+→613 |
| Batch size | **4-8**, or 1 with adaptive coalescing up to 32 | flat within ±2% from 1 to 32 at 64 lanes; adaptive adds ~20% more human replans |
| Bisection | parallel prefix probes; revert a failing single change at once | ablation step 6: +42%, p95 115→77 min |
| Fork CI | per attempt, rebased on the latest `live` | step 3: culprits named without bisection |
| Agents start from | `live` | `verified`: −21% throughput, 2.9× human replans |
| Re-derive | yes; pays off in people, not throughput | p = 0 / 0.3 / 0.5 / 0.7 / 0.9 → 158 / 112 / 98 / 76 / 56 replans per 1k; throughput flat at 600-627/h |
| Conflict prediction | worth investing in | e = 0 / 0.5 / 0.8 / 0.95 → 562 / 622 / 710 / 777 per h; replans 147 / 98 / 38 / 16 per 1k |
| CI duration | 5-10 min | 5 min → 713/h (p95 41); 30 min → 363/h (p95 125) |
| Namespaces | 1 per ~65 attempts/s (3 control-plane requests each) | 10k agents on one trunk: 1.2 req/s; federation at 100k: 306 req/s, so 2. `fork()` takes no namespace argument, so fanning out needs trunk mirrors. |
| Trunks | about 1 per 100-1,000 agents | per-agent efficiency is 75% at 100 agents/trunk, 63% at 300, 21% at 1k |

## 5. Calibration checks (`results/calibration.json`, `results/calibration.png`)

- **Concentration:** 16% of files receive 80% of edits. The median change touches 3 files in 1 module; 56% of changes stay within one module.
- **Textual conflicts:** with h = 0.3, an agent PR in a 1k-file repo conflicts 27.7% of the time (AgenticFlict's rate) when about 10.5 merges land while it is open. Random task pairs can't reach the 19.8% intra-agent pair rate (arXiv 2607.04697) even with h = 1, because those pairs are correlated work. So h is anchored on the per-PR rate.
- **Semantic conflicts:** the model gives 9.6% and 21% at 100 and 1,000 landings of staleness, against Uber's 10% and 20% at 1 h and 10 h stale (assuming ~100 landings/h). Matching that concave curve needs 15% fragile changes; a homogeneous model with the same q gives 22% and 67%.
- **First-order bounds:** serial cap 6/h (sim 5.3-5.7); CAS+retest bound 8.5/h (sim 8.1); Cursor-style bound 900/h (sim 721; Cursor reported ~1,000/h). `tests/test_sanity.py` checks these, Little's law (within 15% when stable) and determinism across processes.

## 6. Limitations, and what real measurements should replace

1. **Conflict model** (h, q, fragility mix) is fitted to other populations. Replace it with Holdout merge and post-merge break logs, plus `rederive-exp`'s p_rederive and T_rederive. Doubling semantic risk takes Holdout from 605 to 329/h while the ranking holds.
2. **Hot spots** (Zipf(1,1), 25-file modules) drive both the hot-scope limit and the lane cap. Measure per-file change frequency on target repos. At Zipf 0.8 Holdout gains 19%; at 1.2 it loses 18%.
3. **Failure attribution is idealized** (TAP/SubmitQueue-style): a batch is blamed only for its own culprits, and fork CI ignores other culprits on `live`. `base_on=verified` bounds the cost.
4. **Prediction** is least-contended-of-4 from an infinite backlog; hot tasks are never forced, which overstates e.
5. **Human replans** assume agents resolve 80% of textual conflicts (ASSUMED; field data shows 3.1% in PR workflows). This is the least certain output, and it sets the WIP pick. At p_agent_fix = 0.5 Holdout still lands 578/h (176 replans per 1k).
6. **Agents** have at most one change in flight (closed loop); they don't stack changes.
7. **CI:** flakes are independent at 3%; no outages; test duration doesn't grow with batch or repo size; sandboxes start instantly.
8. **Platform latencies are ASSUMED** (fetch 2 s, push 1 s, Durable Object merge 0.5 s per change, fork 1 s). The rate limiter is a FIFO token bucket, whereas Artifacts returns 429. Fork storage isn't modeled (1 GB per repo, 1 TB per account). Replace with measurements from the `emulator/` and `core/` spikes, and from real Artifacts.
9. **Large-N runs of strategies 1-3 are transient.** Their latency is a lower bound (hollow markers) and their throughput is the saturated rate. Their peak over N is their best-case capacity: 8, 721 (red main), 6 and 48/h.
10. **The federation assumes independent codebases.** Splitting the *same* code into 16 repos (cross-repo changes as non-atomic parts) gives 341/h at the feasible WIP, against 622/h for lanes in a monorepo.
11. **Semantic conflicts are pairwise only;** reverting a culprit never breaks changes that depended on it.

## 7. Key parameters (all 53, with full sources: `results/parameters.csv`)

| parameter | default | status | source |
|---|---|---|---|
| n_files / module size | 20,000 / 25 | DERIVED / ASSUMED | requested range; Artifacts 1 GB per repo |
| Zipf module / file | 1.0 / 1.0 | ASSUMED | Pareto-like concentration; 0.8/1.2 in robustness |
| files per change (k) | median 3, σ 0.9 | CITED | arXiv 2601.17627: agentic PRs median 3 files, 1 directory |
| cross_module_p | 0.2 | CALIBRATED | keeps median at 1 directory |
| T_work | median 15 min, σ 0.8 | CITED | OpenAI Codex: "most tasks take between 1 and 30 minutes" |
| h_text | 0.3 | CALIBRATED | AgenticFlict 27.67% of 107k agent PRs conflicted |
| q_file / q_mod / q_far; fragile 15% at 6.5× | 0.04 / 0.02 / 0.0002 | CALIBRATED | Uber EuroSys'19: 1-10 h stale → 10-20% break main |
| p_bad / fast-check catch rate | 0.10 / 0.6 | ASSUMED | CircleCI 2025: main-branch success 82% |
| p_flaky | 0.03 | DERIVED | GitHub Actions reruns (3.2% rerun, 67.7% flaky); Google 1.5% flaky executions |
| T_test / T_fast | 10 / 2 min | CITED / ASSUMED | CircleCI benchmark 10 min; Uber 20-40 min |
| test capacity | 1,000 sandboxes | CITED | Cloudflare Sandboxes GA: >1,000 larger instances, 6k basic, 15k lite |
| git / control-plane limits | 200 req/s per repo / per namespace | CITED | Artifacts limits: 2,000 per 10 s |
| requests per fetch/push; per Holdout attempt | 2 / 2; 3 control-plane | DERIVED / ASSUMED | smart-HTTP protocol; fork + token + delete |
| p_agent_fix; T_resolve / T_fix | 0.8; 5 / 8 min | ASSUMED | field: agents resolved 3.1% (SBES 2026) |
| presubmit (MQs) / eager eject | on | CITED | GitHub MQ requires PR checks and removes failing PRs; Zuul dequeues |
| integrator merge | 0.5 s per change | ASSUMED | a Durable Object serves ~200-1,000 req/s |
| p_rederive / T_rederive | 0.5 / 3 min | ASSUMED | swept 0.3-0.9; replace with rederive-exp |
| predict_e | 0.5 | CITED | Cassandra (ICSE'13) avoided 40-98% of conflicts |
| batch / window / lanes / WIP | tuned | DERIVED | GitHub MQ 1-100; Zuul window 20; GitLab trains 20; Aviator affected targets |
