# Spec: merge gate for Holdout's own repo (approved by Schmug 2026-10-04)

## 1. Problem
Holdout's canonical repo (Cloudflare Artifacts `default/holdout`) has no branch protection or required checks, so anyone holding a write token can move `main` with untested code, and agents have no mechanical gate to merge through. Waiting branches (`claude/e2e-judge-adaptive`, `docs/research-brief`) cannot land under the "merge only through a server-side gate" rule.

## 2. Scope
**In**
- `GateDO` (new, sibling of TrunkDO, in `core/worker/src/do/gate.ts`): one instance per gated repo. Stores land requests, check results keyed by commit SHA, the gate's `main` tip, and a frozen flag.
- Land request = a push to `refs/heads/land/<name>` in the intake repo. Request identity = (name, sha). A newer push replaces the sha.
- Landing rule (strict "not rocket science"): the gate fast-forwards `main` to exactly the SHA the checks ran on. No gate-made merge commits. Requires: every required check `success` for that SHA, current `main` is an ancestor of (or equal to) the SHA, then a CAS push `refs/heads/main` with `expectedOld = main`.
- Check-report API: `GateDO.report({repo, sha, check, status, runId})`, status ∈ success|failure|error|pending. Production caller: the CI Worker over a **service binding** (RPC `WorkerEntrypoint`, no shared secret). No public HTTP route for reports.
- Ops/status read endpoint `GET /gate/:repo` (requests, per-SHA check table, main, frozen).
- CI Worker skeleton `ci/` using `@cloudflare/ci` pinned to exactly `0.2.0`, triggered by `cf.artifacts.repo.pushed` on `default/holdout-work`, refs `refs/heads/land/*` only; checks out the event's `after` SHA; a custom StepNotifier reports per required step to `env.GATE`. Typechecked only; not run (needs Sandbox containers in the account).
- `scripts/mirror-github.mjs`: run by Schmug; pushes canonical `main` to the `github` remote only when it equals the gate's recorded `main` and is a fast-forward of GitHub `main`.
- Offline tests (`test/gate.test.mjs`, emulator + Node git engine): red blocks; missing blocks; error blocks; pass on stale SHA ignored; green on current SHA fast-forwards main by CAS; concurrent push loses the CAS cleanly (no landing recorded, request stays open, gate freezes if main moved to a non-gate SHA); non-fast-forward request blocked as "needs rebase"; report for an unrequired check name ignored.
- Runbook `core/worker/docs/merge-gate-runbook.md` for account steps (Schmug runs them).

