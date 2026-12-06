# Hardening of the core (branch `feat/h1`)

Date: 2026-10-03. Scope: the open findings of `../../../REVIEW.md` on holdout isolation (#4), test
integrity (#5), renames (#11), replay fidelity (#12), durability (#13), plus the cheap ones
(#14, #15, #17, #19). Offline only, like the rest of the spike: the Artifacts emulator and
`wrangler dev --local`.

| # | Finding | What changed | Test (fails before, passes after) |
|---|---|---|---|
| 4 | Hidden tests ran in the same Dynamic Worker as agent code and agent tests | Every suite runs as two Dynamic Workers: a visible run and a sealed holdout run that returns counts only | e2e H4 (3 checks); unit tests for suite building and sealing |
| 5 | Attempts were judged on their own edited copies of repo tests | Test-integrity policy: base versions for deleted and out-of-scope files, verified renames allowed, in-scope edits measured at runtime | e2e H5 (3 checks), H11; unit tests for classification and census |
| 11 | Agent-declared renames (`.holdout/meta.json`) went into the ledger | Ledger renames come only from a platform-side replay, verified against the trees | e2e H11; unit tests for rename verification |
| 12 | A replay was never compared with what was evaluated | Recipe attestation at evaluation time; unattested codemods are never replayed | e2e H12 (5 checks); unit test |
| 13 | Tasks were deleted before they ran (at-most-once) | At-least-once tasks with backoff and give-up events; idempotent, resumable handlers | unit tests for `Tasks`; e2e H13 (2 checks) |
| 14 | Any push rejection counted as a lost race, with no cap | Only "live moved" is a CAS loss (capped at 8 in a row); other rejections are stage-1 failures (handed back after 3) | e2e H14 (2 checks) |
| 15 | Hidden-test mount paths were derived from the public intent tag | Random mount directory per intent and evaluation, in an isolate without agent test files | unit test; e2e H4 (old mount paths unreachable) |
| 17 | Revocation-cancelled attempts never freed a slot | They free a slot like a rejection | e2e H17 |
| 19 | Stage-1 and re-derive failure text reached agents unscrubbed | That text now comes from the visible run only, and is scrubbed again | covered by #4 (the visible run contains no hidden tests) |

The e2e has a new act (`scripts/lib/adversarial.mjs`, scenario content in
`../../scenario/adversarial/`) that runs after the demo acts on its own project (`harden`), so the
demo's beats and numbers are unaffected. Run against the pre-hardening worker (the baseline commit,
exported to a scratch directory) the act scores 2/18: the probe found the hidden test module and
the agent saw an `integrity` flag caused only by holdout-time behaviour; the out-of-scope test
weakening won; the bogus rename from `.holdout/meta.json` reached the ledger; the mismatched recipe was
re-derived; the revoked sole claimer blocked the intent (409). H13 and H14 use fault-injection test
hooks that do not exist in the old code; their "before" evidence is the scheduler unit test (the old
scheduler drops a task whose run fails) and the old `land()`, which treats any rejection as a lost
race and retries it immediately, without a cap.

## 1. Holdout isolation (#4, #15, #19)

Each evaluation suite (`src/eval/checks.ts` `buildSuite`/`runSuite`) is two Dynamic Workers, run in
parallel:

| run | modules | output kept by the platform | may reach agents |
|---|---|---|---|
| visible | the tree's source modules; repo tests (as resolved by the test policy); the intents' visible tests; postconditions (`.holdout/post.test.js`) | the full evaluator result | yes: visible failures, scrubbed again |
| holdout | the tree's source modules and test helpers (non-entry files under `test/`), the hidden tests, nothing else: no repo, visible, postcondition or agent-written test file, no `.holdout/` | per-file counts, a phase without text, an integrity bit | one bit: `holdout: passed/rejected/not-run` |

Sealing happens at three layers: the harness runs in `sealed` mode (its report carries per-file
counts only: no test names, no failure or import-error messages, no diagnostics, no samples of
rejected registrations); the evaluator's `sealResult()` drops every free-text field again; and the
platform keeps a `HoldoutSummary` (counts, `phase`, `integrity`) and nothing else. Hidden tests are
mounted under `<their common directory>-<16 random hex>/` (depth kept, so their relative imports
still resolve), fresh per intent and per evaluation, and every holdout run gets a fresh isolate id,
so a holdout isolate is never reused (no state carries over between runs). The canonical inputs hash
in the evidence is computed over the original hidden paths, so it stays reproducible.

The split applies everywhere a suite runs: attempt evaluation, stage 1, re-derive, stage 2,
bisection probes, revocation checks and `/api/check`. Fail-closed rules for the holdout: any
failure, a failed phase (load, run, timeout, input), tamper signals, and a hidden test file that
registered nothing all reject (`phase: "missing"` for the last).

Agent-facing data is derived from visible facts only. The rejection reason an agent sees
(`agentReason`) comes from the attempt's own blocking flags, else visible failures, else
"holdout rejected"; the operator reason (which may say `overfit` or `holdout-integrity`) is never
shown. Feedback flags are only those derived from the attempt's own content (identity, test
policy, attestation, visible-run integrity). Tampering inside the holdout adds the operator-only
evidence flag `holdout-integrity` and costs 0.3 trust. Trunk-side reasons sent back with a re-opened
intent name visible owners and, if the holdout failed, the word "holdout".

Evidence still records hidden pass/total (`evidence.hidden`) plus `evidence.holdout` (phase,
integrity), for operators.

Cost: one extra cold isolate per evaluation, plus the attestation replay (section 4). In the e2e,
the suite part of attempt evaluation went from a p50 of 16-18 ms to 28-36 ms, stage 1 from 100-125 ms
to 124-156 ms, and revoke-to-clean-verified stayed at 0.24-0.28 s (three runs on the shared 2-vCPU
box, with three other agents' workloads competing for it). Keeping holdout isolates warm would need stable ids (for example an HMAC of the
canonical holdout inputs under a deployment secret, used for the mount names too); per-evaluation
freshness was chosen here, as asked.

### Residual risks

- **The attempt's code runs inside the holdout isolate.** It is the code under test, so it sees the
  hidden tests' inputs and can behave differently on them (the H4 probe does exactly that). What it
  can send out is the verdict bit per evaluation. Budgets, the trust penalties and the overfit flag
  bound how much repeated attempts can learn; nothing removes the bit itself.
- **Timing.** An agent can measure the time from push to verdict, and code in the holdout can delay
  on purpose (async waits up to the 10 s budget; a synchronous CPU hog is not stopped locally, only
  by `limits.cpuMs` in production). Options: publish verdicts on a fixed cadence or pad them, cap
  holdout time lower than visible time, keep holdout durations operator-only (they already are).
- **Logs.** `console.log` inside a Dynamic Worker goes to the parent's logs (here the wrangler log,
  operator-only). In production, Tail Workers or log pipelines of holdout isolates must stay
  operator-only.
