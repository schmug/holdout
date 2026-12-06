# Scale run: 200 intents, 10 to 100 concurrent agents

`npm run scale` runs a synthetic but deterministic workload through the whole Holdout loop: claim, fork,
agent push, evaluation with hidden holdouts, race, stage-1 landing on `live`, stage-2 batch checks to
`verified`, re-derivation, needs-replan. It runs on one machine, against the local Artifacts emulator
and a local single-threaded workerd. The numbers below come from `results/scale-report.json`.

**Headline (N = 200 intents, median of 2-3 runs per K, 2 vCPU shared VM):**

| K agents | landed + verified | landings/min (range) | steady¹ | push→live p50 / p95 | push→verified p50 | bottleneck |
|---:|---:|---:|---:|---:|---:|---|
| 10 | 198/200 | **200** (199-201) | 204 | 1.5 s / 1.9 s | 2.2 s | workerd thread near saturation (87 % demand); 10 serial agents |
| 50 | 196-197/200 | **240** (235-246) | 265 | 5.9 s / 7.2 s | 9.5 s | workerd's single thread |
| 100 | 196-198/200 | **241** (233-246) | 287 (peak 30 s: 304) | 10.0 s / 12.7 s | 16.4 s | workerd's single thread |

**Before** (same harness at commit `2025986`, one run per K, `results/scale-baseline.json`):

| K | landed | landings/min | push→live p50 / p95 | claim→push p50 | bottleneck |
|---:|---:|---:|---:|---:|---|
| 10 | 198/200 | 92 | 9.7 s / 11.6 s | 0.5 s | trunk integrator, 99 % busy, queue mean 13 |
| 50 | 198/200 | 89 | 45.2 s / 58.0 s | 6.0 s | trunk integrator, 98 % busy, queue mean 65 |
| 100 | 195/200 | 90 | 44.7 s / 58.6 s | 28.1 s | trunk integrator, 94 % busy, queue mean 72; 3 batch failures |

¹ steady = landings between the 10th and 90th percentile landing, so ramp-up and tail are left out.

