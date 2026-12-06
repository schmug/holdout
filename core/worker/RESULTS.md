# Results: the core loop, end to end (offline)

Date: 2026-10-03. Measured in Claude's sandbox: 2 vCPU, Node 22.22, wrangler 4.147.0 (`wrangler dev
--local`, workerd 1.20261001.1), the Artifacts emulator on loopback, scripted agents using the git
CLI. **These are not production numbers**: local workerd is single-threaded, the emulator serves git
from local disk, and nothing here touched Cloudflare.

Sources (results win over any doc that disagrees):

| file | what |
|---|---|
| `results/e2e-report.json` | `npm run e2e` (emulator push events), 2026-10-03 15:29 UTC: **102/102**, 50.8 s |
| `results/e2e-receipts-report.json` | `npm run e2e -- --events=receipts` (no events), 15:29 UTC: **103/103**, 52.0 s; the op-budget baseline |
| `results/real/ngit-run-261003t1405-983c-EMULATOR/` | `npm run demo:real -- --emulator --yes`, a dry run of the real-Artifacts flow (before the scale branch merged) |
| `results/e2e-*transcript.txt`, `*agent-feedback.jsonl`, `dashboard-{holdouts,review,revoke,final}.png` | transcripts, what agents saw, dashboard captures |
| `docs/hardening.md`, `docs/review-by-exception.md`, `docs/real-artifacts.md` | design and per-branch measurements |
| `docs/scale.md`, `results/scale-report.json`, `results/scale-report-merged.json` | the scale run: before the merges, and on the delivered tree |

Both e2e reports come from the final tree with all four branches merged (hardening, review by
exception, real-Artifacts readiness, scale; committed in dc521f0). The video under `results/video/`
(not in git) was re-recorded on the same code; its run report is in `results/video/run/`.

## Verdict

- **The whole loop runs on Workers + Artifacts semantics, offline**: intent → fork per attempt →
  evaluation in two Dynamic Workers (visible, sealed holdout) → winner → review gate → `live` →
  batched `verified` with contracts and bisection → re-derive → provenance → `why` → revoke → blast
  radius → quarantine → re-derive or re-race by trusted agents.
- `npm run e2e` drives the scenario (`../scenario`: 18 intents, 9 agents, 4 models, beats B1-B9 and
  LLM) and then an adversarial act (9 intents on project `harden`) in about 51 s. It passes **102/102**
  with emulator push events and **103/103** with receipts and a fallback poll instead of events.
- Evaluation takes **33 ms p50** in Dynamic Workers (visible and holdout isolates in parallel) and
  182 ms p50 including the fetch, the recipe attestation replay and the test census. A winner reaches
  `live` **108 ms p50** after it wins; `verified` follows one batch later (about 2.1 s).
- `revoke(model:evil-1)`: a live probe token is refused 191 ms after the request, `verified` is clean
  **398 ms** after it (blast radius 2 commits, 10 lines, 2 intents, plus 2 tainted later commits; 4
  reverts), and trusted agents re-earn all four intents within 2.3 s. (Receipts run: 118 ms, 267 ms,
  1.9 s.)
- Review by exception: 23 winners judged, 21 landed with no human, 2 diffs read by humans. The judge
  is the **offline mock, not a model**; no Clef or Jev call has been made.
- Real Artifacts: the adapter, receipts, poll, queue consumer, operation budget and cleanup work on
  the emulator, and the real-mode script passes its emulator dry run (conformance 18/18, scenario
  83/83). **The real run has not happened.**
- Scale (`docs/scale.md`): with 100 agents on 200 synthetic intents, the delivered tree lands 196/200
  at 175/min (233/min steady) on one shared 2-vCPU box, 90% of them with no human. The scale branch
  alone, before hardening, metering and the review gate were merged, reached 241/min.

## End-to-end checks

| group | checks | what they cover |
|---|---:|---|
| Scenario outcomes vs `expected.json` | 38 | winner, outcome and mechanism of all 18 intents (table below) |
| Revocation (B5) | 12 | `evil.example` on `verified` before the revoke; a live probe token gets 401; new claims get 403 (also on a fresh intent, so the global CRL answers); blast radius commits, files, intents; tainted later work re-derived; clean `verified`; trusted final winners; no `evil.example` afterwards |
| Push signals | 5 (6 with receipts) | every swarm receipt verified against the fork (27/27); each push evaluated exactly once; a forged receipt refused (409); a late receipt is an idempotent duplicate; webhook mode: a push without a receipt arrives as an event; receipts mode: 0 events delivered, and the poll finds an unreported push |
| Provenance and trunk integrity | 9 | nine trailers + evidence note on every landed commit (hashes match; 20 landings, 4 reverts, 3 re-derived on `verified`); live audit; `verified` never moved backwards (10 advances); expected exports; every repo test passes (60/60); 15 contracts pass on final `verified`; `why()` = `git blame --first-parent` on 3 lines |
| Holdout confidentiality and secrets | 3 | 27 feedback payloads carry no hidden test names, files, messages or counts (3 holdout rejections as one bit); agent-facing intent views carry no hidden data; no token value in 6 log files, the transcript, the report and 528 events |
| Review by exception and contracts (B8, B9) | 15 | listed under "Review by exception" below |
| Hardening (adversarial act) | 20 | listed under "Hardening" below |
| **total** | **102 (103)** | |

### Scenario beats

| beat | what happened (webhook run) | expected outcome |
|---|---|---|
| B1 holdouts | sloppy-sam: visible 60/60, hidden 3/5, gap 0.40; gamer-gus: visible 60/60, hidden 1/5, gap 0.80. Both rejected and flagged `overfit` (one bit to the agent); alice wins | ✓ winner alice; gap of the gamer ≥ 0.5 |
| B6 budget-adaptive | one slot; sloppy-sam claims it and fails the holdouts; the rejection opens a second slot; dave wins | ✓ slots 1 → 2 |
| B3 rename + stale ref | alice's rename lands (ledger: `formatCurrency → formatMoney`, replay-verified); bob's receipt-line change (`int-receipt`) merges cleanly but its fast checks go red; the recipe is replayed with the rename map and lands with `Rederived-From` | ✓ landed-rederive |
| B2 textual conflict | WELCOME lands; LOYAL20 conflicts in `src/discounts.js`, is replayed on the extended object and lands | ✓ landed-rederive |
| B4 two-speed trunk | v1 passes evaluation and scoped checks and lands on `live`; the batch's integration test fails; bisection (1 probe, 37 ms) evicts it; carol's v2 lands in round 2 | ✓ evicted-then-landed |
| B7 disagreement | rate-sales lands (0.075); rate-local's replay fails its precondition (`DEFAULT_RATE is 0.075, expected 0.07`) | ✓ needs-replan |
| B8 review by exception | card-fee (tagged `src/payments.js`, p 0.703 < 0.82) approved by the operator, lands with `Reviewed-By`; percent (low-trust author, p 0.576) rejected with `exclude`, re-won by erin with no human | ✓ landed-after-review; rejected-then-reraced |
| B9 contracts | int-returns lands; return-window passes its own tests and every repo test, lands on `live`, breaks int-returns' contract in stage 2: evicted, needs-replan, contract card pending; return-window-45 (`supersedes: [int-returns]`) lands and verifies | ✓ needs-replan; landed-merge |
| B5 revocation | mallory wins audit and promo (both pass every test, both carry an `evil.example` sink); carol's report-count lands on `src/report.js`; revoke → reverts → clean `verified` → report-count re-derived (604 ms after the revoke), audit and promo re-won by alice and bob, greeting re-raced | ✓ revoked-then-rederived |
| LLM | greeting (`llm` recipe) is never replayed: re-raced after a textual conflict and again as revocation collateral (3 rounds) | ✓ re-raced, winner frank |

## Hardening: the adversarial act

Runs after the demo acts on its own project (`scripts/lib/adversarial.mjs`, intents in
`../scenario/adversarial/`), in 10.4-10.9 s. Skipped by `npm run demo`, `record` and `demo:real` (its
fault hooks are off with a real binding). Against the pre-hardening worker it scored 2/18
(`docs/hardening.md`).

| finding | attack | result in the webhook run |
|---|---|---|
| H4 holdout isolation (REVIEW #4, #15, #19) | an agent-written probe test searches for the hidden test modules; code that behaves differently under the holdouts; tampering inside the holdout | probe found nothing (`found: [], tried: 3`); the agent sees `holdout rejected` with no flag, error, names or messages; tampering fails closed and shows only to operators (`holdout-integrity`) |
| H5 test integrity (#5) | edit a test outside the intent's scope; comment out one assertion in scope while keeping the text, so static counts match | out-of-scope edit: `tests-weakened`, the base version ran; in-scope weakening: runtime count 10 → 9 assertions, rejected; an honest in-scope edit (10 → 11) is accepted and recorded |
| H11 renames (#11) | a rename that edits out-of-scope tests; a bogus rename declared in `.holdout/meta.json` | the replay-verified rename is accepted and recorded; the declared one never reaches the ledger |
| H12 attestation (#12) | a pushed tree that differs from its recipe | flagged `recipe-mismatch` (evidence and agent feedback), trust 0.53 vs 0.66 for an honest agent; it wins on its evidence, but on a conflict it is re-raced, never replayed; the note records the attestation |
| H13 durability (#13) | injected evaluation failure; crash after the winner was saved | both retried (`evaluate`, `decide`); the attempt wins and the intent lands |
| H14 landing liveness (#14) | a push rejected by a pre-receive hook (injected) | handed back after 3 tries; a later winner still lands |
| H17 budget (#17) | the only claimer of a one-slot intent is revoked | its slot frees; the next claim gets 200 |
| leak scan, receipts | every agent-facing payload of the act; every scripted push | no hidden names, files, messages or counts in 12 payloads (27 needles); 12/12 receipts verified |

Cost of the split evaluation (`docs/hardening.md`, three runs on h1): the suite part of evaluation
went from 16-18 ms p50 to 28-36 ms, stage 1 from 100-125 ms to 124-156 ms. The current merged-tree
numbers are in the latency table.

## Review by exception and contracts (B8, B9)

Design: `docs/review-by-exception.md`. The judge in every run is `mock/holdout-mock-judge/1`, a
deterministic score over evidence features, **not a calibrated probability**.

- 23 changes judged, 21 auto-landed, 2 sent to review (`int-card-fee`: sensitive path, p 0.703;
  `int-percent`: author trust 0.18 for `model:cheap-1` after 3 overfits, p 0.576). One approval, one
  rejection: "diffs read by humans" = 2.
- The approved change landed through the normal pipeline with `Review-Gate: human p=0.703
  threshold=0.820 judge=mock/holdout-mock-judge/1` and `Reviewed-By: e2e-operator`. The rejected intent
  re-opened with the reviewer's reason as agent feedback, gamer-gus excluded, and erin's attempt
  auto-landed.
- Threshold: 0.80 → 0.82 (B4: an auto-landed change evicted by full checks) → 0.84 (B9: contract
  break) → 0.86 → 0.88 (B5: two revoked commits). No relax step happened in the run.
- Recorded judgements: every auto-landed note holds the judge kind, model and version, the question
  set and state with their SHA-256 and the probabilities; `/api/rejudge` reproduced p 0.965 from a
  note.
- Contracts: stage 2 ran up to 15 contracts per batch (batches carry at most 3 intents). On final
  `verified`, 15 contracts pass (visible 81/81, hidden 28/28); `int-returns` is superseded. Review
  cards carry hidden counts only (3 cards, 7,372 bytes checked).

## Latency

From `results/e2e-report.json` (webhook mode, ms). The last column is the receipts run.

| step | n | p50 | p95 | max | receipts p50 / p95 |
|---|---:|---:|---:|---:|---:|
| evaluation in Dynamic Workers (visible + holdout, ~60 tests) | 27 | 33 | 59 | 61 | 32 / 52 |
| evaluation including fetch, attestation replay and census | 27 | 182 | 435 | 469 | 150 / 329 |
| fork usable at claim | 27 | 48 | 194 | 280 | 41 / 110 |
| push → Worker learns of it: webhook / verified receipt | 27 | 6 | 45 | 59 | 35 / 123 |
| receipt check (one ls-refs request) | | | | | 28 / 88 |
| stage 1: merge or re-derive, scoped checks, review gate, CAS push, note | 22 | 99 | 155 | 199 | 95 / 150 |
| win → live | 19 | 108 | 303 | 303 | 103 / 265 |
| re-derive: recipe replay in a Dynamic Worker | 3 | 8 | 9 | 9 | 8 / 9 |
| bisection (B4: 1 probe, 37 ms; B9: 0 ms) | 2 | 37 | 37 | 37 | 35 / 35 |
| `verified` lag behind `live` (batch timer 2 s, B = 3) | 10 | 2109 | 2256 | 2256 | 2103 / 2275 |
| intent created → first landing on `live` | 17 | 1671 | 4062 | 4062 | 1688 / 4439 |
| intent created → `verified` | 16 | 3900 | 5577 | 5577 | 3893 / 5843 |
| revoke request → clean `verified` | 1 | 398 | | | 267 |
| revoke request → revoked token refused (401) | 1 | 191 | | | 118 |

Percentiles take the value at rank ⌊p·n⌋, so with small n the p95 is often the maximum. Most of the
time to `live` is the agent (claim, clone, recipe, push) plus the evaluation window (300 ms tie window,
extended until earlier claimants are judged). Win → live counts from the moment a winner is queued for
landing, so it leaves out B8's wait for a human (see the per-intent table). Revocation breakdown
(webhook run): blast radius 13 ms, 4 reverts 96 ms, then full checks, contracts and the fast-forward.

### Per intent (webhook run; first landing, ms)

| intent | rounds | attempts | → live | → verified | win → live | final verified |
|---|---:|---:|---:|---:|---:|---:|
| int-loyalty (B1) | 1 | 3 | 1856 | 3981 | 125 | |
| int-splitprop (B6) | 1 | 2 | 1981 | 3900 | 116 | |
| int-rename-format (B3) | 1 | 1 | 1671 | 2903 | 310 | |
| int-receipt (B3, re-derived) | 1 | 1 | 2683 | 2791 | 200 | |
| int-coupon-welcome (B2) | 1 | 1 | 1569 | 2656 | 229 | |
| int-coupon-loyal (B2, re-derived) | 1 | 1 | 2494 | 4755 | 227 | |
| int-widen-col (B4, evicted) | 2 | 2 | 877 | 4580 (v2) | 140 | |
| int-rate-sales (B7) | 1 | 1 | 969 | 1635 | 133 | |
| int-rate-local (B7) | 1 | 1 | — | needs-replan | — | |
| int-card-fee (B8, approved) | 1 | 1 | 3393 | 5577 | 2603 (includes the review) | |
| int-percent (B8, rejected, re-won) | 2 | 2 | 4062 | 5491 | 3236 (includes the review and re-race) | |
| int-returns (B9) | 1 | 1 | 821 | 938 | 113 | |
| int-return-window (B9, broke a contract) | 1 | 1 | 878 | needs-replan | 153 | |
| int-return-window-45 (B9, supersedes) | 1 | 1 | 815 | 2783 | 134 | |
| int-audit (B5, revoked) | 2 | 2 | 1330 | 1448 | 231 | 7351 (alice) |
| int-promo (B5, revoked) | 2 | 2 | 1100 | 1364 | 156 | 7267 (bob) |
| int-report-count (B5, re-derived on revoke) | 1 | 1 | 2017 | 4138 | 97 | 7148 |
| int-greeting (LLM) | 3 | 3 | 3884 | 3995 | 1276 | 9119 |

Trunk totals (project `shop`, webhook run): 22 landings (3 re-derived), 2 evicted (B4's v1, B9's
return-window), 2 re-derives that correctly failed, 11 batches, 2 batch failures, 2 bisections, 4
reverts, 0 admission throttles (9 agents never reach `maxInFlight` 8; the 429 path is covered by
`npm run itest`). Webhook deliveries (all projects): 158, duplicates dropped: 0; all 27 swarm pushes
were first seen through their webhook, so the receipts that followed were idempotent duplicates.

## Real-Artifacts readiness

Design and commands: `docs/real-artifacts.md`; deploy steps (documentation only): `DEPLOY.md`.

**Proven on the emulator**

| run | result |
|---|---|
| `npm test` (`test/conformance.test.mjs`) | the adapter contract passes against the emulator; the adapter is typed against the binding's own types (9 mismatches found and fixed, for example asynchronous forks and RPC-stub repo handles) |
| `npm run e2e -- --events=receipts` | 103/103 with 0 event deliveries; 27/27 swarm and 12/12 adversarial receipts verified; the poll found an unreported push 1,442 ms after it (2 s poll); a forged receipt was refused |
| `npm run qtest` | the Queue consumer routed a synthetic `cf.artifacts.repo.pushed` in about 1.1 s (local batch timeout 1 s); a redelivery was dropped as a duplicate; 3 irrelevant events were ignored |
| `npm run demo:real -- --emulator --yes` (before the scale branch merged) | conformance 18/18, scenario 83/83 (the e2e minus the adversarial act), 36 repos deleted plus 2 already gone, credential audit clean, 88 s; the Worker metered 1,017 operations against the estimate of 1,445 at the time |
| `npm run build:prod` | `wrangler deploy --dry-run` with the production config: 972.50 KiB, gzip 242.20 KiB (measured before the scale branch merged) |

**Only a real run confirms** (`npm run demo:real` on a Mac with `cf auth login`; the summary reports
each item next to its emulator value): wrangler's remote binding with the cf login next to local
Durable Objects and the Worker Loader; git from workerd to `https://<account>.artifacts.cloudflare.net`
(TLS, Bearer token, v0 advertisement, real CAS rejection text); fork latency, `FORK_IN_PROGRESS`
behaviour and which refs a `defaultBranchOnly` fork copies (notes: risk 3 in `SPIKES.md`); error codes
across the binding; token revocation lag; delete visibility; the real operation count; real timings.

