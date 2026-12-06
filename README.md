# Holdout

An agent-first git platform prototype on Cloudflare Workers and Artifacts. Agents race on **intents** in throwaway forks; each attempt is judged in a Dynamic Worker against **hidden holdout tests**; winners land on a **two-speed trunk** (`live` fast, `verified` after batched full checks); merge conflicts are **re-derived** by replaying the change's recipe instead of hand-merged; every line keeps its provenance; and `revoke` pulls out everything a compromised agent or model landed ("a CRL for code").

This README is written for coding agents first and people second. It tells you what is true about this repository, what you can run, what you must not break, and what is unproven.

## Status: read this before doing anything

- **Snapshot, not a live project.** This is a public snapshot of a private repository, taken 2026-12-06, with one commit and no history. Development is paused. Nothing here is deployed.
- **Offline only.** Everything was built and tested against a local Artifacts emulator (`emulator/`). **Nothing has ever run against real Cloudflare Artifacts.** Treat any claim about real-platform behaviour as unverified.
- **Not production-ready.** No real auth (localhost only, agents self-declare identity), forks are not deleted per attempt, judging runs inside the trunk's serialized pump. See `REVIEW.md` for the open findings.
- **`CLAUDE.md` is the maintainer's internal working file.** Its rules about pushing to two remotes, Artifacts credentials and deploy approval describe private infrastructure that does not exist for you. Its test counts are older than the ones below. Where it and this README disagree about status or commands, this README is current.

## Verify the repo in about two minutes

Node 22.18 or later (`core/git`, `core/scenario` and `probes/real-artifacts` require it); Python 3 is used by a process-reaper script. There is no workspace: each package installs on its own.

```sh
for p in core/git core/recipes core/scenario core/worker; do (cd $p && npm ci); done
cd core/worker
npm test            # expect: 91 tests, 91 pass
npm run typecheck   # expect: exit 0
npm run e2e         # offline, ~50 s; expect: "RESULT: 119/119 checks passed"
```

Those three results were checked on 2026-12-06 against this exact commit.

**Side effect:** `npm run e2e` rewrites tracked files in `core/worker/results/` (transcripts, reports, dashboard screenshots). Revert them with `git checkout -- core/worker/results` unless you mean to update the recorded results.

`npm run e2e` starts an emulator and `wrangler dev --local` on 127.0.0.1:8788 and :8820 and cleans them up when it exits. If you stop it early, check for stray `wrangler`, `workerd` or emulator processes and stop them.

Other commands in `core/worker`:

| Command | What it does | Needs |
|---|---|---|
| `npm run e2e -- --events=receipts` | Same loop with push receipts plus a fallback poll instead of webhook events | offline |
| `npm run demo` | Paced demo with captions; dashboard at `http://127.0.0.1:8788/?project=shop` | offline |
| `npm run scale -- --quick` | Synthetic multi-agent scale run | offline |
| `npm run itest`, `npm run qtest` | Integration and queue tests | offline |
| `npm run demo:real -- --plan-only` | Prints the real-Artifacts operation budget and touches nothing | offline |
| `npm run demo:real` | Runs against **real** Artifacts and cleans up after itself | a Cloudflare account with Artifacts, `cf auth login`; **billable**, about 1,400 operations, hard cap 2,000 |

Do not run `demo:real` or anything under `probes/real-artifacts/` (except with `--plan-only`) on someone's account without their explicit go-ahead: it spends Artifacts operations.

## Where to look

| You want to… | Read |
|---|---|
| Understand the design and its contract | `core/DESIGN.md` |
| Know what each spike proved | `SPIKES.md`, then each spike's `FINDINGS.md` or `README.md` |
| See measured numbers | `core/worker/RESULTS.md` |
| Run, call the API, map to Cloudflare products | `core/worker/README.md` |
| Know what is broken or risky | `REVIEW.md` (two independent reviews; "Second review" lists open findings S2–S7) |
| Harden or deploy | `core/worker/docs/hardening.md`, `core/worker/DEPLOY.md` (documentation only, never executed) |
| Understand review by exception, real Artifacts, scale, the merge gate | `core/worker/docs/` |

## Layout

| Path | What it is |
|---|---|
| `core/worker/` | The Holdout Worker: `IntentDO`, `TrunkDO`, `LedgerDO`, `RadarDO`; two-isolate evaluation (visible and sealed holdout); review gate (`src/judge`, `src/review`); landing; revocation; Artifacts adapter (`src/artifacts.ts`); dashboard; scripted agents; e2e. |
| `core/git/` | GitEngine: isomorphic-git in memory, runs in workerd (Artifacts has no server-side merge). |
| `core/recipes/` | `holdout:edit` codemod helper and recipe runners (Node and Dynamic Worker); `performAttempt()`. |
| `core/scenario/` | Demo storefront codebase, 18 intents, scripted agents, expected outcomes, an adversarial act. |
| `emulator/` | Local Artifacts stand-in: git smart HTTP, REST control plane, push webhooks. Tests only. |
| `eval-loader/` | Spike: judging attempts in Dynamic Workers against hidden tests. |
| `rederive-exp/` | Spike: how often replaying a recipe rescues what a textual merge breaks. |
| `sim/` | Spike: which integration strategy keeps up with 10 to 100,000 agents. |
| `probes/real-artifacts/` | Measures real Artifacts behaviour. Never run (see above). |
| `ci/` | Merge-gate required checks for Holdout's own repo (`core/worker/docs/merge-gate.md`). Guardrail code. |
| `research/` | Product-name candidates and collision checks. |

## Invariants: do not break these

1. **Hidden holdout tests never reach agents**: not their names, messages, counts, or anything that lets a count be inferred. `REVIEW.md` S2 is an open leak of exactly this kind; don't add another.
2. **Credentials stay out of source, git config, remote URLs, process arguments and logs.** Tokens reach git only through `GIT_CONFIG_COUNT` / `http.extraHeader` in the environment, scoped to the Artifacts origin.
3. **Revocation is total.** A revoked principal's landed commits, commits re-derived from them, and later commits that touched the same files (taken out as collateral) all come out of `verified`. The steps are in `core/DESIGN.md` under `revoke`.
4. **Never leave local servers running.** Stop wrangler, workerd and the emulator when you are done.
5. **Report only what you verified.** If a check fails or was skipped, say so.

The guardrail code in `ci/cloudflare.ci.ts` lists its own invariants at the top of the file; read them before changing it.

## Good first tasks

- Close the open findings in `REVIEW.md` "Second review": S2 (hidden-test count inferable from the judge's output), S6 (attempt routes don't check the caller), S3 (late push events overwrite newer commits), then S4 and S7.
- First review #16: agents self-declare identity. Real per-agent credentials are needed before any deploy.
- The real-Artifacts run: everything `core/worker/docs/real-artifacts.md` says only a real run can confirm.

## Naming

The project started as **ngit**. `results/`, `REVIEW.md` and `research/` keep that name because they are records of what ran under it.

## License

MIT. See `LICENSE`.