- **Evidence notes.** `refs/notes/evidence` still carries hidden counts (and now the holdout phase).
  If real Artifacts forks copy `refs/notes/*`, agents could read them (`SPIKES.md` risk 3, unchanged).
- **In-isolate tamper detection is still best-effort.** It now guards only the integrity of the
  holdout verdict (the attempt's code can still try to make hidden tests pass by tampering with
  builtins), not confidentiality.
- **Operator endpoints are unauthenticated** (#16, accepted for the spike): any caller without
  `X-Agent-Id` gets hidden counts.

## 2. Test integrity (#5)

A *pre-existing repo test* is a test file (`isTestPath`) present in the base: the attempt's base for
attempt evaluation, the live tip for stage 1 and re-derive. An intent's *test scope* is the test
paths listed in its `scope` (exact paths, or directory prefixes ending in `/`) plus the unit test of
every source module in scope by the naming convention (`test/<m>.test.js` for `src/<m>.js`).
Integration tests are cross-module contracts: they are in scope only when listed explicitly.

| change to a pre-existing repo test file | verdict | what the evaluation runs |
|---|---|---|
| none | - | the file |
| deleted | `tests-deleted` (blocking) | the base version |
| changed, and the change is only verified renames (any scope) | allowed, recorded as `renamed` | the candidate version |
| changed outside the test scope, not explained by verified renames | `tests-weakened` (blocking) | the base version |
| changed inside the test scope | allowed, recorded, measured | the candidate version (an edited integration test too) |

New test files are the agent's own visible tests and run in the visible run. *Verified renames*
are those of an attested recipe replay (section 4), checked against the trees (section 3). A change
is "only renames" when replacing each old export name and new export name with one placeholder makes
the base and candidate texts equal, and the new name does not occur in the base text (no
ambiguity). Partial renames are allowed (they fail at runtime, they do not weaken).

**Measuring in-scope edits.** The harness counts, per test file, the assertion calls made directly
by trusted test files while a test runs (calls from attempt code do not count). The base side runs
the base versions of the edited files on the base tree (a separate, cacheable isolate); the
candidate side comes from the visible run. If the candidate version passes but registers fewer
tests or executes fewer assertions than the base version did, the attempt is flagged
`tests-weakened`. A candidate version that fails rejects the attempt anyway. The H5 case comments
out one assertion but keeps its text, so a static count of `test(` and `assert.` calls (the old
guard) sees no change; the runtime count drops from 10 to 9 and the attempt is rejected.

Where it applies: attempt evaluation (blocking flags, evidence `testPolicy`, agent feedback
`testPolicy` with the agent's own paths only), stage 1 (static rules against the live tip; a
violation hands the intent back with cause `policy`), and re-derive (static rules plus the census
against the live tip; a violation is `rederive-failed`). This replaces the review fix for #6 (a drop
in the static count of repo tests), which the policy subsumes.

