# Merge gate for Holdout's own repo

Status 2026-10-04: built and tested offline (emulator + workerd). Nothing deployed. Testing runs in the primary account (one account; not a security boundary) with test repos `holdout-gate-test` and `holdout-gate-test-work`; the separate gate account comes before relying on the gate (runbook, Test mode). Spec and owner decisions: `.claude/plans/merge-gate.md`. Account steps: `docs/merge-gate-runbook.md`.

This gate protects **Holdout's own source**. It is separate from TrunkDO, which gates agent intents onto a *project's* `live`/`verified`.

## Shape

| piece | file | where it runs |
|---|---|---|
| gate logic (`Gate`) | `src/gate/gate.ts` | inside GateDO |
| `GateDO` (one per canonical repo) | `src/do/gate.ts` | gate Worker |
| gate Worker entry (queue, `GET /gate`, `GateEntrypoint.report`) | `src/gate-worker.ts`, `wrangler.gate.jsonc` | gate account |
| CI Worker (cloudflare/ci 0.2.0, pinned) | `ci/cloudflare.ci.ts`, `ci/wrangler.jsonc` | gate account |
| mirror to GitHub | `scripts/mirror-github.mjs` | owner's machine |
| tests | `test/gate.test.mjs` (18), `scripts/gate-smoke.mjs` | offline |

Flow: a developer or agent pushes `refs/heads/land/<name>` to the intake repo `holdout-work`. That push event goes two places. (1) The CI Workflow runs the 5 required checks on the exact SHA and reports each verdict to `GateEntrypoint.report` over a service binding. (2) The gate's queue records the request. Once every required check is `success` for the request's current SHA, the gate re-reads canonical `main` and the land ref, checks that `main` is an ancestor of the SHA, and CAS-pushes `main` to that SHA on canonical `holdout`.

## Invariants (security boundary; changing them needs Schmug's approval)

1. Only the gate writes canonical `holdout`. It does so only as a fast-forward CAS (`expectedOld` = the gate's `main`) to exactly the SHA that the checks passed on. The gate makes no merge commits and never runs `git merge`.
2. A result counts only when its `(sha, check)` matches the request's current head and its pipeline matches `GATE_PIPELINE`. A run's final verdict (same `runId`) cannot be changed. A new run of the same check may replace an old one.
3. The required-check list and the pipeline version come from Worker config (`wrangler.gate.jsonc`, plus `CHECKS`/`PIPELINE` in `ci/cloudflare.ci.ts`). They never come from repo content. Changing them takes an owner deploy.
4. Every public `Gate` method is serialized with a mutex, because a DO input gate stays open across outbound fetches. Without the mutex, two concurrent reports would race to `land()` and the CAS loser would freeze the gate.
5. The gate freezes on any of: a canonical ref change it did not make (including deleting `main`), a rollback of `main` to an earlier landing, a CAS loss to someone else's push, drift found by the hourly reconcile, or a reconcile that cannot run because the op budget is exhausted. It never auto-reverts. To unfreeze, the owner deploys with `GATE_UNFREEZE_MAIN` set to the current canonical `main`. Each acknowledged SHA works once, so a value left set never undoes a later freeze.
6a. Ops: only the first bootstrap and the hourly reconcile read canonical `main`. `GET /gate`, reports and events spend no Artifacts ops, so an unauthenticated caller cannot drain `MAX_OPS`. A canonical event is recorded even when Artifacts is unreachable.
6b. A landing whose push succeeded but whose bookkeeping did not (eviction, or a lost response) is recorded on the next reconcile or the post-CAS re-read. It is not left as drift.
6. Events only wake the gate; they don't authorize anything. Before a landing it re-reads `main` (ls-refs) and the land ref (fetch). If the land ref moved, the request waits for checks on the new head.
7. No token is logged, stored or returned. Tokens live inside `TokenCache`/GitOps only. The gate holds a write token for canonical and a read token for intake.
8. CI: check runners declare no `cache`, because a cloudflare/ci cache hit skips the command. The verdict is the runner's outcome as seen by the orchestrator. Reports are sent from orchestrator `step.do` calls. The Sandbox gets a one-hour read token for intake (used for checkout) and nothing else.

## Second opinion (2026-10-04, security-boundary trigger)

Three backends, given a blind packet (decision, constraints and options; no stated preference). All three answered:
- Grok `grok-4.7-xhigh`
- Astra `gpt-daybreak-blue-latest` (no memory contamination: the log has no `.codex/memories` reads)
- Luna `gpt-5.6-luna-max`

All three made the same choices: two repos, freeze rather than revert, service-binding reports, fast-forward to exactly the checked SHA, config-held check list, manual mirror.

| objection | raised by | disposition |
|---|---|---|
| Inside one account, any credential with Artifacts write can mint a canonical write token or redeploy the gate (this includes the `cf auth` session agents use) | all three | **Avoided by owner decision**: canonical, intake, gate and CI move to a separate Cloudflare account that agents never hold credentials for |
| The gate's own CAS push emits a canonical `pushed` event that would freeze it | Grok | avoided: the SHA is recorded as `landing` before the push; events for a landed SHA are ignored (test 10) |
| Deleting `main` (`after` = zeros) | Grok | avoided: freezes (test 10) |
| Results must be bound to a run and a policy, not only to a SHA | all three | avoided: `runId` and pipeline version are part of the result; final verdicts can't change (tests 3, 5) |
| A periodic reconcile is needed; events alone are not authorization | Astra, Luna | avoided: alarm-driven reconcile plus pre-landing re-reads (tests 7, 11) |
| A git merge in the gate would run the candidate's `.gitattributes` drivers; LFS objects could be dropped during the object copy | Grok | disproved: the gate only fast-forwards (no merge), and the repo has no `.gitattributes` or LFS (checked 2026-10-04) |
| Fast-forward-only can livelock when agents push faster than CI | Grok, Astra | accepted for a solo repo: the request is blocked with "rebase and re-run" |
| A sandbox escape could forge the RPC | Grok | residual: see the runbook's CI hardening section and follow-up issues |

## Residuals (not solved by this build)

- The CI Worker's `ARTIFACTS` binding covers the whole namespace, so it could mint a canonical write token. Fix: put canonical and intake in different namespaces and bind CI only to the intake namespace (follow-up).
- The cloudflare/ci example gives `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` to the Sandbox to save workspace snapshots. Hostile test code could overwrite another run's snapshot in the same bucket. Mitigations: a dedicated bucket, keys scoped to that bucket, no cross-run cache. Review upstream issues #8/#9/#15 before enabling.
- Candidate code can weaken the repo's own tests. The gate guarantees "the repo's checks passed at this SHA", not that the checks are good.
- The GitHub mirror's `main` is unprotected (a mirror ruleset was not chosen).
- Verified only offline. Not yet observed on real Artifacts: CAS semantics, the event envelope, the cross-repo object copy, cloudflare/ci on Sandbox, and the service binding.

## Commit security review (2026-10-05)

The background review of `07cba80` reported 5 findings: authorization logic in `gate.ts`; and fail-open monitoring, fail-open freeze state, state drift and an op-cap bypass in `do/gate.ts`. It gave summaries only. The fixes above (invariants 5, 6a, 6b) were written test-first, as tests 14-18 in `test/gate.test.mjs`.