In every run after the changes: 0 honest-agent rejections, 0 batch failures, 0 bisections, 0 CAS
retries, 0 trunk errors. Every sloppy and gamer attempt was caught by the holdouts (68-109 catches per
run). The 2-4 intents per run that end in needs-replan come from the workload (see
[Results](#results)), not from errors.

Throughput gets 2.2-2.7x higher and push→live 4.5-7.7x lower. Throughput no longer depends on the
integrator. It is capped by the one workerd thread that runs every Durable Object and every Dynamic
Worker, on a box whose 2 vCPUs are about 80 % busy.

These tables were measured on feat/s, before feat/h1 (hardening), feat/r (real-Artifacts readiness)
and feat/h2 (review gate, intent contracts) were merged. On the delivered, merged tree, K=100 gives
175/min (233/min steady), and 90 % of the changes land with no human under a stated review policy.
See [On the merged tree](#on-the-merged-tree-feath1-featr-feath2).

## How to run

```sh
cd core/worker
npm run scale -- --quick          # N=60, K=10,30: about 50 s including stack start
npm run scale                     # N=200, K=10,50,100: about 3.5 min
npm run scale:validate            # offline workload check (no stack): every variant behaves as designed
```

On the shared machine, run one K per stack-lock hold and merge the reports afterwards (the merge step
starts no stack):

```sh
LOCK=/tmp/claude-0/-home-claude/<session>/scratchpad/holdout-stack.lock
flock $LOCK npm run scale -- --k 10  --no-screenshot --out results/tmp/k10.json
flock $LOCK npm run scale -- --k 50  --no-screenshot --out results/tmp/k50.json
flock $LOCK npm run scale -- --k 100                 --out results/tmp/k100.json
node scripts/scale.mjs --merge results/tmp/k10.json,results/tmp/k50.json,results/tmp/k100.json \
  --baseline results/scale-baseline.json --out results/scale-report.json
```

Options: `--intents N`, `--k 10,50,100`, `--modules 40`, `--seed 7`, `--mode fast|clone` (clone =
clone the fork for every attempt, the original agent mechanics), `--batch-size`, `--batch-timer 1000`,
`--wip` (admission limit, default 2K), `--slots`, `--poll 300`, `--verdict long|backoff|fixed`,
`--list open|all`, `--timeout 420`, `--repeat R`, `--profile` (8 s CPU profile of workerd over the
inspector at the peak, summarized by source area), `--no-screenshot`, `--label`, `--out`,
`--sensitive m03,m06,m07` (modules the review policy tags; `none` = no tags), `--review-threshold 0.8`.

Each K gets a fresh emulator and worker. The script records `/proc/loadavg` before and after each run
and samples CPU every second: machine, workerd, the emulator with its git children, the agents, and
everything else. It also samples workerd's busiest thread from `/proc/<pid>/task/*/schedstat`, which
splits the thread's time into on a CPU and runnable-but-waiting-for-a-CPU. It probes event-loop lag
every 250 ms (worker `GET /health`, emulator health) and the trunk state every second. Every event is
read back from the radar afterwards, and the emulator request log is parsed. At ≥ 40 % landed it takes
a dashboard screenshot (`results/scale-dashboard-k100.png`; `--quick` writes to `results/tmp/`). The
report holds a per-K summary (medians, plus ranges for throughput), every run in full, a bottleneck
diagnosis with its evidence, and the baseline.

## Workload

`scale/gen.mjs` is deterministic: the same options produce byte-identical output.

- **Seed repo**: 40 modules `src/mNN.js` (constants, a table, helpers, functions that call each
  other), one test file per module, and an integration test. That makes 82 files and 202 tests.
- **200 intents**. Modules are picked by a Zipf(1.0) law, so `m00` gets 40 intents, `m01` 32, and
  37 modules are touched. Kinds: 138 *add-fn* (append a function), 33 *add-entry* (insert a table
  key), 13 *use-helper* (import and call another module's helper by symbol id), 8 *rename* (rename a
  helper and every caller), 8 *set-const* (raise a constant with a compare-and-swap precondition).
  Each intent ships a visible test, hidden holdouts that only the oracle sees, and three `holdout:edit`
  codemod recipes: honest (passes everything), sloppy (misses an edge case and fails a holdout), and
  gamer (special-cases the visible inputs, giving a Goodhart gap ≥ 0.25).
- **Agents** (`scale/swarm.mjs`): a deterministic mix of 70 % honest, 15 % sloppy, 10 % gamer, and
  5 % slow (honest, with 2-5 s of think time). Each agent loops: pick an open intent it has not
  tried, claim it, run its variant's recipe on the claim's base, push to its fork, long-poll the
  verdict. Agents are mechanics only, with no LLM. The default `fast` mode keeps one local object
  cache per swarm, fetches each new `live` tip once, and builds the commit with `git fast-import`.
  The commit contents, the `.holdout/` recipe and meta, and the trailers are the same as with clone
  mechanics (`--mode clone`).
- **Conflicts arise on their own.** Appends to hot modules conflict textually, and the trunk
  re-derives them by replaying the recipe. A use-helper written against a helper that has since been
  renamed is re-derived with the ledger's rename map, which is symbol-tracked. A rename that lands
  after a new caller turns its clean merge red in stage 1, then gets re-derived. Set-const intents on
  the same constant are a real disagreement: all but the first to land go to needs-replan.
- `npm run scale:validate` runs every variant offline, without the platform. Result: 200/200 honest
  variants pass visible and hidden tests, 200/200 sloppy and 200/200 gamer variants are caught by the
  holdouts (minimum Goodhart gap 0.333), 9 use-helpers need the rename map, and 1 constant
  (`LIMIT_1`, with three set-const intents) is contested.

Project config for the scale run: batch timer 1 s (the default is 2 s), admission limit 2K, group size
16, batch size 3.

## Results

Medians per K from `results/scale-report.json`. All latencies are wall-clock time on the shared box.

| | K=10 | K=50 | K=100 |
|---|---:|---:|---:|
| runs | 2 | 2 | 3 |
| landed / verified | 198 | 196.5 | 197 |
| makespan (first claim → last verified) | 59.7 s | 50.2 s | 50.2 s |
| landings/min overall · steady · peak 30 s | 200 · 204 · 211 | 240 · 265 · 278 | 241 · 287 · 304 |
| claim→push p50 / p95 | 0.33 / 0.56 s | 1.36 / 2.86 s | 3.75 / 7.24 s |
| push→live p50 / p95 | 1.55 / 1.89 s | 5.9 / 7.2 s | 10.0 / 12.7 s |
| live→verified p50 / p95 | 0.68 / 1.50 s | 3.4 / 5.2 s | 5.6 / 9.2 s |
| push→verified p50 / p95 | 2.2 / 3.1 s | 9.5 / 11.7 s | 16.4 / 20.1 s |
| evaluation of an attempt p50 / p95 | 97 / 191 ms | 274 / 456 ms | 409 / 682 ms |
| re-derived landings (of ~198) | 49.5 | 107.5 | 126 |
| re-derive failures | 0 | 1 | 1 |
| holdout catches (= rejected attempts) | 108.5 | 79.5 | 69 |
| needs-replan | 2 | 3.5 | 3 |
| CAS retries · batch failures · bisections | 0 · 0 · 0 | 0 · 0 · 0 | 0 · 0 · 0 |
| CPU: machine · workerd (of one core) | 162 % · 77 % | 160 % · 79 % | 162 % · 77 % |
| workerd thread: on a CPU + waiting for a CPU | 65 % + 22 % | 67 % + 23 % | 67 % + 25 % |
| workerd event-loop lag p50 / p95 | 78 / 227 ms | 304 / 961 ms | 447 / 1827 ms |
| trunk integrator busy | 81 % | 92 % | 93 % |
| landings per group push (mean, max 16) | 1.8 | 5.4 | 7.6 |

How to read it:

- From K=50 on, throughput is flat at about 240/min overall and 265-290/min in steady state, while
  latency grows roughly in proportion to K. That is a saturated closed system. Adding agents only
  lengthens the queues: claim, evaluation, landing.
- *Evaluation* is wall time on the shared thread. Uncontended, the e2e measures 21 ms p50 for the
  same kind of suite. The growth with K is queueing, not slower tests.
- *Re-derives* grow with K because more agents work on stale bases. In the baseline, K=10 needed 77
  re-derives because its integrator queue was long (mean 13), so winners went stale while waiting.
- *needs-replan* comes from the workload. Two intents every run are set-const intents on `LIMIT_1` in
  `m01`. The workload has three of them, and only the first to land can succeed. The other two fail
  their compare-and-swap precondition, either during re-derive or when an agent authors on the new
  base, or find their change already applied. The rest (0-2 per run, only at K ≥ 50) are intents
  whose 4 attempts all went to sloppy or gamer agents. With about a quarter of attempts dishonest,
  roughly 0.27⁴ × 200 ≈ 1 such intent is expected per run. At K=10 it cannot happen: there are only
  3 dishonest agents, and an agent never retries an intent.
- *Holdout catches* differ by K because the deterministic agent mix rounds differently at small K: at
  K=10, 35 % of attempts came from dishonest agents.

Per-run detail (every latency distribution, CPU series, trunk profile counters, emulator requests by
kind, agent timings, needs-replan and conflict reasons) is in `runs[]` of the report.

## Bottlenecks and evidence

### Before: the trunk integrator

At commit `2025986` the TrunkDO landed one winner at a time, with a fork fetch, a `live` push and a
separate notes push per landing, and stage 2 ran in series with stage 1. Evidence from the baseline
runs:

- integrator busy 99 % / 98 % / 94 % of the landing span at K=10/50/100. Queue mean 13 → 65 → 72,
  max 148.
- per landing: about 550 ms of stage-1 integrator time. That includes fetching the fork (135-157 ms),
  the `live` push (133-164 ms) and the notes push (132-163 ms). Each re-derive took another
  313-434 ms. One integrator doing that serially caps out near 100/min.
- throughput is flat at 89-92/min from K=10 to K=100. claim→push grows to 28 s at K=100, mostly
  because push webhooks were delivered one at a time (push event latency p50 23 s). At K=10/50,
  agents also hit the admission limit 328 and 1259 times.
- at K=100: 3 batch failures and 5 needs-replan. A rename landed after a new caller. The
  naming-convention scoped tests of stage 1 did not cover the caller, so `live` was poisoned until
  stage 2 failed and bisection evicted honest work.

### After: workerd's single thread (and a 2 vCPU box)

The integrator is no longer what limits throughput. The evidence at each K:

- **K=50 and K=100: workerd's thread.** Its demand (on a CPU plus runnable-but-waiting) averages
  90-92 % over the run and 92-96 % in the middle of it. Event-loop lag is p50 0.3 s / 0.45 s and
  p95 1.0 s / 1.8 s. Every await of every Durable Object waits that long. The integrator reports
  92-93 % busy, but it spends most of that waiting for the thread. A group push of live + notes takes
  625 ms (K=50) and 956 ms (K=100) inside workerd. The same push of a 16-commit group with notes takes
  100-170 ms uncontended in Node (GitEngine microbenchmark, plus 50-160 ms to build the commits and
  30-50 ms for the notes). The claim path makes about 10 sequential awaits (4 Artifacts REST calls and
  several DO RPCs), so a claim takes 3.4 s p50 at K=50 and 5.6 s at K=100.
- **K=10: close to the same limit, and the agents are part of it.** Thread demand is already 87 %
  and loop lag p50 78 ms. Each of the 10 agents is serial and spends about 1.9 s per attempt: claim
  0.66 s, author and push 0.17 s, verdict 0.88 s, mostly waiting on the worker. Five times more agents
  (K=50) still buy 20 % more throughput. Beyond that, nothing is gained.
- **The machine.** The busy window averages 160-162 % of 200 %: workerd 77-79 %, emulator with its
  git processes 44-46 %, agents 27-30 %, other tenants 6-10 %. The thread is not starved evenly.
  When agents and the emulator burst (claims, fetches, pushes), the machine hits 190-199 % and the
  thread waits for a CPU up to 40-64 % of a second. In other phases the machine sits at 130-150 %
  while the thread is on a CPU 79-83 % of the time and still has work queued. Those phases are pure
  thread saturation. On average the thread waits for a CPU 22-25 % of the wall time. That share is
  contention for 2 vCPUs with the emulator and the agents, which a real deployment does not have: in
  production the agents and Artifacts run elsewhere.
- **The ceiling, by arithmetic.** workerd's JS thread spends about 160 ms on a CPU per landing at
  K=50/100 (about 190 ms at K=10, where more attempts are evaluated per landing). A thread that never
  waited for a CPU would cap out near 370 landings/min. All components together burn 0.39-0.47
  CPU-seconds per landing, so 2 vCPUs cap out around 260-310/min. On this box the thread and the
  machine saturate together: the steady-state rate at K=100 is 287/min (peak 304/min). The overall
  rate (241/min) also includes the ramp-up, when the first evaluations have no landings yet, and the
  tail.

CPU per landing, before → after (`cpuSeconds` / landed, medians):

| | K=10 | K=50 | K=100 |
|---|---:|---:|---:|
| workerd | 420 → 230 ms | 451 → 198 ms | 479 → 194 ms |
| emulator incl. git processes | 412 → 138 ms | 365 → 112 ms | 342 → 111 ms |
| agents incl. git processes | 211 → 86 ms | 228 → 67 ms | 219 → 76 ms |
| all components | 1066 → 468 ms | 1070 → 386 ms | 1069 → 390 ms |
| emulator requests per landing | 44 → 24 | 40 → 20 | 40 → 20 |
| workerd peak RSS | 3.0 → 1.8 GB | 3.3 → 1.6 GB | 3.6 → 1.7 GB |

Where workerd's CPU goes, from an 8 s inspector profile at K=50 (`--profile`, taken before the last
round of small changes): native/runtime 21 %, program/IO/structured clone 10 %, evaluation driver
(building suites, parsing reports, hashing inputs) 9 %, zlib (pako) 8 %, a native `exec` (SQLite
statements or RegExp; the profile cannot tell which) 7 %, isomorphic-git 6 %, git engine transport and
store 6 %, TrunkDO 5 %, IntentDO 4.5 %, memfs ENOENT exceptions 3 %, GC 2 %. Another 17 % is idle in
the main isolate, which includes time spent in Dynamic Worker isolates that this profile cannot see.
No single piece dominates. The next gains would come from fewer git round trips per attempt and from
the core/git suggestions under Known gaps.

## What changed and why it is safe

The rule followed throughout: the evidence keeps its meaning, and no check is weakened. Where a check
changed, it got stricter.

**Agent side** (`scale/`; the demo agents in `agents/` are untouched)

- Fast agents: one shared object cache, one fetch per new `live` tip, `git fast-import` commits.
  They produce the same commit contents, recipe, meta and trailers as clone agents, and evaluation
  judges them the same way.
- One shared backlog watcher lists only open intents every 300 ms. Before, every agent polled the
  whole listing every 100 ms. Verdicts arrive by long-poll (`GET /attempts/:id?wait=8000`) instead of
  150 ms polling.
- An author whose recipe needs a re-plan (for example a failed precondition) gives the slot back
  through `POST /attempts/:id/abandon` instead of sitting on it. The claim response carries the rename
  map (`symbols`), so authors write against current names.

**Worker side**

- *Group landing* (`trunk.ts`). Up to 16 queued winners are merged or re-derived and checked one on
  top of the other, then one atomic push moves `live` and the evidence notes together. Each winner
  keeps its own commit, evidence note, ledger row, scoped checks and events. The integrator is the
  only writer of `live`, so the chain is exactly what landing them one by one would produce. The CRL
  is checked for the whole group before stage 1 and again right before the push, in one ledger round
  trip each.
- *Carried changes*. Evaluation records the attempt's diff (`.holdout/` excluded). The integrator
  rebuilds the attempt tree as base + diff instead of fetching the fork, and falls back to the fetch
  if the diff cannot be applied.
- *Pipelined stage 2*. Batch full checks run while stage 1 lands the next group. A generation counter
  discards a verification whose base was rewritten by bisection or revocation. A green batch's
  `verified` fast-forward rides along with the next `live` push in the same atomic update, or is
  pushed on its own when no landing is pending. Bisection and eviction are unchanged.
- *Stage-1 scoped tests now include importers* (`impactedRepoTests`). That is the test files of every
  module whose import closure reaches a changed file, on top of the naming-convention tests. This
  ended the poisoned-`live` failures (0 batch failures, down from 3) and is strictly more checking.
  Integration tests still run only in stage 2.
- *Evaluation*. Fetches are shallow (depth 2, with a full-fetch fallback), each evaluation gets a
  fresh git engine that is released afterwards, and only the base paths the attempt changed are read.
  Dynamic Worker isolates are loaded fresh per suite (`LOADER.load`). The old `LOADER.get` cache was
  keyed by a hash of the suite's inputs, which is unique per attempt and per landing, so it almost
  never hit and only held memory: workerd RSS was up to 3.6 GB, now 1.6-1.8 GB. The e2e evaluation
  p50 is 21 ms now, against 17 ms in RESULTS.md. The holdout verdict is still one bit, and hidden
  tests never leave the oracle.
- *Fewer round trips*: batched ledger writes (`recordLandings`). Intent→ledger syncs are coalesced
  (status and round changes still sync immediately). The oracle groups its commits. DO ids are
  memoized, the GitOps tree snapshot is cached, admission state is persisted, and
  `/api/state?lite=1` serves the dashboard. An emulator handle cache was dropped when feat/r landed,
  so every `get()` is a real request again and the emulator's request counts stay a faithful upper
  bound for real runs.

**Emulator side** (`emulator/server.mjs`; the old behavior stays available behind flags)

- Copy-on-write forks via `objects/info/alternates` instead of copying objects (`--fork-copy` brings
  copying back).
- `git upload-pack` / `receive-pack --stateless-rpc` are spawned directly instead of through
  `git http-backend` CGI (`--http-backend` brings that back).
- A push is answered before the webhook payload is built. The payload comes from one `rev-list`, or
  from a `cat-file` walk for linear pushes, capped at 20 commits.
- Webhooks are delivered concurrently (8 at a time) with per-repo order preserved. An event-type
  filter lets the stack subscribe only to `pushed`.
- Refs are read from the filesystem. State saves are coalesced every 100 ms, but token revocations
  are still saved synchronously. Connections use keep-alive agents.

Verified on feat/s before the merges: `npm run e2e` 54/54, `npm run itest` PASS, `npm test` 9/9,
`npm run typecheck` clean (it ignores 4 diagnostics in sibling packages, as before), emulator tests
36/36 (including the workerd test). core/recipes (28/28) and core/git (51/51) are unchanged. The
merged tree's results are in the next section.

## On the merged tree (feat/h1, feat/r, feat/h2)

Everything above was measured on feat/s alone. Three branches were merged after that. Each keeps its
semantics inside group landing and the pipelined stage 2, and each costs throughput on this box.

1. **Hardening (feat/h1).** Every suite runs as two Dynamic Workers: a visible run and a sealed
   holdout run. Every evaluation replays the recipe for attestation, and the test-integrity policy
   runs at evaluation, at stage 1 and at re-derive. Inside group landing:
   - Each grouped winner gets the policy check, verified renames and the census.
   - A group push rejected for a reason other than a lost race lands its winners one at a time until
     the culprit shows. The culprit is handed back after 3 tries (REVIEW #14).
   - Only attested codemods are replayed.
   - The carried changes are the evaluated (and attested) pushed tree.
   - Both isolates of a suite are fresh (`LOADER.load`), never cached.
   - The attestation's symbol map comes from the ledger, falling back to a git walk over the fork's
     full history.
2. **Real-Artifacts readiness (feat/r).** The adapter is typed against the real binding, guarded and
   metered. Every binding call and every git request is one LedgerDO meter call, and every `get()` is
   a real round trip again: feat/s's emulator handle cache was dropped so that the emulator's request
   counts stay a faithful upper bound for planning real runs. The long-poll, abandon and lite-state
   endpoints sit behind the same localhost guard as the rest of the API. Push receipts and the
   fallback poll work alongside group landing.
3. **Review gate and intent contracts (feat/h2).**
   - The gate runs for every winner of a group, after its fast checks. A winner it parks leaves the
     queue, and the rest of the group lands without it.
   - An approval puts the winner back in the queue, and it lands in a normal group.
   - Stage 2 and bisection run the contracts of every landed, non-superseded intent. Bisection
     probes use verified intents plus the batch prefix, because stage 1 keeps landing while a batch
     is checked.

Scale runs keep the gate on, with a stated policy: the gate's default threshold of 0.80, the offline
mock judge (not a model), and three modules tagged as billing or auth code (`src/m03.js`,
`src/m06.js`, `src/m07.js`, about 8 % of the intents). A scripted operator approves gate cards whose
evidence is clean (every visible and hidden test passed, no flags, authors' trust at least 0.3) and
rejects the rest. Contract cards are left for a human: the synthetic recipes are deterministic, so a
re-race would break the contract again. `--sensitive none` drops the tags, and `--review-threshold P`
changes the threshold.

The delivered tree's K=100 run is in `results/scale-report-merged.json` (one run, with the review
decisions); `--quick` reproduces the other merged-tree numbers.

| same box, same harness | feat/s | + h1 | + h1 + r | + h1 + r + h2 (delivered) |
|---|---:|---:|---:|---:|
| `--quick` K=10: landings/min | 210 | 160 | 140 | 132 (6 of 60 reviewed) |
| `--quick` K=30: landings/min (steady) | 222 (265) | 187 (235) | 166 (227) | 161 (220) (6 of 59 reviewed) |
| K=100, N=200: landings/min (steady, peak 30 s) | 241 (287, 304), median of 3 | 196 (245, 272) | not run | 175 (233, 234) |
| K=100: push→live / push→verified p50 | 10.0 s / 16.4 s | 11.1 s / 19.3 s | | 16.8 s / 24.1 s |
| K=100: workerd CPU per landing · peak RSS | 194 ms · 1.7 GB | 265 ms · 2.2 GB | | 297 ms · 2.2 GB |
| K=100: stage-2 batch check p50 | 190 ms | 176 ms | | 324 ms (every contract) |
| K=100: review gate | | | | 196 judged, 176 auto-landed (90 %), 20 reviewed, all approved and landed |
| K=100: landed · honest rejections · batch failures | 197 · 0 · 0 | 198 · 0 · 0 | | 196 · 0 · 0 |

Where the cost comes from, measured as workerd CPU per landing at K=100:

- **feat/h1, +35-40 %.** The second isolate per suite and the attestation replay. Re-derives got
  cheaper (7 ms p50), because the attestation replay leaves the recipe's isolate warm for the trunk.
- **feat/r, +14 %** (`--quick`). The meter's LedgerDO call per binding call and git request, and
  `get()` round trips.
- **feat/h2, +12 %.** The judge plus a principal lookup per winner, and contract suites that grow
  with every landed intent: a stage-2 batch check takes 324 ms instead of 176 ms.

At K=100, reviewed changes waited 2.2 s p50 (5.8 s max) for the scripted operator, and the threshold
stayed at 0.80 (no misses). Without the sensitive tags, `--quick` routes nothing to review and gives
145/min and 159/min, so in this workload the gate's cost is the judging, not the waiting. The
bottleneck is unchanged: workerd's thread, which has work 92 % of the time.

Meter batching was considered and left out. Batching charges when no cap is set would save a few
percent of workerd CPU (about 20 meter calls per landing). But each Durable Object isolate would hold
its own buffer, and nothing could guarantee those buffers are flushed before `GET /api/ops` or a
report reads the totals. With a cap set (real runs) the charges stay synchronous anyway.

On the delivered tree:

| check | result |
|---|---|
| `npm run e2e` (webhook) | 102/102 |
| `npm run e2e -- --events=receipts` | 103/103 |
| `npm run itest`, `npm run qtest` | PASS, PASS |
| `npm test` | 55/55 |
| `npm run typecheck` | clean |
| emulator tests | 36/36 |

## Lanes: not implemented, and why

Lanes are several integrators on disjoint parts of the tree. They pay off when one integrator is the
saturated resource. The measurements say it no longer is. The integrator's busy time is mostly
waiting for workerd's thread: a group push takes 0.6-1.0 s in workerd against 0.1-0.17 s uncontended.
Locally, every lane would be one more TrunkDO on the same thread, adding contention without adding
CPU. On Cloudflare, each DO gets its own isolate, and a single integrator landing 8-16 winners per
group push should manage several hundred landings per minute before it saturates. That has to be
measured there before anything is built.

What lanes would need:

1. A partition key that keeps lanes from conflicting: path sets by module ownership, from the intent
   scope plus the import closure. Intents that span lanes need a cross-lane path, either a "merge
   lane" or a claim across lanes.
2. A definition of `live` with lanes. Either per-lane refs plus a composed `live` (one more serial
   step that merges lane tips, which is where the integrator was), or a single `live` with lane
   commits ordered by CAS, which retries whenever lanes collide.
3. Stage 2 over the composition. Integration tests span modules, so each lane's `verified` would
   have to be checked against the other lanes' tips, and bisection would have to work across lanes.
4. A global rename map. Renames cross lanes, and re-derivation in one lane needs symbols renamed in
   another.
5. Admission and evidence per lane, with a provenance query (`why`) that spans lanes.

The serial point moves to composing the lanes. It is worth paying for only once a measurement on real
Durable Objects shows the single integrator saturating.

## Dashboard at 200 intents

![dashboard at K=100, merged tree](../results/scale-dashboard-k100.png)

The screenshot is from the delivered, merged tree (K=100, 89 of 200 landed). It shows the review
queue (feat/h2) in the right column: one pending gate card for a change to a tagged module, and the
scripted operator's approvals below it. The header counts auto-landed changes and "diffs read by
humans".

- With more than 40 intents, a filter row appears (active / all / per status, including
  *awaiting-review*, with counts). It
  defaults to *active*, the list shows at most 60 rows sorted by most recent activity, verified
  intents are folded, and the selected intent stays pinned. The default selection is the most recently
  active intent that has attempts, so the scoreboard shows a race.
- The page reads a lite snapshot (no per-intent history, the 60 newest landings), refreshes at most
  once a second with many intents, and re-renders the event feed at most 4 times a second.
- The trunk panel adds a throughput line ("97 landed · 97/min" with a 10 s sparkline). The batch
  caption says whether full checks are running, due, or riding the next push.
- With 40 intents or fewer, nothing changes. The e2e's dashboard screenshots and captions are the
  same (e2e 102/102 on the merged tree).

## Comparison with gitslice

gitslice reports 100 agents landing 99 changes in 126 s, with a 12 s median from push to merge. Here,
100 agents land 197 of 200 changes (all of them verified) in about 50 s (median of 3 runs), with a
10.0 s median push→live and 16.4 s push→verified. Sustained, that is about 240 landings per minute.
The delivered tree adds two-isolate evaluation, recipe attestation, metering, a review gate per
change and contracts in stage 2. On it, K=100 lands 196 of 200 (all verified) at 175/min, with
16.8 s push→live; 20 of those changes waited for a (scripted) human.

These numbers are not directly comparable:

- **Hardware and topology.** Everything here shares one 2 vCPU VM with other tenants (each run
  records its load average): the platform (one single-threaded workerd running every Durable Object
  and Dynamic Worker), the Artifacts emulator with its git processes, and all 100 agents. I do not
  know gitslice's hardware or topology.
- **Workload.** The agents are deterministic codemods with no LLM time (authoring takes 0.2-1 s). The
  changes are small functions and table entries in a 40-module repo, and tests take milliseconds.
  gitslice's changes and test suites may well be heavier.
- **What "landed" means here.** Evaluation in a sandbox against visible tests plus hidden holdouts,
  a race, merge or re-derive on the current tip, import-closure scoped tests, and an atomic push with
  an evidence note. Then batch full checks move `verified`. A quarter to a third of attempts are
  deliberately dishonest and get rejected. I do not know exactly what gitslice's "merge" checks.
- **Which latency to compare.** gitslice's push-to-merge is closest to push→live here (10 s at
  K=100). push→verified (16 s) also includes the full checks.

What the numbers show: on one small shared box, the coordination path (claims with fork-scoped tokens,
holdout evaluation, re-derivation, grouped landing, two-speed verification) sustains about 240/min
with 100 concurrent agents. It does so with no honest rejections, CAS retries or batch failures, and
the latency is queueing on one thread. What they do not show: performance on real Workers and Durable
Objects (separate isolates, real Artifacts and network latency), LLM-agent behavior, large repos,
long test suites, or several regions.

## Known gaps and next steps

- Absolute numbers belong to this box: one workerd thread and 2 vCPUs shared with the emulator, the
  agents and other tenants. Runs vary by ±3 % in throughput. The baseline was measured once per K.
- The agents are synthetic. The dishonest share of attempts depends on how the agent mix rounds at
  small K.
- The claim path is a chain of about 10 sequential awaits. On a saturated thread each one costs a
  loop-lag. Running the independent ones in parallel (revoking the fork's initial token, reading the
  head, the trust lookup) would cut claim latency, not CPU.
- Suggestions for core/git, which this work did not touch: skip ref discovery on pushes by the single
  writer (the integrator already knows the old values it CASes against), and avoid building stack
  traces for memfs ENOENT exceptions (3 % of workerd CPU).
- The dashboard header's "→ live" counts from the start of the intent's round, so it includes backlog
  wait. The report's push→live counts from the agent's push.
- Lanes are not implemented; the section above explains why.