Scenario change: `int-widen-col` now lists `test/integration.test.js` in its scope. Its v2 updates
the integration expectations after v1 was evicted, which the intent's goal asks for; every other
test edit in the scenario (rename-format, report-count, greeting, widen-col v1) is a unit test of a
module in scope.

### Residual risks

- **Semantic weakening inside an in-scope file** that keeps the number of tests and of executed
  assertions (for example `assert.equal(x, x)`, or a weaker property) is not detected. The census
  catches removal and disabling; meaning is not checked. Running the base version of each edited
  file against the candidate (and showing operators which base test cases now fail) would make
  such edits visible; it is not built.
- Assertions made inside helper modules are not counted (consistently on both sides).
- Counts can legitimately change when a test loops over data from the source (a removed catalog item
  lowers the count and is flagged).
- The rename placeholder also substitutes the name inside string literals (needed for the barrel
  test that lists export names).
- The intent's scope is trusted as human-approved; nothing here checks who wrote it.

## 3. Platform-derived renames (#11)

Renames reach the ledger (and steer every later re-derive through `ctx.symbols`) only from a
platform-side replay: the attested replay at the attempt's base for merge landings, or the
re-derive replay itself. Since a recipe controls the `renames` it returns, they are verified against
the trees before they count (`verifyRenames`): `from` was exported before and is not after, `to` is
exported after and was not before (`to: null` is a deletion). Export detection follows
`export * from` barrels. Verification runs at evaluation (base vs pushed tree) and again at landing
(live tip vs the tree that lands). `.holdout/meta.json` is no longer read for renames.

Residual: a "rename" that also rewrites the renamed function's body still passes (the structure is
verified, not body equivalence); export detection is regex-based, so unusual export forms
(destructuring exports) make a rename unverifiable, which drops it (conservative).

## 4. Recipe attestation (#12)

At evaluation (`src/eval/attest.ts`), the IntentDO replays `.holdout/recipe.mjs` on the attempt's base
in a Dynamic Worker (`runRecipeInWorker`), with `ctx.intent` = the intent object the agent received
at claim time and `ctx.symbols` = the ledger renames that are ancestors of the base (what an informed
agent would have used), and compares the result with the pushed tree (`.holdout/` excluded; anything
the replay writes counts, reserved paths included).

| status | when | consequence |
|---|---|---|
| `match` | the replay reproduces the pushed tree | the recipe may be replayed later; its verified renames may be recorded |
| `mismatch` / `error` | codemod whose replay differs or fails | flag `recipe-mismatch` (non-blocking: the attempt may still win on its evidence); trust -0.1; never replayed: re-raced on a landing conflict, re-opened (not re-derived) as a bisection culprit or as revocation collateral; no renames recorded |
| `not-replayable` | `llm` recipe whose replay differs or fails | none (llm recipes are re-raced anyway) |
| `none` | `manual` or no recipe | none |

