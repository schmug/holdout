# Holdout Worker: the control plane

The Worker turns pushes from many agents into a trunk you can trust. Every agent races in its own
Artifacts fork. Every attempt is judged in milliseconds by two Dynamic Workers: a visible run (the
repo's tests, the intent's visible tests, the agent's postconditions) and a sealed holdout run with
**hidden tests the agent never sees**. A winner passes a **review gate** (a decision judge decides
whether a human must read the diff), then lands on a **two-speed trunk**: `live` in about a second,
`verified` after batched full checks that also run every landed intent's tests, with parallel
bisection. Conflicts are **re-derived** by replaying the winner's attested recipe instead of
hand-merged. Every landed line carries a receipt (trailers, a git note with the evidence, a ledger
row) that makes it **revocable**: `revoke(model:X)` traces the blast radius, reverts it, cleans
`verified` and lets trusted agents re-earn the work.

> Agents don't merge code. They land evidence, and evidence can be revoked.

This is an **offline spike**: it runs
against the local Artifacts emulator (`../../emulator`) and `wrangler dev --local`; a script to run it
against real Artifacts exists but has not been run against Cloudflare. Read next:

- [RESULTS.md](RESULTS.md): measured numbers, what the e2e checks cover, what still needs real Cloudflare
- [../DESIGN.md](../DESIGN.md): the contract (evaluation, gate, landing, contracts, revocation, adapter)
- [docs/hardening.md](docs/hardening.md), [docs/review-by-exception.md](docs/review-by-exception.md),
  [docs/real-artifacts.md](docs/real-artifacts.md), [docs/scale.md](docs/scale.md)
- [DEPLOY.md](DEPLOY.md): production steps (documentation only; nothing deploys)

## Run it

Requirements: Node 22, git 2.43+ (with `git-http-backend`), python3 (process reaper). For
`npm run demo:real`: a Mac (or Linux) with Node 22.18+, git 2.31+, `cf auth login` done, and Workers
Paid with Artifacts.

```sh
npm install                          # also npm install in ../git, ../recipes, ../scenario (their own deps)
npm run e2e                          # scenario + adversarial act (~51 s): emulator push events -> POST /events
npm run e2e -- --events=receipts     # the same with no events: agent receipts (verified with ls-refs) + fallback poll
npm run demo                         # paced for a screen recording (4 s between acts, 4 s batches), no adversarial
                                     #   act, then stays up: open http://127.0.0.1:8788/?project=shop, Ctrl-C stops it
npm run record                       # films the paced demo (~2 min) to results/video/*.mp4 (needs Playwright + ffmpeg)
npm run dev                          # just the stack: emulator :8820 + worker :8788 (dashboard at /)
npm run swarm -- --api http://127.0.0.1:8788 --project shop   # the scripted roster against a running stack
npm test                             # unit tests (55): evidence, policy, gate, judges, adapter conformance, queue
npm run itest                        # Worker-only integration test on its own fixture
npm run qtest                        # Queue consumer test (synthetic cf.artifacts.repo.pushed messages)
npm run typecheck
npm run build:prod                   # wrangler deploy --dry-run with wrangler.production.jsonc (no deploy)

# real Artifacts, from your Mac (docs/real-artifacts.md); nothing is deployed
npm run demo:real -- --plan-only     # operation budget only (about 1,260, cap 1,800); touches nothing
npm run demo:real                    # preflight, budget, confirm, paced run (5-10 min), cleanup, audit, summary
npm run demo:real -- --emulator --yes  # the same flow offline; the numbers mean nothing
npm run demo:real -- --cleanup-stale # only if a run died: lists holdout-run-* repos, asks, deletes them

# scale (docs/scale.md)
npm run scale -- --quick             # N=60 intents, K=10,30 agents: about 50 s
npm run scale                        # N=200, K=10,50,100: about 3.5 min
```

The e2e plays the acts in this order: B1+B6 (holdouts, budget), B2+B3 (re-derive), B4 (two-speed
trunk), B7 (disagreement), B8 (review by exception: the e2e plays the operator through the review
API), B9 (intent contracts), B5+LLM (revocation finale). Each act creates its intents and starts once
the previous act is on `live`, so `verified` visibly lags `live`. Unpaced runs then play the
adversarial act on project `harden` (`scripts/lib/adversarial.mjs`). The e2e narrates each act on the
dashboard (captions) and captures `results/dashboard-*.png` when a local Playwright/Chromium is
available. `demo:real` runs the e2e with `--external` in receipts mode against a Worker on real
Artifacts, without the adversarial act.

Everything local is offline: wrangler runs with metrics and `cf.json` fetching disabled, and the
Worker answers only requests addressed to localhost. Each run gets a fresh emulator data directory
and fresh Durable Object storage, and every process the scripts start is stopped at the end
(`scripts/reap.py` reaps the workerd children wrangler leaves behind).

## Architecture

```mermaid
flowchart LR
  subgraph Agents["agents (Node + git CLI, or MCP clients)"]
    A1[alice] & A2[bob] & A3[mallory]
  end
  subgraph Worker["Holdout Worker (workerd)"]
    API[HTTP API + MCP<br/>localhost only]
    EV[/events webhook · queue consumer · receipts · poll/]
    I[IntentDO<br/>one per intent<br/>claims · racing · evaluation · winner]
    T[TrunkDO<br/>one per project<br/>review gate · stage 1 live · stage 2 verified<br/>contracts · bisection · revocation · why]
    L[(LedgerDO<br/>SQLite: landings · principals · CRL<br/>renames · tokens · op meter · repos)]
    R[RadarDO<br/>event log · dedupe · SSE]
    DW{{Dynamic Workers<br/>visible run · sealed holdout run<br/>recipe replays · bisection probes}}
    J[[judge: Clef via Workers AI<br/>or the offline mock]]
    UI[dashboard /]
  end
  subgraph Artifacts["Artifacts (emulator offline)"]
    TR[(project<br/>live · verified · notes)]
    OR[(project--oracle<br/>hidden tests)]
    F[(project--att_*<br/>one fork per attempt)]
  end
  A1 -- claim --> API --> I
  I -- fork + 15 min token --> F
  A1 -- git push live --> F
  A1 -- receipt --> API
  F -- push event / ls-refs --> EV --> I
  I -- evaluate --> DW
  T -- read hidden tests --> OR
  I -- winner --> T
  T -- judge --> J
  T -- merge · re-derive · checks --> DW
  T -- CAS push + evidence note --> TR
  T --> L
  I & T --> R -- SSE --> UI
```

### The loop

1. **Intent.** `POST /intents` stores the goal, scope, budget, risk, `supersedes` and visible tests in
   an `IntentDO`; hidden tests go to the `<project>--oracle` repo, which only the Worker reads. No
   endpoint returns them.
2. **Claim.** `POST /intents/:id/claim` checks the CRL (403), the budget (409), admission control
   (429 + `Retry-After`) and the operation budget (503). It forks the trunk
   (`<project>--att_<tag>_<n>`, `live` only) and hands out a write token for that fork, TTL 15 minutes.
3. **Push.** The agent pushes to `live` on its fork with `.holdout/recipe.mjs`, `.holdout/meta.json` and
   optionally `.holdout/post.test.js`, then sends a receipt (`POST /attempts/:id/pushed`). The Worker
   learns of the push from the receipt (verified with ls-refs), an Artifacts event (webhook or
   Queue) or its fallback poll; each push is evaluated once.
4. **Evaluate.** The IntentDO replays the recipe at the base (attestation), applies the
   test-integrity policy, and runs one suite as two Dynamic Workers: the visible run, and a sealed
   holdout run that returns counts only. The evidence records visible and hidden pass rates, the
   **Goodhart gap** (visible rate − hidden rate; 0.25 or more flags `overfit` and lowers the agent's,
   model's and key's trust), attestation, test policy and flags. Agents see their visible failures
   and one bit for the holdouts.
5. **Winner.** First passing attempt wins; passes within the tie window (300 ms) compete on smaller
   diff, then trust, then push time; the window waits up to 2.5 s for earlier claimants. Losers are
   cancelled and every token of the intent is revoked.
6. **Review gate.** After the winner's merge and fast checks, the judge returns p(land without
   review). At or above the project's threshold (0.8 by default) it lands; below, it waits in the
   review queue for an operator. The threshold rises after measured misses (evictions, contract
   breaks, revocations) and relaxes slowly.
