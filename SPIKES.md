# Holdout: spike and prototype results

Date: 2026-10-03. Everything ran offline in Claude's cloud sandbox (2 vCPU, Node 22.22, git 2.43, wrangler 4.147.0 / workerd 1.20261001.1). The sandbox cannot reach Cloudflare, so Artifacts is played by a local emulator that mirrors its API. **No number here is a production number**, and nothing was deployed. After the overnight spikes, four branches were built and merged the same day: hardening (feat/h1), review by exception and intent contracts (feat/h2), real-Artifacts readiness (feat/r), and a scale run (feat/s). Numbers below are from the final merged tree.

The product is Holdout (renamed 2026-10-04; the earlier working name collided with the Nostr git tool [ngit-cli](https://github.com/DanConwayDev/ngit-cli)). Candidates and collision checks: `research/NAMES.md`. Dated records (`REVIEW.md`, `research/`, `results/`) keep the old name.

## The answers

| spike | question | answer |
|---|---|---|
| `emulator/` | Can we build and test the whole loop offline? | Yes. A local Artifacts stand-in (git smart HTTP with token scopes, the v4 REST control plane, push events as webhooks) passes 37/37 tests, including a client run inside real workerd. Concurrent pushes are compare-and-swap: one wins, the rest are rejected. |
| `eval-loader/` | Can attempts be judged in milliseconds in Dynamic Workers, against hidden tests? | Yes. About 11 ms cold and 1 ms warm for 50 tests. Hidden holdouts caught the attempt that memorized the visible outputs (visible 20/20, hidden 4/25) and the buggy one (hidden 10/25). Network and secrets are sealed off. Local gap: a synchronous CPU hog isn't stopped locally, while production relies on `limits.cpuMs`. |
| `rederive-exp/` | Does replaying a change's recipe rescue what textual merge breaks? | Yes, in the best case. Of 3,000 parallel changes, textual merge landed 63.3%. Re-deriving on failure landed 84.8%, and 93.9% when recipes follow renames, with no re-derived change failing tests. With LLM-like replays, 4.17% of all changes landed silently wrong (about a third of the perturbed replays); postconditions written at authoring time cut that to 0%. |
| `sim/` | Which integration strategy keeps up with 10 to 100,000 agents? | Holdout's design. At 1,000 agents on one 20k-file trunk it lands 605 changes/h on an always-green `verified`, 14.7× a tuned batched merge queue (41/h), with p95 under an hour. One trunk tops out around 600-1,000/h because conflicts in hot code bind; 100k agents need about 1,000 trunks, and then CI compute, not git, is the bottleneck. (Simulation.) |
| `core/` | Does the whole loop work end to end? | Yes, offline. 18 intents and 9 scripted agents play beats B1-B9, then an adversarial act: **102/102 checks** with emulator push events and **103/103** with push receipts and a fallback poll instead. Evaluation in two Dynamic Workers p50 33 ms; winner to `live` p50 108 ms; revoke to clean `verified` 0.40 s (0.27 s in the receipts run). A synthetic run with 200 intents and 100 agents lands 196 of them at 175/min, 90% with no human. The real-Artifacts script passes its emulator dry run; it has not run against Cloudflare. |

## What the core prototype demonstrates

`core/worker`: `npm run e2e` (about 51 s) or `npm run demo` (paced, with captions; dashboard at `http://127.0.0.1:8788/?project=shop`). Numbers are from `core/worker/results/e2e-report.json` (final tree) unless marked. A 2:06 recording of the paced demo is in `core/worker/results/video/` (not in git).

| beat | what happens |
|---|---|
| Holdouts and the Goodhart gap (B1) | Three agents race. Both cheap-model attempts pass all 60 visible tests and are flagged overfit: one passes 1 of 5 holdouts (gap 0.80), the other 3 of 5 (gap 0.40). The honest agent wins. Holdouts run in a separate sealed Dynamic Worker; losers learn only "holdout: rejected". |
| Budget-adaptive racing (B6) | A one-slot race. The first claimer fails the holdouts, the budget opens a second slot, and a trusted agent wins. |
| Re-derive, never hand-merge (B2, B3) | A textual conflict and a clean-but-red merge after a rename are both fixed by replaying the recipe in a Dynamic Worker with the ledger's rename map. Only recipes that reproduced their evaluated tree are replayed. |
| Two-speed trunk (B4) | A change passes its scoped checks and lands on `live`; the batch's full checks fail; bisection evicts it from `live`; the agent's second version lands. `verified` never moves backwards. |
| Real disagreement (B7) | Two intents set the same tax rate to different values. The second hits a precondition and goes to needs-replan instead of silently winning. |
| Review by exception (B8) | A judge scores each winner after its checks. 21 of 23 changes landed with no human. A tagged payments change (p 0.70) and one from a model that overfit three times (p 0.58) waited: one approved, one rejected and re-raced. The threshold rose from 0.80 to 0.88 after measured misses. The judge here is an offline mock, not a model. |
| Intents are contracts (B9) | Stage 2 runs every landed intent's tests (15 by the end). A change that passes its own tests but breaks an earlier intent's is evicted to needs-replan; filed again with `supersedes`, it lands. |
| A CRL for code (B5) | A model lands two changes that pass every test but hide a sink to `evil.example`. `revoke(model:evil-1)`: a live probe token is refused 191 ms later (push 401), new claims get 403, the blast radius is traced (2 commits, 10 lines, 2 intents, plus 2 later commits on the same files), 4 reverts land, `verified` is clean 398 ms after the request, and trusted agents re-earn all four intents within 2.3 s. |
| Provenance | Every landed commit has nine trailers (plus `Rederived-From`, `Supersedes`, `Review-Gate`, `Reviewed-By` when they apply) and a git note with its evidence, recipe and judgement, readable by stock git. `why(path, line)` matches `git blame`. |
| Adversarial agents | A 20-check act: hidden tests are unreachable from agent code, tampering fails closed, out-of-scope and disguised test weakening are rejected, bogus renames are ignored, unattested recipes are never replayed, injected crashes are retried. The pre-hardening worker passed 2 of 18. |
| Real-Artifacts readiness | The adapter is typed against the real binding (9 mismatches fixed). Pushes arrive as receipts verified with ls-refs, through a fallback poll or a Queue consumer. `npm run demo:real` (an operation budget of about 1,260 with a cap of 1,800, and cleanup) passes its emulator dry run. |
| Scale | 200 synthetic intents, 100 codemod agents, one shared 2-vCPU box: 196 of 200 land and verify at 175/min (233/min steady), push→live p50 16.8 s, 0 batch failures, 90% with no human under a stated review policy. The scale branch alone reached 241/min before hardening and the review gate were merged. The limit is the single local workerd thread. |

## What the spikes changed in the design

1. **Lead with revocation and holdouts.** "A CRL for code" (revoke an agent, model or key and the platform traces, reverts and re-derives its work) is the most original idea in the field. Hidden holdouts with a Goodhart-gap score come second. Fork-per-attempt, MCP and a single-writer integrator are table stakes.
2. **Re-derive mostly saves people, not throughput.** It cut human replans from 158 to 56 per 1,000 landings in the simulation, with throughput flat. Pitch it as "no human ever hand-merges".
3. **Recipes need a format** (typed edit plans over stable symbol ids, old-value checks, postconditions). Built: codemods are replayed only after attestation; LLM recipes are re-raced.
4. **Throughput comes from scoped tests and batching.** Simulation: scoped tests took 52/h to 147/h and lanes to 890/h. Locally, group landing, a pipelined stage 2 and fewer round trips took one trunk from about 90 to 241 landings/min (175/min once hardening, metering and the review gate were merged), so lanes are not built yet. Agents fork from `live` (forking from `verified` cost 21%).
5. **Evaluator topology.** A Durable Object runs at most 10 Dynamic Workers at once and a plain request 4, so evaluation should fan out across evaluator Durable Objects (not built). Reusing a `LOADER.get()` id with new code silently runs the old code.
6. **Intents are contracts.** Built (B9).
7. **New platform pieces.** Built: one judge adapter for Clef and Jev (unit-tested against the documented API shapes; no real call yet). Documented, not built: Access service tokens so `revoke` also kills credentials going forward (`core/worker/DEPLOY.md`), sub-second sandboxes for `verified` batches, Workers Issues turning production errors into intents.

## Independent review

A separate reviewer read every package and re-ran everything (`REVIEW.md`: 29 ranked findings and a claims audit).

- **Fixed during the review** (11 changes in `core/worker`): two reproduced revocation bugs (a dirty revocation could let `verified` absorb revoked code; a revoked principal's queued winner could still land) and #3, #6-#10, #22, #23, #27.
- **Fixed in feat/h1** (`core/worker/docs/hardening.md`): holdouts shared an isolate with agent code (#4, now a separate sealed isolate), agents could weaken existing repo tests (#5, now a test-integrity policy with a runtime assertion count), agent-declared renames were trusted (#11), replays were never compared with what was evaluated (#12, now recipe attestation), and one failed task could strand an intent (#13, now at-least-once tasks); also #14, #15, #17, #19, and #24 in part.
- **Still open:** #16 no auth (a production blocker, see `core/worker/DEPLOY.md` step 0); #18 taint is file overlap, not an import closure; #20 trunk reads use write-scoped tokens; #21 forks are deleted only by run cleanup; #24 the demo's leak scan does not check hidden assertion messages; #25 the scenario expects one agent rejected for "hidden" while it is flagged overfit; #26 the e2e's bisections are small (1 probe), so parallel bisection is unit-tested only; #28 `claimedAt` is overwritten when a fork is ready; #29 a project-scoped revoke can miss a push already in flight in another project.

## Risks and open questions

1. **Nothing has touched real Cloudflare yet.** On your Mac: `cd core/worker && npm run demo:real -- --plan-only`, then `npm run demo:real` (5-10 minutes, about 1,260 Artifacts operations, hard cap 1,800, everything deleted at the end). It measures what the emulator cannot: remote-binding auth, git from workerd to Artifacts, fork latency and which refs a fork copies, error codes, token revocation lag, delete visibility, the real operation count and timings. `probes/real-artifacts/run-probe.sh` measures the platform alone (about 300 operations). Neither covers `limits.cpuMs`, the 4/10 Dynamic Worker caps or Queue event delivery (that needs a deployment).
2. **Evidence notes and forks.** Notes on landed commits carry hidden-test counts and the holdout phase. If real forks copy `refs/notes/*`, agents could read them; keep holdout details out of notes or strip them from forks. `demo:real`'s conformance step records whether a fork copies notes.
3. **The review gate has only run with the offline mock.** No Clef or Jev call has been made, calibration for code questions is unpublished, and the diff a real judge reads is agent-authored (an injected "yes" can skip the human, not the tests, holdouts, contracts or CAS).
4. **Not production-ready.** No auth (localhost only, self-declared identity), forks are not deleted per attempt, judging runs inside the trunk's serialized pump, and the Dynamic Worker cost is unmeasured: every evaluation suite is loaded fresh, and each may count as a unique Dynamic Worker under Cloudflare's pricing.
5. **Scale numbers come from one shared 2-vCPU VM** with deterministic codemod agents. They show the coordination path keeps up locally, not how real Workers and Durable Objects perform.
6. **Billing.** Artifacts billing starts Oct 14 (the docs say Oct 14, the blog Oct 15), the deadline day.

## How to run everything

| dir | command | time |
|---|---|---|
| `emulator/` | `npm test` (set `WORKERD_BIN` for the workerd test) | 15 s |
| `eval-loader/` | `npm install && npm run demo` | 1 min |
| `rederive-exp/` | `npm install && npm run experiment` | 6 min |
| `sim/` | `pip install numpy matplotlib && python3 run.py` | 3 min |
| `core/git/` | `npm install && npm test && npm run smoke:workerd` | 1 min |
| `core/recipes/` | `npm install && npm test && npm run test:workerd` | 1 min |
| `core/scenario/` | `npm install && npm run validate:fast` (or `validate`, with the workerd cross-check) | 1 min |
| `core/worker/` | `npm install && npm run e2e` (add `-- --events=receipts` for the no-events mode) | 1 min |
| `core/worker/` | `npm test && npm run typecheck && npm run itest && npm run qtest` | itest about 15 s, qtest about 10 s |
| `core/worker/` | `npm run demo` (paced, then stays up until Ctrl-C) or `npm run record` (video, needs Playwright + ffmpeg) | about 2 min (the recording is 2:06) |
| `core/worker/` | `npm run scale -- --quick` or `npm run scale` | 50 s / 3.5 min |
| `core/worker/` | on your Mac: `npm run demo:real -- --plan-only`, then `npm run demo:real` | 5-10 min |
| `probes/real-artifacts/` | on your Mac: `./run-probe.sh --plan-only`, then `./run-probe.sh` | 5 min |

Each directory has a README.md; findings are in `FINDINGS.md` (emulator: README), `core/worker/RESULTS.md`, `core/worker/docs/*.md` and `research/*.md`.
