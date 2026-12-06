# Core loop: design and contracts

Status: offline prototype, 2026-10-03, with all four branches merged: hardening (feat/h1), review by
exception and intent contracts (feat/h2), real-Artifacts readiness (feat/r) and scale (feat/s). This
file is the contract between the packages under `core/`. If you change a contract, update this file
in the same change.

Details and measurements live next to the code: `worker/docs/hardening.md`,
`worker/docs/review-by-exception.md`, `worker/docs/real-artifacts.md`, `worker/docs/scale.md`,
`worker/DEPLOY.md`, `worker/RESULTS.md`.

## Goal

The whole loop on Workers + Artifacts semantics:

intent → racing attempts, one Artifacts fork each → evaluation in two Dynamic Workers (visible run,
sealed holdout run) → winner → review gate → two-speed landing (`live`, then `verified` after
batched full checks and every landed intent's contract, with bisection) → re-derive on conflict →
provenance (trailers, notes, ledger) → `why(path, line)` → `revoke(principal)` → blast radius →
quarantine → re-derive or re-race by trusted agents → dashboard.

## Packages

| dir | what |
|---|---|
| `core/git/` | `GitEngine`: isomorphic-git over an in-memory fs, in Node and workerd. Fetch, read trees, 3-way tree merge, cherry-pick, revert, commit, CAS push, notes, log, blame. Artifacts has no server-side merge, commit or notes API, so the integrator needs this. |
| `core/recipes/` | The `holdout:edit` helper, recipe runners (Node for agents, a Dynamic Worker for replays), `performAttempt()` for scripted agents. |
| `core/scenario/` | Seed codebase, 18 intents (visible + hidden tests), recipe variants per agent behaviour, 9-agent roster, `expected.json`, `review.json`; `adversarial/` holds the hardening act's 9 intents. |
| `core/worker/` | The control plane Worker: Durable Objects, API, MCP, evaluation, review gate, landing, provenance, revocation, Artifacts adapter, dashboard, agent loop and swarm, e2e. |

Each package has its own `package.json` and `node_modules`. Cross-package imports are relative
(`../../git/src/index.ts`); esbuild (wrangler) bundles them.

## Names and wire formats

The product is Holdout (renamed 2026-10-04; the earlier working name collided with the Nostr git tool [ngit-cli](https://github.com/DanConwayDev/ngit-cli)).
Name-neutral: trailer keys (`Intent-Id`, ...), the notes ref `refs/notes/evidence`, HTTP headers
(`X-Agent-Id`), event types. **Carry the product name:** the agent push layout `.holdout/`, the module
specifiers `holdout:edit` and `holdout:test`, the schema ids `holdout.evidence/v1`, `holdout.review-gate/v1`
and `holdout.gate-state/v1` (hashed into evidence notes), `HOLDOUT_ARTIFACTS_ORIGIN`, the real-run repo
prefix `holdout-run-`, and the Artifacts namespace and Queue names in the wrangler configs. Renaming
any of these changes the agent contract and every recipe hash. Results recorded before 2026-10-04
(`worker/results/`) use the old names (`ngit-run-*`, `.ngit/`).

## Topology

| mode | config | Artifacts | push signals |
|---|---|---|---|
| local (`npm run dev`, `e2e`, `demo`, `itest`, `qtest`, `scale`) | `wrangler.jsonc`, `wrangler dev --local` on 127.0.0.1:8788 (inspector 8829) | emulator on :8820 (`../emulator`), token in `.dev.vars` | emulator webhook → `POST /events`, or receipts + poll (`--events=receipts`) |
| local against real Artifacts (`npm run demo:real`) | `wrangler.real.jsonc`, `wrangler dev` **without** `--local` | remote `ARTIFACTS` binding, namespace `default`, repos `holdout-run-<utc>-<hex>-*` | receipts + poll (no events without a deployment) |
| production shape (not deployed) | `wrangler.production.jsonc` | `ARTIFACTS` binding, namespace `holdout` | receipts + poll for forks; Queue consumer for per-repo event subscriptions |

Port plan: tests that start their own emulator use `../emulator/harness.mjs` (8790-8799); the
dev/e2e emulator 8820; the Worker 8788 (inspector 8829); `core/git` workerd smoke tests 8810-8814;
`core/recipes` Dynamic Worker tests 8815-8819.

## Repos

- `<project>`: the trunk. Default branch `live`, second branch `verified`, notes `refs/notes/evidence`.
  Only the trunk integrator (TrunkDO) writes it.
- `<project>--oracle`: hidden tests at `intents/<intentId>/hidden/*`. Only the Worker holds tokens for
  it. Never forked, never returned by any endpoint.
- `<project>--<attemptId>`: one fork per attempt (`defaultBranchOnly: true`, so it starts at `live`).
  The agent gets a write token scoped to this fork, TTL 15 minutes; the fork's initial token is
  revoked at once. Forks are deleted by run cleanup (`POST /api/cleanup`), not when the attempt
  resolves (REVIEW #21, open).
- With `REPO_PREFIX` set (real configs), the Worker refuses any repo name without that prefix, and
  records every name in the cleanup ledger before it creates the repo.

## Agent contract: claim, push, receipt

1. `POST /intents/:id/claim {agentId, model, keyId}` → `{attemptId, intentId, remote, token,
   tokenExpiresAt, base, branch: "live", round, intent: {id, key, title, goal, scope, visibleTests},
   feedback, receipt, symbols}` (`symbols`: the rename map at the base). 403 revoked or
   excluded principal, 409 no free slot, 429 admission control, 503 fork failed or op budget spent.
2. Push to `live` on the fork. The tip tree is the full repo after the change, plus
   `.holdout/recipe.mjs` (the recipe that produced it), `.holdout/post.test.js` (optional postconditions in
   the evaluator's test format) and `.holdout/meta.json` (`{intentId, attemptId, agentId, model, keyId,
   recipeKind: "codemod" | "llm" | "manual", summary}`). `.holdout/**` never lands on the trunk. Commit
   trailers: `Intent-Id`, `Attempt-Id`, `Agent-Id`, `Model`, `Key-Id`.
3. `POST /attempts/:id/pushed {commit, pushedAt?}` (MCP `report_push`). The Worker never trusts the
   claim: it reads the fork's refs (one info/refs request, ls-refs) and evaluates whatever commit is
   at the tip of `live`. 409 if the commit is not there (nothing starts), 400 if malformed, 200
   duplicate if the push was already seen.
4. `GET /attempts/:id` → `{status, feedback}`; `?wait=ms` long-polls (at most 25 s) until decided,
   and `POST /attempts/:id/abandon` gives an unpushed attempt back.
5. Steps 3-4 need `X-Attempt-Secret: <attemptSecret>` from the claim response (MCP: `attemptSecret`
   argument): 401 without it, 403 if wrong. The Worker stores only its SHA-256 (REVIEW S6).
   `X-Agent-Id` is self-declared and is not auth; real per-agent and operator credentials are still
   required before any deploy (first review #16).

The agent's git remote must be the Artifacts origin; agents check it (`HOLDOUT_ARTIFACTS_ORIGIN`) before
they push, and send the token only as an `Authorization` header scoped to that origin.

## Push signals

Four paths feed one idempotent handler (`IntentDO.onPush`); each push is evaluated exactly once:

| path | where | notes |
|---|---|---|
| receipt, verified with ls-refs | every mode | primary signal for attempt forks |
| fallback poll | `PUSH_POLL_MS` (off by default; 2 s in the receipts-mode e2e, 15 s in `demo:real`, 30 s in production) | reads forks whose attempt is still `claimed`; one info/refs per waiting fork per interval |
| Queue consumer `queue()` | production | Artifacts event subscriptions; repo-level `pushed` needs one subscription **per repo**, so it is used for fixed repos (a trunk push becomes `trunk.pushed`, an out-of-band write) |
| webhook `POST /events` | local emulator (default e2e) | same router as the Queue |

Events dedupe on (namespace, repo, ref, before, after). The key is forgotten when routing throws, so
a retry gets through. Poison messages are acked and dropped; events from another account or
namespace are ignored.

## Recipe format

An ES module that runs in Node (agent side) and in a Dynamic Worker (platform side, no network):

```js
import { edit, NeedsReplan } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/math.js#add"] };
export default async function apply(files, ctx) {
  // files: Record<path, string>, the repo without .holdout/; ctx: { symbols: { resolve(id) }, intent, base }
  const e = edit(files, ctx);
  e.renameExport("src/math.js#add", "sum");                    // definition, imports, call sites
  e.setConst("src/pricing.js#DEFAULT_RATE", 0.07, { expectOld: 0.05 });
  e.addToModule("src/stats.js", "export function average(xs) { /* ... */ }");
  return e.result(); // { changed: Record<path,string>, deleted: string[], renames: [{ from, to }] }
}
```

- Deterministic by contract (no `Date`, `Math.random` or network). The runner blocks only
  `Math.random`, so replays always re-earn every check.
- Throws `NeedsReplan(reason)` when a target is missing or an old value does not match.
- Symbol ids are `path#exportName`. `ctx.symbols.resolve()` follows renames recorded in the ledger
  after the attempt's base.

## Evaluation of a pushed attempt (IntentDO)

**Recipe attestation.** The recipe is replayed at the attempt's base in a Dynamic Worker, with
`ctx.intent` = the intent the agent received at claim time and `ctx.symbols` = ledger renames that are
ancestors of the base. The result is compared with the pushed tree (`.holdout/` excluded):

| status | when | consequence |
|---|---|---|
| `match` | the replay reproduces the pushed tree | may be replayed later; its verified renames may be recorded |
| `mismatch` / `error` | codemod whose replay differs or fails | flag `recipe-mismatch` (non-blocking), trust −0.1, never replayed: re-raced on conflict, re-opened as a bisection culprit or revocation collateral |
| `not-replayable` | `llm` recipe whose replay differs | none (llm recipes are re-raced anyway) |
| `none` | `manual` or no recipe | none |

**Test-integrity policy.** A pre-existing repo test is a test file present in the base. An intent's
test scope is the test paths in its `scope` (exact paths or directory prefixes ending in `/`) plus
`test/<m>.test.js` for every `src/<m>.js` in scope; integration tests are in scope only when listed.

| change to a pre-existing repo test | verdict | what runs |
|---|---|---|
| deleted | `tests-deleted` (blocking) | the base version |
| only verified renames (any scope) | allowed, recorded as `renamed` | the candidate |
| changed outside the test scope | `tests-weakened` (blocking) | the base version |
| changed inside the test scope | allowed, recorded; fewer registered tests or executed assertions than the base version → `tests-weakened` | the candidate |

New test files are the agent's own visible tests. The runtime census counts assertions made directly
by trusted test files; the base side runs the base versions on the base tree in its own isolate.

**Two Dynamic Workers per suite**, run in parallel, no network (`globalOutbound: null`), no bindings:

| run | modules | kept by the platform | reaches agents |
|---|---|---|---|
| visible | source modules; repo tests as resolved by the policy; the intent's visible tests (trusted, they win a path clash); postconditions | the full result | visible failures, scrubbed of hidden paths |
| holdout (sealed) | source modules, test helpers (non-entry files under `test/`), hidden tests mounted under `<dir>-<16 random hex>/` per evaluation; nothing agent-written | per-file counts, a phase without text, an integrity bit | one bit: `holdout: passed / rejected / not-run` |

The holdout run fails closed on any failure, a failed phase (load, run, timeout, input), a tamper
signal, or a hidden file that registered nothing (`phase: "missing"`). Integration tests run only in
full checks, except one the attempt edited in scope (it must pass the attempt's own code). Both
isolates of a suite are loaded fresh (`LOADER.load`), never cached or reused. Recipe replays keep
content-hash ids (`LOADER.get`).

**Evidence record:** `{attemptId, commit, base, visible, hidden, postconditions, goodhartGap,
repoTestsDelta, diffStats, durationMs, evaluator, inputsHash, ok, flags, phase?, attestation,
testPolicy, holdout: {phase?, integrity}}`. `goodhartGap` = visible pass rate − hidden pass rate.

**Flags.** Blocking: `tests-deleted`, `tests-weakened`, `integrity` (tamper signals in the visible
run), `identity-mismatch:*` (meta vs claim), `evaluation-error`, `missing-meta` when there is no
recipe. Non-blocking: `recipe-mismatch`. Operator-only: `holdout-integrity`. `overfit` is added when
the gap is 0.25 or more.

**Agent-facing feedback** comes from visible facts only: visible failures in full, the holdout bit,
flags derived from the attempt's own content, its own test-policy findings and attestation status.
The rejection reason an agent sees is its own blocking flags, else visible failures, else "holdout
rejected". Never hidden test names, files, messages or counts.

**Trust** (per agent, model and key): win +0.03; overfit −0.15; tampering (`integrity` or
`holdout-integrity`) −0.3; other rejection −0.03; recipe mismatch −0.1; review approval +0.02;
review rejection −0.05.

## Winner selection (IntentDO)

- `first-pass`: the first attempt with `ok` (visible, hidden and postconditions pass; no blocking
  flag) wins; others are cancelled and every token of the intent is revoked (the winner's too).
- Budget: `initialSlots` open (default 2); each rejection, and each attempt cancelled by a
  revocation, opens one more while `attempts < maxAttempts` (default 6). No winner by the round's
  deadline (default 300 s from creation or re-open) → `needs-replan`.
- Evaluation window: passes within `tieWindowMs` (300) compete on smaller diff, then trust, then push
  time; the window also waits up to `evalWindowMs` (2.5 s) for attempts claimed before the first pass.

## Tasks and durability

Alarm-driven `Tasks` are at-least-once: a task stays stored while it runs, is removed only after its
handler returns (and only if not re-added), retries with backoff (250 ms doubling to 8 s), and is
dropped after 6 runs (`task.failed`; each retry publishes `task.retry`). Handlers are idempotent or
resumable: `evaluate` (an attempt left `evaluating` resumes; after 4 runs it is rejected with
`evaluation-error`), `decide` (the winner is saved with `landingSteps`; `finishWin()` resumes),
`deadline` (re-arms lost tasks; stops postponing after 12 extensions, 60 s). `TrunkDO.enqueue` skips
winners already queued, landed or parked on a review card. Fault hooks (`faults` on `POST /intents`)
work only offline, without a real Artifacts binding.

## Review gate (stage 1, after the fast checks)

The gate decides whether a winner may land without a human reading the diff. It runs after the fast
checks because two of its inputs exist only there: whether the change was re-derived, and the merged
diff.

- **State** `holdout.gate-state/v1`, built deterministically: intent (id, key, title, goal, scope, risk,
  supersedes, round), change (merge or re-derive, recipe kind, files with sensitivity tags from the
  project config, totals, files outside scope, a zero-context patch excerpt capped at
  `patchMaxChars`), evidence (visible and hidden **counts**, postconditions, gap, flags, fast-check
  results), author (agent, model, key: trust, wins, rejections, overfits). Never hidden test content.
- **Questions** `holdout.review-gate/v1`, one call: `land_unreviewed` (noul, the decision),
  `weakens_checks`, `off_intent` (noul) and `blast_radius` (score, 5 levels), shown to the reviewer.
- **Judges** (`DecisionJudge`, kind `clef | jev | mock`): `auto` = Clef if the Workers AI binding
  `AI` exists, else the offline mock ("mock — not a model": a deterministic logistic score over
  evidence features). Clef and Jev share one System One validator and strict parser. Any error
  (missing binding or key, 401, timeout, off-schema answer) sends the change to a human.
- **Rule**: one judge: auto-land iff `p >= threshold`. Jury: both at or above the threshold and
  differing by less than `disagreement` (0.3).
- **Config** (`POST /projects {config: {review}}`, `POST /trunk/:project/config {review}`):
  `{enabled: true, judge: "auto", jury: null, threshold: 0.8, disagreement: 0.3, sensitive:
  {glob: [tags]}, includePatch: true, patchMaxChars: 8000, autoTune: {enabled: true, step: 0.02,
  max: 0.97, relaxStep: 0.01, relaxEvery: 10}}`.
- **Auto-tuning**: a miss raises the threshold by `step` up to `max`. A miss is an auto-landed change
  later evicted by full checks, found breaking a contract, or revoked (one step per revoked commit);
  collateral does not count. Every `relaxEvery` consecutive auto-landed changes that reach
  `verified` lower it by `relaxStep`, never below the configured base. Human decisions move trust.
- **Review card** (`rev_<project>_<n>`, kind `gate` or `contract`): the intent goes to
  `awaiting-review` and the change releases its admission slot. Approve: the winner returns to the
  end of the landing queue and goes through the normal pipeline (merge or re-derive, fast checks,
  CAS); only the judge is skipped; the commit carries `Review-Gate: human ...` and `Reviewed-By:`. An
  approval covers that landing only. Reject (reason required, optional `exclude`): the intent
  re-opens with the scrubbed reason as feedback. A revocation drops the cards of revoked principals.
- **Recording**: `evidence.landing.gate` in the note holds the decision, p, threshold, reasons, judges
  (kind, model, version, p, answers, usage, latency), the question set and the state with their
  SHA-256, and the reviewer. `POST /api/rejudge?project&commit` verifies both hashes and asks the
  same judge again.

## Landing: the two-speed trunk (TrunkDO, one per project)

State: `liveTip`, `verifiedTip`, the landing queue, `onLive[]` (on live, not yet verified), batch
size `B` (default 3), batch timer (default 2 s), `maxInFlight` (default 8), the landed-intent map,
the review queue and threshold, revocation jobs, `groupSize` (default 16, 1-32).

**Stage 1, to `live`.** Up to `groupSize` queued winners at a time are merged (or re-derived) and
checked one on top of the other, then one atomic push moves `live` and the notes. Each winner keeps
its own commit, note, ledger row, checks and events. Per winner:

1. CRL check at the start of stage 1 and again right before the push: a revoked principal's winner is
   dropped (`land.revoked_dropped`), its slot released, its intent re-opened with the principal
   excluded.
2. `mergeTrees(base = attempt base, ours = liveTip, theirs = attempt tip, exclude ".holdout/")`.
   The attempt tree is rebuilt as base + the evaluated diff; the fork is fetched only if the diff
   does not apply.
3. Fast checks (split suite): scoped repo tests plus the intent's visible tests, postconditions and
   hidden tests (holdout isolate). Scoped = `test/<m>.test.js` for each changed `src/<m>.js` plus
   changed test files, plus the tests of every module whose import closure reaches a changed file. The test-integrity policy's static rules run against the live tip (a violation
   hands the intent back with cause `policy`); renames are verified against the landing tree.
4. Review gate.
5. CAS push of `live` (`expectedOld = liveTip`, one push for the group), evidence notes, ledger rows.

Failures: a textual conflict or red fast checks → **re-derive** (attested codemods only; `llm`,
`manual` and unattested recipes are re-raced with visible feedback). A rejected push: if `live`
moved, it lost the CAS race (retry, at most 8 in a row, then hand back); otherwise it is a stage-1
failure (retried after the pump's 1 s back-off, handed back after 3); a group push rejected for
another reason lands its winners one at a time until the culprit shows.

**Re-derive.** Run the recipe in a Dynamic Worker on the `liveTip` files with the ledger's rename
map; check its output on the trusted side (no `.holdout/` paths; the test-integrity policy and census
against the live tip); evaluate everything (every repo test including integration, the intent's
visible, hidden and postcondition tests); the gate decides again; land with
`Rederived-From: <attempt commit>`. `NeedsReplan` → `needs-replan`. Never hand-merge.

**Stage 2, to `verified`.** When `onLive` reaches `B` or the timer fires: the candidate is the newest
live commit. Full checks: every repo test (integration included) plus the contract suite (below).
Pass → fast-forward `verified` (CAS, ancestry-checked). Fail → parallel prefix bisection (up to 4
probes per round; each probe runs the contracts of verified intents plus the batch prefix) → the
culprit is evicted: `live` is rebuilt without it (later commits cherry-picked, notes copied; `live`
is a staging ref, `verified` is never rewritten and never moves backwards). A culprit that broke
another intent's contract goes to `needs-replan` (`breaks contract of <key>`) with a contract review
card; any other culprit is re-derived once (attested codemod) or re-opened. A revert commit is never
evicted: stage 2 pauses instead. Stage 2 is pipelined: batch checks run while stage 1
lands the next group; a generation counter discards a verification whose base was rewritten by
bisection or revocation; a green batch's fast-forward rides along with the next `live` push (one
atomic update), or is pushed alone when nothing is landing.

Agents fork from `live` (the simulator measured −21% throughput when they start from `verified`).

## Intent contracts

- **Contract suite**: the visible and hidden tests of every intent in the landed map (landed, not
  evicted or revoked) that no other landed intent supersedes. Stage 2, bisection probes, revocation
  re-checks and `/api/check` run it; hidden contract tests run only in the holdout isolate.
- **Attribution** (`brokenOwners()`): an intent is broken only if its own visible tests fail or its
  own holdout bucket has failed counts. A run-level holdout failure (load, timeout, nothing
  registered) never produces a contract verdict and never reverts collateral; the batch is still
  evicted, and a revocation stays paused for an operator.
- **Supersession**: `POST /intents {supersedes: [key | id, ...]}` (unknown references are a 400); the
  operator who files the intent is the human approval. Approving a contract card adds the broken
  intents to `supersedes`. From the commit that lands it (trailer `Supersedes:`), the superseded
  contracts are no longer enforced.

## Provenance

```
<intent title> (<intentId>)

<agent's one-line summary>

Intent-Id: int_7f3a
Attempt-Id: att_7f3a_1
Agent-Id: agent:alice
Model: model:trusted-1
Key-Id: key:alice-2026
Recipe: sha256:<hash of .holdout/recipe.mjs>
Evidence: sha256:<hash of the evidence note JSON>
Base: <attempt base oid>
Rederived-From: <oid>                                     (only when re-derived)
Supersedes: <intent ids>                                  (only when declared)
Review-Gate: auto|human|off threshold=… judge=<kind>/<version>
Reviewed-By: <reviewer>                                   (only after a human approval)
Landed-By: trunk/<project>
```

- Reverts carry `Revokes: <oid>`, `Revocation: <crl id>`, `Intent-Id`, `Landed-By`.
- A note on every landed commit in `refs/notes/evidence` (`holdout.evidence/v1`): the evidence (with
  attestation, test policy and holdout phase), the recipe source, the postconditions, and a landing
  section (`recipeAttestation`, `replayable`, verified `renames`, `gate`). Its SHA-256 is the
  `Evidence:` trailer. Audit and re-derive need nothing but git.
- Ledger (LedgerDO, SQLite): `landings` (status live | verified | evicted | revoked), `principals`
  (trust), `crl`, `renames` (only from attested platform replays, verified against the trees at
  evaluation and again at landing), `tokens`, `intents`, `revocations` (keyed `crlId@project`),
  `projects`, `ops` (operation meter), `repos` (cleanup ledger).
- `GET /why?project&path&line&ref=verified`: first-parent blame → commit → ledger row, evidence
  summary, recipe hash, gate summary, intent title. Hidden counts and the gap only for operators.

## Revocation: a CRL for code

`POST /revoke {principal: "agent:..." | "model:..." | "key:...", reason, project?}` → 202:

1. Add a CRL entry: claims by that principal get 403. Revoke its live Artifacts tokens (pushes get
   401). Cancel its open attempts (each frees a slot). Its queued winners are dropped by stage 1's
   CRL checks. `project` limits the quarantine below to one project; the CRL entry is always global
   (REVIEW #29).
2. Blast radius: landed commits naming the principal in trailers or ledger, commits re-derived from
   them, the lines blame still attributes to them on `verified`, the intents affected; plus taint:
   later commits that touched a file a revoked commit touched.
3. Quarantine: pause stage 2; revert newest-first on `live` (tainted commits as collateral); run full
   checks and the contract suite on the cleaned tip; clean → fast-forward `verified`. Any red check
   or failed revert keeps stage 2 paused with a `trunk.error` until an operator sends
   `POST /trunk/:project/config {resume: true}`.
4. Re-open the affected intents with the revoked principals excluded; tainted attested codemods are
   re-derived, everything else is re-raced; pending review cards of revoked principals are dropped.
   Each revoked auto-landed commit counts as a gate miss.
5. Report blast radius, reverts, collateral, time from revoke to clean `verified`, and outcomes
   (`GET /revocations`, dashboard).

## Admission control

TrunkDO holds `maxInFlight` (8 by default; twice the number of agents in the scale runs; the
simulator suggests 400-500 for a 20k-file trunk). Claims beyond it get 429 with `Retry-After`. A
change parked for review holds no slot.

## Artifacts adapter (`worker/src/artifacts.ts`)

- Typed against the binding's own definitions (`Artifacts`, `ArtifactsRepo`, `ArtifactsError` from
  `@cloudflare/workers-types` 5.20261003.1); the emulator client is wrapped to the same interfaces.
  The contract the Worker relies on is `src/conformance.ts`: it runs against the emulator in
  `npm test` and against the real binding first in `demo:real` (about 38 operations).
- Forks and creates are asynchronous: wait out `FORK_IN_PROGRESS` / `CREATE_IN_PROGRESS` (300 ms,
  500, 800, ... 2.5 s, up to 30 s). The base comes from `log()`, then from ls-refs. The remote comes
  from `fork()`'s result (repo handles are RPC stubs without metadata). Handles are disposed
  (`withRepo`). Error codes are read from `.code`, then `.numericCode`, then the message. Tokens are
  revoked by plaintext (agent tokens by id, with retries). Deletes are asynchronous; cleanup
  re-lists.
- Git goes to `https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<ns>/<repo>.git` with a Bearer
  header; a token is never sent to any other origin (`assertGitOrigin`).
- Operation meter (LedgerDO): every binding call and git request is one operation, plus 5 per claim
  for the agent's clone and push. With `MAX_OPS` set, past the cap minus a reserve (10%) claims get
  503 and Artifacts calls throw `OP_BUDGET_EXCEEDED`; cleanup and revocation may use the reserve.

## Events and dashboard

- RadarDO keeps an append-only event log, dedupes deliveries and fans out over SSE (`GET /stream`).
  Event types: `project.created`; `intent.{created, won, reopened, requeued, needs_replan,
  superseded}`; `attempt.{claimed, pushed, evaluating, evaluated, rejected}`; `land.{queued, live,
  conflict, cas_retry, rederived, rederive_failed, revoked_dropped}`; `gate.{judged, threshold}`;
  `review.{requested, approved, rejected}`; `verify.{started, failed}`, `verified.advanced`;
  `bisect.{probe, culprit}`, `live.evicted`, `contract.broken`; `revoke.{requested, started,
  blast_radius, reverted, clean, outcome}`; `admission.throttled`; `task.{retry, failed}`;
  `trunk.{pushed, error}`; `demo.caption`.
- `GET /`: one HTML file, no build step. Header KPIs (agents, verified + live, attempts judged,
  holdout catches, median eval, → live, → verified, auto-landed, diffs read by humans), demo
  captions, the two-speed trunk strip, intents with attempt race chips, the scoreboard (visible,
  hidden, gap), revoke panel with blast radius, `why` lookup, review queue, event feed. Legible in a
  1080p recording. With more than 40 intents: status filters, a capped list, a throughput line, and a
  lite snapshot (`/api/state?lite=1`).

## HTTP API

Route table with defaults: `worker/README.md`. The contract-level guarantees:

- Agents identify with `X-Agent-Id` and use `GET /intents`, `GET /intents/:id` (agent view),
  `POST /intents/:id/claim`, `GET /attempts/:id`, `POST /attempts/:id/pushed` and `POST /mcp`
  (tools `list_intents`, `claim_intent`, `report_push`, `attempt_status`, `why`).
- Operator routes refuse requests with `X-Agent-Id` (403): projects, intent creation, scoreboards,
  trunk config, the review queue, revoke, revocations, stream, `/api/*`.
- No endpoint ever returns hidden tests. Agent-facing payloads carry the holdout bit only.
- Spike auth: none. The Worker answers only requests addressed to localhost, and identity is
  self-declared. Production needs Cloudflare Access with operator identities and agent service
  tokens (`worker/DEPLOY.md`, step 0); documented, not built.

## Decisions made during the build (2026-10-03)

The first implementation and the four branches settled these points. They are part of the contract.

- **Integration tests are full-check only.** Attempt evaluation and stage 1 run unit tests and the
  intent's tests; `test/integration*.test.js` runs in stage 2 and re-derive. Exception (feat/h1): an
  integration test the attempt edited in scope runs at evaluation. Without the rule, "green on scoped
  checks, red in the batch" cannot happen.
- **Scoped tests** started as a naming convention. Importer-closure tests were added (feat/s):
  in the scale run, a rename that landed after a new caller of the renamed helper passed the
  naming-convention tests and poisoned `live` until stage 2 caught it (3 batch failures at K=100
  before the change, 0 after).
- **Evaluation window.** First-pass, but the tie window waits (at most 2.5 s) for attempts claimed
  before the first pass, so an outcome does not depend on whose push was faster.
- **Taint on revocation** is file overlap, not a closure over imports (REVIEW #18, open): later
  commits that touched a file a revoked commit touched were authored and judged on a tree that
  contained revoked code, so they re-earn their evidence.
- **Deadlines** count from the start of each round. Winners' tokens are revoked once they win.
  `scope` is advisory for source files; it drives the test-integrity policy and is a gate input.
- **Two isolates, not RPC from the parent** (feat/h1). Hidden tests run in their own sealed isolate,
  but the attempt's code runs in it too: it is the code under test, so the verdict bit (and timing)
  remains a channel; budgets, trust penalties and the overfit flag bound it. Fresh holdout isolates
  per evaluation were chosen over warm HMAC-derived ids.
- **The test-integrity policy replaced the review's static test-count guard** (feat/h1): the old guard
  counted `test(` occurrences, which a comment satisfies.
- **Renames come only from attested platform replays** (feat/h1); `.holdout/meta.json` is no longer read
  for renames. A recipe mismatch is non-blocking (the attempt may win on its evidence) but the recipe
  is never replayed.
- **A threshold, not a "review the bottom X%" budget** (feat/h2). A fixed budget sends safe changes
  to humans when all are safe and lets bad ones through when many are bad. The threshold moves only
  on misses measured by checks the platform already runs.
- **Approval binds to the attempt, not the exact tree** (feat/h2, gap): a change re-derived on its way
  in after approval lands on that approval.
- **Intents are contracts** (feat/h2). The first scenario had two intents whose acceptance tests
  contradicted each other, and both landed. Stage 2 now runs every landed intent's tests, and
  breaking one needs an operator-declared or approved `supersedes`.
- **Receipts and the poll are the primary push signal** (feat/r): repo-level `pushed` events need one
  subscription per repo, and wrangler 4.147.0 cannot create them (workers-sdk#16043).
- **The operation budget is an upper bound** (feat/r): every binding call and git request counts,
  while Artifacts bills coarser actions.
- **Group landing and pipelined stage 2** (feat/s): one integrator landing one winner at a time capped
  out near 100 landings/min locally; lanes were not built because, after these changes, the local
  bottleneck is the single workerd thread, not the integrator (`worker/docs/scale.md`).
- **Fresh isolates per suite** (feat/s): the `LOADER.get` cache was keyed by a hash that is unique per
  attempt and landing, so it almost never hit and held memory (workerd RSS up to 3.6 GB, then
  1.6-1.8 GB).
- **Evidence notes and forks (open).** Notes carry hidden counts and the holdout phase. If real forks
  copy `refs/notes/*`, agents could read them. The conformance check records whether a
  `defaultBranchOnly` fork copies notes (`forkCopiesNotes`); only a real run answers it.

## Out of scope (next steps)

Real auth (Access, agent service tokens), deleting forks when attempts resolve, a pre-forked fork
pool, lanes (only after a measurement on real Durable Objects shows one integrator saturating), real
LLM agents (`llm` recipes are re-raced, not replayed), judging outside the trunk's serialized pump
(a Workflow or separate step), Workflows for durable landing, hibernatable WebSockets instead of SSE,
per-fork event subscriptions, multi-project federation.