7. **Stage 1 → `live`.** The `TrunkDO` (the trunk's only writer) re-checks the CRL, 3-way merges onto
   the live tip excluding `.holdout/`, runs scoped checks (scoped repo tests plus the intent's visible,
   hidden and postcondition tests), and lands a squash commit with provenance trailers by
   compare-and-swap push, then writes the evidence note. A textual conflict or a failed check
   triggers **re-derive** (attested codemods only); `NeedsReplan` sends the intent to re-plan;
   `llm`/`manual` recipes are re-raced.
8. **Stage 2 → `verified`.** When `batchSize` commits are on live or the batch timer fires, the newest
   live commit gets every repo test plus the **contracts** of every landed, non-superseded intent.
   Green fast-forwards `verified`. Red runs parallel prefix bisection (up to 4 probes per round) and
   rebuilds live without the culprit; a culprit that broke another intent's contract goes to
   needs-replan with a contract review card; `verified` never moves backwards.
9. **Provenance.** Trailers `Intent-Id, Attempt-Id, Agent-Id, Model, Key-Id, Recipe, Evidence, Base,
   [Rederived-From], [Supersedes], [Review-Gate], [Reviewed-By], Landed-By`; a JSON note in
   `refs/notes/evidence` (evidence, recipe source, postconditions, attestation, judgement; its
   SHA-256 is the `Evidence:` trailer); a `LedgerDO` row. `GET /why` maps a line through first-parent
   blame to all of it.
10. **Revocation, a CRL for code.** `POST /revoke {principal}` adds a CRL entry, kills the principal's
    live tokens (pushes get 401, claims get 403), computes the blast radius (landed commits naming the
    principal, commits re-derived from them, lines blame still attributes to them, later commits on
    the same files), pauses stage 2, reverts newest-first on live, runs full checks and contracts,
    fast-forwards `verified` to the cleaned tip and re-opens the affected intents without the revoked
    principals. A dirty revocation keeps stage 2 paused for an operator.

## HTTP API

Spike auth: none. "Operator" means a request without `X-Agent-Id`; operator routes answer 403 when
the header is present. Everything answers only on localhost. `DEPLOY.md` step 0 maps these groups onto
Cloudflare Access (operators: people in an operator group; agents: one service token each).

### Agent routes

| route | |
|---|---|
| `GET /intents?project&status=open` | listing: id, key, title, status, round, slots, excluded (no tests) |
| `GET /intents/:id` (with `X-Agent-Id`) | the agent view: visible tests, no hidden counts |
| `POST /intents/:id/claim {agentId, model, keyId}` | `→ {attemptId, intentId, remote, token, tokenExpiresAt, base, branch, round, intent, feedback, receipt, symbols, attemptSecret}`; 403 revoked or excluded, 409 no slot, 429 admission, 503 fork failed or op budget spent |
| `POST /attempts/:id/pushed {commit, pushedAt?}` | needs `X-Attempt-Secret` (all three `/attempts` routes; 401 missing, 403 wrong). Push receipt: 202 accepted, 200 duplicate, 409 commit not on the fork, 400 malformed |
| `GET /attempts/:id` | `{status, feedback}`: visible failures in full, `holdout: passed / rejected / not-run`; `?wait=ms` long-polls up to 25 s |
| `POST /attempts/:id/abandon {reason}` | give an unpushed attempt back (for example after a failed precondition) |
| `/issues[...]` | issue tracking in LedgerDO, zero Artifacts operations: create, list, get, claim (409 when held), comment, close, promote, export/import. See `docs/issues.md` |
| `POST /mcp` | MCP over Streamable HTTP (JSON responses): `list_intents`, `claim_intent`, `report_push`, `attempt_status`, `why`, `create_issue`, `list_issues`, `get_issue`, `claim_issue`, `close_issue`, `reopen_issue`, `comment_issue` |
| `GET /trunk/:project`, `GET /why?project&path&line&ref=verified` | open to both; `why` shows hidden counts and the gap to operators only |

### Operator routes

| route | |
|---|---|
| `POST /projects {name, seed: {files}, config?}` | creates `<name>` (live + verified) and `<name>--oracle`; config: `batchSize` (3), `batchTimerMs` (2000), `maxInFlight` (8), `groupSize` (16), `review` (below) |
| `GET /projects`, `GET /projects/:name` | list, trunk state |
| `POST /intents {project, title, goal, scope, budget, visibleTests, hiddenTests, key?, risk?, supersedes?}` | `→ {intentId}`; budget: `maxAttempts` (6), `initialSlots` (2), `deadlineMs` (300 s), `tieWindowMs` (300), `evalWindowMs` (2500); `risk` low / normal / high; `supersedes` keys or ids (400 if unknown) |
| `GET /intents/:id` | the scoreboard: per-attempt visible, hidden, gap, flags, attestation |
| `POST /trunk/:project/config` | batch size, timer, `maxInFlight`, `review`; `{resume: true}` un-pauses stage 2 after a dirty revocation |
| `GET /reviews?project&status=pending\|all&limit` | the review queue: cards, threshold, threshold log, stats (`humanReviews` = approvals + rejections) |
| `POST /reviews/:id/approve {reviewer, reason?}` | back through the landing pipeline (judge skipped); 409 if already decided, principal revoked or intent moved on |
| `POST /reviews/:id/reject {reviewer, reason, exclude?}` | the intent re-opens with the reason as agent feedback; `exclude` bars the author |
| `POST /revoke {principal, reason, project?}` | `202 {crlId, tokensRevoked, attemptsCancelled, blast}`; quarantine continues asynchronously |
| `GET /revocations?project` | revocation reports (blast radius, reverts, collateral, timings, outcomes) and the CRL |
| `GET /stream?project&since` | Server-Sent Events |
| `GET /api/state?project`, `GET /api/events`, `GET /api/ledger` | dashboard snapshot (`&lite=1` for many intents), event log, ledger |
| `POST /api/check?project&ref=verified[&intents=0]` | re-run every repo test and the contract suite on a trunk ref: a re-verifiable receipt |
| `POST /api/rejudge?project&commit` | re-run the judgement recorded in a commit's evidence note (hashes verified) |
| `POST /api/caption {text, beat?}` | narrate a demo beat on the dashboard |
| `GET /` | the dashboard |

Review config (`config.review`): `{enabled, judge: "auto" | "clef" | "clef-flash" | "jev" | "mock",
jury, threshold: 0.8, disagreement: 0.3, sensitive: {"src/payments/**": ["payments"]}, includePatch,
patchMaxChars: 8000, autoTune: {enabled, step: 0.02, max: 0.97, relaxStep: 0.01, relaxEvery: 10}}`.
`auto` is Clef when the `AI` binding exists (only `wrangler.production.jsonc` has it), else the mock.
`jev` needs the `TYPESAFE_API_KEY` secret.

### Internal and real-run routes

| route | |
|---|---|
| `POST /events` | Artifacts event webhook from the emulator (`?via=queue`: hand it to the local Queue, tests only) |
| `queue()` | the Queue consumer for Artifacts event subscriptions (production); same router and dedupe as `/events` |
| `GET /health` | version, harness, mode (emulator or real), namespace, repo prefix, poll interval |
| `GET /api/ops` | Artifacts operations used by kind, cap and cleanup reserve |
| `GET /api/repos?prefix` | the cleanup ledger (repos recorded before the Worker created them) |
| `POST /api/cleanup {prefix, dryRun?}` | revoke open tokens and delete every repo with the prefix (forks first) |
| `POST /api/audit-token`, `/api/audit-token/revoke` | short-lived read token for a trunk repo; only with `AUDIT_TOKENS=1` (the real-run script's audit clone) |
| `POST /api/conformance {prefix}` | run the adapter contract against the bound Artifacts |

Events (RadarDO): `project.created`; `intent.{created, won, reopened, requeued, needs_replan,
superseded}`; `attempt.{claimed, pushed, evaluating, evaluated, rejected}`; `land.{queued, live,
conflict, cas_retry, rederived, rederive_failed, revoked_dropped}`; `gate.{judged, threshold}`;
`review.{requested, approved, rejected}`; `verify.{started, failed}`, `verified.advanced`;
`bisect.{probe, culprit}`, `live.evicted`, `contract.broken`; `revoke.{requested, started,
blast_radius, reverted, clean, outcome}`; `admission.throttled`; `task.{retry, failed}`;
`trunk.{pushed, error}`; `demo.caption`.

## How the Cloudflare primitives map

| primitive | here (offline) | production shape (`wrangler.production.jsonc`, not deployed) |
|---|---|---|
| **Workers** | the control plane: API, MCP, dashboard, events router, Queue consumer, in `wrangler dev` | the same Worker behind Cloudflare Access on a custom domain |
| **Artifacts** | the emulator through an adapter typed against the real binding; `demo:real` uses the real binding through wrangler's remote-binding session | `env.ARTIFACTS` (namespace `holdout`): trunk, oracle and fork repos, repo-scoped TTL tokens, git push and fetch; tokens only ever sent to `https://<account>.artifacts.cloudflare.net` |
| **Artifacts events** | emulator webhook → `POST /events`, or none (receipts + poll) | per-repo event subscriptions → Queue → `queue()`; receipts and the poll cover attempt forks |
| **Durable Objects** | `IntentDO`, `TrunkDO`, `LedgerDO`, `RadarDO`, SQLite-backed, alarms as an at-least-once task scheduler | the same; one `TrunkDO` per project; hibernatable WebSockets instead of SSE (next step) |
| **Dynamic Workers** | Worker Loader: every evaluation (visible and holdout isolates), recipe attestation and re-derive, batch checks, bisection probes, contract suites (`globalOutbound: null`, no bindings) | the same, plus `limits.cpuMs` (not enforced locally) |
| **Queues** | a local queue for `qtest` | `holdout-artifacts-events` with a dead-letter queue |
| **Workers AI (Clef)** | not bound: the review gate uses the offline mock judge | `AI` binding: Clef as the review gate's judge (Jev over HTTPS as an optional second juror) |
| **Access** | not used (localhost guard) | operators and agent service tokens (`DEPLOY.md` step 0, not built) |
| **Workflows** | not used (alarms + idempotent steps) | candidates for durable landing and judging outside the trunk's pump |

Git operations that Artifacts does not offer server-side (fetch into memory, 3-way tree merge,
commits, notes, compare-and-swap push, blame) come from `../git` (`GitEngine`: isomorphic-git over an
in-memory fs with its own receive-pack client). Recipes run through `../recipes`
(`runRecipeInWorker`).

## Security model of the spike

- The Worker answers only on localhost; agent and reviewer identity is self-declared. Any caller
  without `X-Agent-Id` gets operator data, including hidden counts (REVIEW #16).
- Agents hold one write token for one fork, for 15 minutes; it is revoked when the attempt resolves.
  The Worker mints its own short-lived integrator and evaluator tokens and keeps them in memory. Token
  values never appear in URLs, git config, argv, logs, events or API responses (except the claim
  response that delivers one); every log line and event passes a redaction filter, and the e2e and
  `demo:real` scan their outputs for token-shaped text.
- Hidden tests live in the oracle repo and in Worker memory, and run only in the sealed holdout
  isolate under random mount paths. Agent-facing payloads carry one bit. The attempt's own code runs
  in that isolate too (it is the code under test), so the bit and its timing remain a channel.
- Attempts run in Dynamic Workers without network or bindings. A synchronous CPU hog is **not**
  stopped locally (`limits.cpuMs` is enforced only in production; `../../eval-loader/FINDINGS.md`).
- Fault-injection hooks (`faults` on `POST /intents`) work only without a real Artifacts binding.

**Production gaps** (`DEPLOY.md`, `../../REVIEW.md`): Access in front of every route, agent identity
bound to service tokens and reviewer identity from the Access JWT (not built); forks deleted when an
attempt resolves (#21); read-scoped tokens for trunk reads (#20); judging outside the trunk's
serialized pump; per-fork event subscriptions (not implemented; receipts and the poll stand in);
hibernatable WebSockets; a real run on Cloudflare before any deploy.

## Layout

```
src/index.ts          routes, localhost guard, /events, queue(), /revoke orchestration, cleanup
src/do/intent.ts      IntentDO: claims, budget-adaptive racing, receipts, poll, evaluation, winner selection
src/do/trunk.ts       TrunkDO: review gate, stage 1/2 landing, contracts, re-derive, bisection, revocation, why
src/do/ledger.ts      LedgerDO: landings, principals, CRL, renames, tokens, intents, revocations, op meter, repos
src/do/radar.ts       RadarDO: event log, webhook dedupe, SSE
src/eval/             evaluator.ts + harness.ts (from ../../eval-loader), checks.ts (split suites, evidence,
                      redaction), policy.ts (test integrity, renames), attest.ts (recipe attestation)
src/judge/            DecisionJudge: clef.ts, jev.ts, mock.ts, system-one.ts (shared validation and parsing)
src/review/           gate.ts (questions, decision, tuning, config), state.ts (gate state, tags, patch)
src/artifacts.ts      Artifacts adapter (real binding or emulator), prefix guard, op meter, git origin rules
src/conformance.ts    the adapter contract (npm test, POST /api/conformance)
src/events.ts         event envelope parser and router for /events and queue()
src/git.ts, git-engine.ts         GitOps interface + adapter over ../git's GitEngine
src/recipes.ts, recipe-runner.ts  replay interface + adapter over ../recipes' runRecipeInWorker
src/lib/              util (tasks on alarms, semaphore, redaction), bisect
src/mcp.ts            MCP endpoint
src/dashboard.html    the dashboard (vanilla JS, no build)
agents/               agent loop (receipts, origin check), swarm, roster adapter, HTTP client, local performer
scripts/              dev, e2e, itest, queue-test, real (demo:real), record, screenshot, build-prod, typecheck,
                      reap.py, lib/ (procs, git audit, timing report, adversarial act, budget, watchdog)
test/                 unit tests (unit, hardening, judge, real, conformance) + fixture scenario
results/              e2e reports, transcripts, agent feedback, dashboard PNGs, real/ (demo:real runs)
wrangler.jsonc        local (emulator); wrangler.real.jsonc: local with the real Artifacts binding;
                      wrangler.production.jsonc: the deploy shape
```