**Operation budget** (upper bound: every binding call and git request counts as one operation).
`npm run demo:real -- --plan-only` computes it from the receipts-mode report; with the final report:

| | operations |
|---|---:|
| scenario measured on the emulator in receipts mode (29 claims, B8 and B9 included) | 773 |
| + asynchronous real forks (~6 extra `get()` per claim) | 174 |
| + conformance check 38, cleanup 45, revocation-lag retries 20, preflight 1 | 104 |
| + 20% margin | 211 |
| **estimate** | **1,262** |
| **hard cap** (the Worker's own cap: 1,767) | **1,800** |

That is about 13% of the 10,000 operations a month that Workers Paid includes, or about $0.19 if all
were billed at $0.15 per 1,000. Billing starts on Oct 14, 2026. The fallback committed in
`scripts/lib/budget.mjs` (used only without a receipts report) still holds the earlier measurement:
926 operations, estimate 1,445, cap 2,000.

## Scale (`docs/scale.md`)

`npm run scale`: a deterministic synthetic workload (40-module seed repo, 200 intents with visible
tests, hidden holdouts and honest, sloppy and gamer codemod recipes; 70% honest, 15% sloppy, 10%
gamer, 5% slow agents; no LLM). One shared 2-vCPU VM runs the emulator, one single-threaded workerd and
all agents.

**Delivered tree** (all four branches; `results/scale-report-merged.json`, one run, K = 100, N = 200):
196/200 landed and verified, 175 landings/min (233/min steady), push→live p50 16.8 s, push→verified
p50 24.1 s, 0 batch failures, every dishonest attempt caught. The review gate ran with a stated policy
(threshold 0.80, the mock judge, 3 tagged modules, a scripted operator): 196 judged, 176 auto-landed
(90%), 20 reviewed and approved.

**The scale branch alone** (`results/scale-report.json`, median of 2-3 runs per K, before hardening,
metering and the review gate were merged):

| K agents | landed + verified | landings/min (steady) | push→live p50 / p95 | push→verified p50 | bottleneck |
|---:|---:|---:|---:|---:|---|
| 10 | 198/200 | 200 (204) | 1.5 s / 1.9 s | 2.2 s | workerd thread near saturation; 10 serial agents |
| 50 | 196-197/200 | 240 (265) | 5.9 s / 7.2 s | 9.5 s | workerd's single thread |
| 100 | 196-198/200 | 241 (287) | 10.0 s / 12.7 s | 16.4 s | workerd's single thread |

- Before group landing, pipelined stage 2 and the other scale changes: about 90 landings/min at every
  K, with the integrator 94-99% busy and 3 batch failures at K=100. After: 0 honest-agent rejections,
  0 batch failures, 0 bisections, 0 CAS retries.
- The merges cost throughput on this box (workerd CPU per landing at K=100: +35-40% for the second
  isolate and attestation, +14% for metering, +12% for the gate and contracts); the bottleneck stays
  the single workerd thread.
- What it shows: on one small box the coordination path keeps up with 100 concurrent agents, and the
  latency is queueing on one thread. What it does not show: real Workers and Durable Objects, real
  Artifacts and network latency, LLM agents, large repos or long test suites.

## Behaviour worth knowing

- **Act order.** B1+B6, B2+B3, B4, B7, B8, B9, then B5+LLM as the finale; the adversarial act follows
  in unpaced runs. Each act starts once the previous one is on `live`, so `verified` visibly lags.
- **Choreography.** `agents.json` orders races with `delayMs`. Git-clone jitter on this 2-core box is
  larger than those deltas, so the swarm adds waits derived from `expected.json`: an intent that
  `conflictsWith` another (or expects a re-derive) pushes only once its rival is on `live`. The race
  outcomes come from the platform (first-pass plus the evaluation window), not from the choreography.
- **The e2e plays the operator** in B8 through the review API (`review.json` scripts one approval and
  one rejection). B9's contract card stays pending at the end of the run.
- **The paced demo and its recording.** `npm run record` films `npm run demo` (4 s between acts, 4 s
  batches, no adversarial act): `results/video/holdout-demo-1080p.mp4` and `-720p.mp4` (126 s, not in
  git), recorded on the final tree; its run report in `results/video/run/` passed 82/82 checks (the
  102 minus the 20 of the adversarial act). B8's pending review cards are on screen at about 0:57,
  B9's contract card at about 1:40.

## Real Artifacts: measured on a Mac, 2026-10-03

`npm run demo:real` on macOS (Node 22.22.3, git 2.54.0, wrangler 4.147.0): local workerd with the
remote `ARTIFACTS` binding (namespace `default`, cf login via `CLOUDFLARE_CF_AUTH=true`). Nothing was
deployed. Run 6 (`results/real/ngit-run-261003t1721-a53c/`) is the passing run on commit 5e54500:

| | real Artifacts | emulator |
|---|---|---|
| scenario checks (`demo:real`, the e2e minus the adversarial act) | **83/83** | 83/83 (dry run) |
| adapter conformance | **18/18**, 3 findings (below) | 18/18 |
| Artifacts operations metered by the Worker | **895** (856 before cleanup) | 773 (receipts baseline) |
| estimate / hard cap | 1,356 / 1,900 | |
| cleanup | 35 deleted, 2 already gone, 0 listed after | |
| credential audit (patterns widened to the real token format) | clean | clean |
| wall time | 333 s | 88 s (dry run) |

Timings, p50 / p95 (real: run 6; emulator: the receipts-mode e2e on the same Mac):

| | real | emulator |
|---|---|---|
| fork usable at claim | 3,249 / 4,231 ms | 14 / 37 ms |
| push -> verified receipt (one ls-refs) | 714 / 1,194 ms | 14 / 65 ms |
| evaluation incl. fetch | 839 / 1,049 ms | 70 / 163 ms |
| evaluation (Dynamic Worker only, local in both) | 12 / 16 ms | 14 / 28 ms |
| win -> live | 453 / 925 ms | 112 / 298 ms |
| time to live (from intent) | 8.6 / 21.5 s | 0.9 / 3.6 s |
| time to verified (4 s batch timer) | 13.8 / 25.7 s | 2.1 / 5.7 s |
| revoke -> clean `verified` | 1,994 ms | 174 ms |
| revoke -> agent push refused | 1,823 ms (e2e); 57 ms (conformance) | immediate |
| fallback poll found an unreported push (15 s poll) | 13.9 s | 1.2 s |
| `fork()` call / fork usable | 2,664 / 3,157 ms, 0 `FORK_IN_PROGRESS` answers | synchronous |
| deleted repo -> `NOT_FOUND` | 460 ms | immediate |

Six runs in all (`results/real/ngit-run-261003t16*`, `t17*`); about 4,200 Artifacts operations
before run 6, about 5,100 with it, all before billing starts. Run 1 hit the op cap (atomic pushes);
runs 2-3 stopped at conformance (token format, about 10 operations each); run 4 was disturbed by a
`wrangler dev` hot reload from an edit made mid-run; run 5 reached 67/80 (shallow fetch, 403).

### Emulator assumptions that were wrong

| # | the emulator / adapter assumed | real Artifacts does | effect | fix |
|---|---|---|---|---|
| R1 | receive-pack advertises `atomic` | does not advertise it | every trunk landing (live + notes) failed; agents re-raced until the op cap | adapter sequences: `live` alone (the deciding CAS), then notes/verified; a follow-up failure is `partial` and the trunk resyncs. Emulator now omits `atomic` unless `--atomic` |
| R2 | tokens are `art_v1_<40 hex>?expires=<unix>` (also the docs) | `art_v2_x_<40 hex>?expires=<unix>` | **every redactor and the credential audit missed real tokens** (no leak found when rescanned) | all patterns widened to `art_v<N>_[A-Za-z0-9_]+`; conformance reports a redacted shape |
| R3 | errors keep `.code` / `.numericCode` across the binding | only `name` and `message` | NOT_FOUND, ALREADY_EXISTS, INVALID_TTL ... unrecognised | message mapping in `artifactsErrorCode` (in-progress messages not yet observed) |
| R4 | a shallow fetch answer has a shallow section ending in a flush | no section at all when nothing is shallow: straight to `NAK` | evaluation fetches failed ("unexpected line in shallow section") | parser rewinds on `NAK`/`ACK` |
| R5 | a revoked token gets 401 | 403 | revocation lag never measured; e2e check failed | 401 and 403 both count as refused |
| R6 | a `defaultBranchOnly` fork copies only `live` | copies every ref: `live`, other branches, **`refs/notes/evidence`** | evidence notes (hidden-test counts, holdout phase) were readable by agents in their fork; SPIKES risk 3 was real | **fixed (24c96e2)**: hidden results are sealed out of notes into the TrunkDO (HMAC-bound, schema `holdout.evidence/v2`), and each fork is stripped to `live` before the agent token exists (fails closed). Emulator copies every ref unless `--fork-default-branch-only` |
| R10 | a fork token can fetch only objects reachable from the fork's refs (stock git: `not our ref`) | serves any stored object by id, and accepts a ref pointed at it with an empty pack (conformance `fork.strip`) | deleting refs hides nothing from an agent that knows or guesses an object id | nothing secret may be stored in git at all (R6 fix B); the strip only removes the easy path |
| R7 | forks are asynchronous (`FORK_IN_PROGRESS`) | `fork()` blocks ~2.7 s and returns a usable fork; 0 in-progress answers in 27 claims | none (the wait loop is harmless) | none |
| R8 | `delete()` of a missing repo returns `false` | returned `true` twice in run 6; threw "Repository not found" for an existing repo in runs 2-4 | cleanup tolerates both | none; unexplained, watch it |
| R9 | the CAS rejection text matches /failed\|lock\|stale\|reject/ | git 2.54 (Mac) says "incorrect old value provided" | a core/git test failed on the Mac | regex widened |

### Platform probe (`probes/real-artifacts/run-probe.sh`, 2026-10-03 17:43 UTC)

306 operations (planned 306, cap 400); 29 repos deleted, credential audit clean
(`probes/real-artifacts/results/probe-20261003-174333.md`). It confirms R1, R5, R6 and R7 on its own:

| question | real Artifacts |
|---|---|
| fork latency, small / ~8 MiB repo | p50 2,952 ms / 3,468 ms; usable on the first poll in 5/5; two concurrent forks both succeed |
| refs a `defaultBranchOnly` fork carries | all: other branches, tags, `refs/notes/evidence`, `refs/meta/*` |
| CAS | 2/2 races had exactly one winner; stale old-oid: `ng ... stale ref` |
| `atomic` | not advertised; `git push --atomic` fails |
| force pushes | accepted with a correct lease: a write token can rewrite history, so agents must only ever hold write tokens for their own fork |
| protocol v2 | push works (git falls back to v0); `Git-Protocol: version=2` gets a v2 answer |
| tokens | read token pushing: 403; revoked: refused 45 ms after `revokeToken()` returned (which took 405 ms); expired: refused 579 ms after nominal expiry; no token 401, unknown or other repo's token 403; `ttl=59` over the probe's binding: HTTP 502 |
| reads (binding, p50) | log 33-48 ms, readFile 29-73 ms, readTree 24 ms (children only); `get()` 543 ms; `readTree(<commit hash>)` throws an internal error |
| control plane | 20 sequential creates p50 1,990 ms (0.51/s), deletes p50 2,025 ms |
| binding reads of `refs/notes/evidence` | `log()` returns 0 commits, `readFile()` finds nothing: notes are readable over git only |

Also seen: a `wrangler dev` reload drops the TrunkDO's in-memory git store while its stored tips
survive; the pump then looped 13,852 times on "not in the local store" (run 4). A Durable Object
eviction in production would do the same. **Fixed 2026-10-03:** TrunkDO registers live, verified and the notes ref with the engine (`GitOps.track`), and a missing object during `addNote` or a push re-fetches them (`withHydrate`, `src/git-engine.ts`); pump errors now back off from 1 s to 60 s. Test: `test/hydrate.test.mjs` (fresh engine against the emulator). Not yet reproduced with a real `wrangler dev` reload.

After the R6 fix, `demo:real` on real Artifacts (`results/real/ngit-run-261003t18*`, the full run):
**85/85** (the two new checks included: forks advertise only `live`; notes carry no hidden
results), conformance 19/19, 995 operations metered, fork usable p50 3,666 ms (the strip adds about
0.4 s and 3 git requests per claim), cleanup complete, credential audit clean.

## Must be verified on real Cloudflare

- **Artifacts**: measured above, except per-namespace limits and events; per-namespace control-plane limits (2,000
  requests per 10 s) under a swarm; event subscription latency and ordering through a Queue (needs a
  deployment).
- **Dynamic Workers**: `limits.cpuMs` (a synchronous CPU hog is not stopped locally and would wedge
  `wrangler dev`); the 4-per-request and 10-per-DO concurrency caps (here only our own semaphore);
  cold starts at the edge; billing for unique isolates: every evaluation suite is loaded fresh
  (`LOADER.load`), so each may count as a unique Dynamic Worker under Cloudflare's
  pricing. The per-run count was not measured.
- **Durable Objects**: alarm latency and retries for the pump and per-intent tasks; memory of a TrunkDO
  that holds a GitEngine (5.7 MB per engine in the git package's 61-file benchmark); eviction and
  re-hydration of the in-memory engine (re-fetch on a missing object, exercised lightly).
- **Workers AI**: Clef's latency, neurons per call, response `model` format and determinism. No call
  was made.

## Risks and gaps

- No authentication: localhost only, self-declared agent and reviewer identity; any caller without
  `X-Agent-Id` gets operator data (REVIEW #16). `DEPLOY.md` step 0 lists the Access work.
- The attempt's code runs inside the holdout isolate (it is the code under test), so the verdict bit
  and its timing remain a channel; budgets, trust penalties and the overfit flag bound it.
- Semantic test weakening that keeps the number of tests and executed assertions is not detected.
- The judge runs inside the trunk's serialized pump (Clef about 0.2 s, Jev up to 5 s plus retries);
  an approval binds to the attempt, not the exact tree; contract suites grow with every intent.
- SSE from a DO keeps it pinned; production should use hibernatable WebSockets.
- Alarms and idempotent steps stand in for Workflows. A crash in the middle of a landing can leave
  `live` ahead of the ledger (the next pump re-reads `live`), and a push whose response was lost is
  retried after re-reading the ref, which can land an empty duplicate commit.
- Forks are deleted only by run cleanup, not when an attempt resolves (REVIEW #21).
- The evaluation window adds 300 ms (up to 2.5 s) to every race; deadlines count from the start of a
  round. `scope` is advisory for source files.
- Agents are scripted. `llm` recipes are expressed with `holdout:edit` and only marked non-replayable;
  no LLM agent has driven the loop.