The result is recorded in the attempt's evidence (`evidence.attestation`: status, differing paths,
replay error, verified renames), in the evidence note's landing section (`recipeAttestation`,
`replayable`, `renames`), in the ledger row's evidence summary, and in the `attempt.evaluated` and
`intent.won` events. The agent's feedback carries the status and the differing paths (derived from
its own recipe and tree only).

Residual: attestation proves the recipe reproduced its tree at one base. A recipe can still branch on
tree content and behave differently on a later tree, and the recipe runner blocks only `Math.random`
(not `Date` or `crypto`), so re-derived changes still re-earn every test and holdout. The agent-side
Node runner and the Worker runner must keep producing identical results (they share
`normalizeResult`).

## 5. Durability (#13)

`Tasks` (`src/lib/util.ts`) is at-least-once: a task stays in storage while it runs and is removed
only after its handler returns, and only if it was not re-added meanwhile (each add gets a new
version). A handler that throws is retried with backoff (250 ms doubling to 8 s); after 6 runs the
task is dropped and reported (`task.failed`); each retry publishes `task.retry`. A task already
running in the DO instance is not started twice.

Handlers are idempotent or resumable:

- `evaluate`: resumes an attempt left `evaluating`; infrastructure errors throw (retry), and after 4
  runs the attempt is rejected with `evaluation-error`; the steps after the verdict
  (`settleAttempt`: token, admission slot, budget, decide) are idempotent and re-run after a crash;
  trust is adjusted at most once.
- `decide`: the winner is saved together with `landingSteps`; `finishWin()` resumes a hand-off that
  crashed after the save (trust once, `intent.won` once, tokens, enqueue); `TrunkDO.enqueue` is
  idempotent.
- `deadline`: re-arms a lost `evaluate` or `decide` task, and stops postponing after 12 extensions
  (60 s): stalled attempts expire (slot freed) and a `task.failed` event is published.

Test hooks: an intent may be created with `faults` (`evaluate`, `decide:after-save`,
`land:push-reject`, each with a count). They are honoured only offline, when the real Artifacts
binding is absent, and only operators can create intents.

Residual: trust adjustments and event publications around a crash are at-most-once (their guard is
saved before the call). A crash in the middle of a landing can still leave `live` ahead of the
ledger, and a push whose response was lost is retried after re-reading the ref (RESULTS.md risks,
unchanged).

## 6. Landing liveness (#14) and budget (#17)

After a failed push to `live`, the trunk re-reads `live`. If it moved, the push lost the
compare-and-swap race: retry, at most 8 times in a row for one winner (then it is handed back). If
it did not move, the remote rejected the push for another reason (hook, policy, pack): that is a
stage-1 failure, retried after the pump's 1 s back-off and handed back after 3, so one bad winner no
longer blocks the queue (H14 lands a later winner behind it).

An attempt cancelled because its principal was revoked frees its slot like a rejection (H17: a
one-slot intent whose sole claimer is revoked can be claimed again).

## 7. Still open

#16 (auth: prod blocker), #18 (taint rule, documented), #20 (trunk reads with write-scoped tokens),
#21 (forks are not deleted after an attempt resolves), #24 (the demo's holdout leak scan still does
not check hidden assertion messages; the adversarial act does, for its own intents), #25, #26, #28
(`claimedAt` overwritten when the fork is ready), #29 (residual of #2). Of the residual risks above,
timing and the verdict bit are inherent to "the code under test runs with the holdouts"; the others
have concrete next steps listed with them.

## Results on this branch

| command | result |
|---|---|
| `core/worker npm run e2e` | 73/73 on three consecutive runs (the 54 demo checks plus 19 adversarial checks), 41-45 s (the adversarial act takes 11-13 s) |
| `core/worker npm test` | 22/22 |
| `core/worker npm run typecheck` | clean (4 diagnostics in sibling packages ignored, as before) |
| `core/worker npm run itest` | PASS |
| `core/scenario npm run validate:fast` | 45 pass + 1 warn (unchanged) |