**Out**
- Running anything against real Artifacts or deploying. Creating event subscriptions/queues.
- Auto-push to GitHub from the Worker (no GitHub credential in the Worker in v1).
- Gate-made merge commits / a merge queue that batches requests.
- Judging test quality (a candidate can weaken the repo's own tests; holdout-style hidden checks for Holdout itself is follow-up).
- Issue tracking, conformance hang (schmug/holdout#1), Clef, landing the waiting branches.

## 3. Design decisions
**Two repos.** Artifacts tokens are repo-wide (read|write); a token that can push a branch can push `main`. `read_only` repos reject every write including the gate's, and there is no repo update API to toggle it. So:
- `default/holdout` = canonical. Only the gate Worker mints write tokens for it (via its `ARTIFACTS` binding, `REPO_PREFIX`-style allowlist pinned to exactly `holdout` and `holdout-work`).
- `default/holdout-work` = intake. Humans and agents get write tokens here only. Local checkout: `origin` fetch = holdout, `pushurl` = holdout-work.
- The gate fetches the candidate SHA's objects from holdout-work and pushes them to holdout with the CAS ref update.

**Residual and detection.** Any account credential with Artifacts write (Schmug's `cf auth` session, API tokens) can still mint a canonical write token — Artifacts has no per-repo IAM (unverified; runbook asks to confirm). Detective control: an event subscription on canonical `holdout`; a `main` move whose `after` is not the gate's own last landing sets `frozen=true`, publishes `gate.frozen`, and blocks all landings until an operator unfreezes. No automatic revert (a force-push is destructive).

**SHA binding and staleness.** Results are stored under `check:<sha>:<name>`. A result only counts for the request whose current head is that SHA. A newer push to `land/<name>` changes the head; old results remain stored but never satisfy the new SHA. Latest report per (sha, name) wins by `reportedAt`, except `success` after `failure` for the same runId is rejected (a run's verdict is final). Reports may arrive before the push event; the gate re-evaluates on both.

**Required-check list** comes from Worker config (`GATE_REQUIRED_CHECKS`, wrangler var), never from repo content, so a candidate cannot edit its own requirements. Changing it is a deploy, which Schmug approves.

**Who reports.** The verdict is computed by the CI Workflow orchestrator from each step's exit status. The Sandbox that runs candidate code holds no credential that can report or push: the service binding lives on the CI Worker, not inside the container; the CI token is read-only on holdout-work. Review cloudflare/ci #8/#9/#15 before enabling; pin 0.2.0.

**TrunkDO vs sibling.** Sibling `GateDO` (~300 lines) reusing `makeGit` (fetchRef, isAncestor, pushRefs with expectedOld) and `TokenCache`. TrunkDO is 2.5k lines of intent/oracle/notes logic; a small separate DO is auditable as a security boundary.

**Changes from the second opinion (draft 2).**
- Result key is `(sha, check, runId, policyDigest)`. `policyDigest` = sha256 of the required-check list + the CI pipeline version the orchestrator reports. A result under another digest never counts. A run's terminal verdict is final (no success-after-failure for one runId).
- The gate records the SHA it is about to CAS *before* pushing; canonical `pushed` events whose `after` is in the gate's landed set are ignored, so the gate's own landing never freezes it.
- A canonical `main` deletion (`after` = 40 zeros) or a move to a non-gate SHA freezes the gate.
- Periodic reconcile: an alarm ls-refs canonical every `GATE_RECONCILE_MS` (default 1 h, ≈720 ops/month) and freezes on drift; events are wakeups, not authorization.
- Before CAS the gate re-reads `main` via ls-refs and re-checks ancestry; it never runs a git merge (no candidate `.gitattributes` drivers run next to the write token). No LFS in the repo (checked: no `.gitattributes`).
- CI sandbox hardening is a runbook prerequisite: detached checkout of the exact SHA, verdict from exit status only, no binding/secret/write token in the container, egress denied where the SDK allows, raw runner logs treated as public.

**Ops budget** (real run, per land request push): CI clone ~3 git requests; gate ls-refs canonical 1, fetch candidate ~3, push canonical ~2, token mints ≤2 (cached 1 h). ≈ 11 ops per request-push. 100/month ≈ 1.1k ops, inside the 10k free tier. Cap: `MAX_OPS` meter already exists; gate checks it.

## 4. Acceptance criteria
- `test/gate.test.mjs` covers the 8 cases in Scope and passes offline; full `npm test` and `npm run typecheck` in core/worker pass with counts reported.
- With no `success` for every required check on the request's current SHA, `main` on the emulator's canonical repo is unchanged (asserted via ls-refs).
- A CAS loss records no landing and leaves the request open; a non-gate `main` move sets `frozen`.
- No token appears in any log line, error message, or `GET /gate/:repo` response (test greps captured logs for the emulator token).
- Runbook lists every account-side step with exact commands and an op estimate; Schmug approves it.

## 5. Open questions (for Schmug)
0. **Same-account residual (raised by all three reviewers).** Any credential with Artifacts write on the account — including the `cf auth` session agents use for `demo:real` and `wrangler deploy` — can mint a canonical write token or redeploy the gate. Options: (a) accept it, with detect-and-freeze plus reconcile as the control; (b) move canonical `holdout` + the gate Worker to a separate Cloudflare account whose credentials agents never hold; (c) also add a GitHub ruleset on the mirror's `main` restricted to the mirror push key.
1. Two repos (holdout + holdout-work) vs one repo with detect-and-freeze only? Recommendation: two repos.
2. On an out-of-band `main` move: freeze (recommended) or auto-revert by force-push?
3. Required checks for v1: core/worker unit + typecheck, core/git, core/recipes, emulator? e2e (~60 s, needs wrangler in the sandbox) later?
4. Mirror: manual script (recommended v1) or Worker pushes with a fine-grained GitHub PAT?
5. Request trigger: push to `land/<name>` (recommended) or an explicit `POST /gate/:repo/requests`?

## 6. Decisions (Schmug, 2026-10-04)
- Q0 residual: **separate Cloudflare account.** Canonical repo, intake repo, gate Worker and CI Worker all live in a second account ("gate account"). Agents never hold a gate-account credential; they get repo-scoped, short-TTL write tokens for the intake repo only. The current `default/holdout` in the dev account stops being canonical once migrated (no rename/transfer API: create new repos, push history).
- Q1 two repos: yes (both in the gate account).
- Q2 out-of-band move: freeze, no auto-revert. Unfreeze = an owner deploy setting `GATE_UNFREEZE_MAIN=<sha>` equal to canonical main (the deploy is the approval; no mutating HTTP route).
- Q3 checks v1: core/worker `npm test` + `npm run typecheck`, core/git, core/recipes, emulator tests. e2e later.
- Q4 mirror: manual script.
- Q5 trigger: push to `refs/heads/land/<name>` on the intake repo.

- Update 2026-10-04: the runbook is approved. While testing, stay in one account (the primary, which has Workers Paid) with test repos `holdout-gate-test` and `holdout-gate-test-work`. The separate gate account is still the target before the gate guards the real `main`.

## 7. Build notes
- Logic in `core/worker/src/gate/gate.ts` (class `Gate`: storage + GitOps + config injected, testable in Node). `src/do/gate.ts` = thin `GateDO`. Separate entry `src/gate-worker.ts` + `wrangler.gate.jsonc` so the gate deployment exposes only gate routes (queue consumer, `GET /gate`, `GateEntrypoint.report` RPC).
- Second-opinion transcript summary: `core/worker/docs/merge-gate.md`.
