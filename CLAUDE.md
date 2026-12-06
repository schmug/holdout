# CLAUDE.md: Holdout

An agent-first git platform on Cloudflare Workers + Artifacts, started for Cloudflare's "Build the next Git platform" competition. **Schmug decided on 2026-10-03 not to enter**, so the contest deadline and the video no longer apply. Agents race on *intents* in throwaway Artifacts forks; Dynamic Workers judge each attempt against hidden holdout tests; winners land on a two-speed trunk (`live` fast, `verified` after batched full checks); conflicts are re-derived by replaying the change's recipe instead of hand-merged; every line is traceable; `revoke` pulls out a compromised agent's or model's work ("a CRL for code").

## Where things stand (2026-10-03)

- Everything so far was built and tested **offline** in a cloud sandbox against a local Artifacts emulator (`emulator/`). **Nothing has run against real Cloudflare yet.** First job: make it work for real (see "First task").
- `core/worker` end-to-end test: 102/102 checks (webhook events), 103/103 with `--events=receipts`. Unit 56, itest, qtest pass. core/git 51, core/recipes 28, emulator 37, core/scenario validate:fast 55/56 (1 expected warning).
- Read first: `SPIKES.md` (results), `core/DESIGN.md` (the contract), `core/worker/README.md` (run, API, Cloudflare mapping), `core/worker/RESULTS.md`, `REVIEW.md` (two reviews; open findings), `core/worker/docs/*.md` (hardening, review-by-exception, real-artifacts, scale), `core/worker/DEPLOY.md` (documentation only).
- Git history: `git log --graph --oneline --all` shows the feature branches (h1 hardening, h2 review-by-exception + contracts, r real-Artifacts mode, s scale, docs) and how they were merged.

## Layout

| dir | what |
|---|---|
| `core/worker/` | The Holdout Worker: IntentDO, TrunkDO, LedgerDO, RadarDO; evaluation (two isolates: visible + sealed holdout); review gate (`src/judge`, `src/review`); landing; revocation; Artifacts adapter (`src/artifacts.ts`); dashboard; agents; e2e. |
| `core/git/` | GitEngine: isomorphic-git in memory, runs in workerd (Artifacts has no server-side merge). |
| `core/recipes/` | `holdout:edit` codemod helper; recipe runners (Node, Dynamic Worker); `performAttempt()`. |
| `core/scenario/` | Demo storefront codebase, 18 intents (beats B1-B9 + LLM), agents, expected outcomes, adversarial act. |
| `emulator/` | Local Artifacts stand-in (git smart HTTP, REST control plane, push webhooks). Tests only. |
| `probes/real-artifacts/` | Measures real Artifacts behaviour (forks, notes, push races, token revocation). |
| `eval-loader/`, `rederive-exp/`, `sim/`, `research/` | Earlier spikes and research (findings in each dir). |

## Commands

```sh
# once per package (no node_modules are committed)
for p in core/git core/recipes core/scenario core/worker; do (cd $p && npm ci); done

cd core/worker
npm test && npm run typecheck
npm run e2e                          # offline, ~60 s, emulator + wrangler dev --local on 127.0.0.1:8788/8820
npm run e2e -- --events=receipts     # offline, no push events
npm run demo                         # paced demo with captions; dashboard http://127.0.0.1:8788/?project=shop
npm run demo:real -- --plan-only     # REAL Artifacts: prints the operation budget, touches nothing
npm run demo:real                    # REAL Artifacts: local Worker + remote Artifacts binding; cleans up after itself
npm run scale -- --quick             # synthetic multi-agent scale run (offline)
```

`demo:real` uses `wrangler.real.jsonc` (remote `ARTIFACTS` binding, namespace `default`) and reuses the `cf auth login` session (`CLOUDFLARE_CF_AUTH=true`). Stop `~/Projects/artifacts-worker`'s `cf dev` first (same port 8788). Budget: ~1,445 Artifacts operations per run, hard cap 2,000.

## Rules (from the owner; do not relax without asking)

- Keep credentials out of source control, git configuration, remote URLs, process arguments and logs. Tokens reach git only via `GIT_CONFIG_COUNT`/`http.extraHeader` environment, scoped to the Artifacts origin.
- **Do not deploy, create event subscriptions/queues in the account, or change billing settings without explicit approval.** Local `wrangler dev` with remote bindings is fine. Artifacts billing starts mid-October (10k ops/month included, then $0.15 per 1k).
- Stop local servers when done; never leave wrangler/workerd/emulator running.
- Hidden holdout tests must never reach agents (names, messages, counts).
- If something fails, explain the blocker; never claim success you didn't verify.
- **Commit and push on your own when you're confident** (owner decision 2026-10-08). While developing, commit and push without waiting to be asked once the change is in scope for the task and its checks pass: the touched package's `npm test` and `npm run typecheck`, plus `npm run e2e` when Worker behaviour changed. If you're not confident (a check fails or was skipped, the change goes beyond the task, or it touches credentials, deploy config or billing), don't push; say what's blocking. Work on a branch; never force-push `main` on either remote.
- **Every push goes to both remotes.** Artifacts `default/holdout` is canonical and GitHub `schmug/holdout` is its mirror. In the local checkout, `origin` is Artifacts (auth through the `git-credential-artifacts` helper set in `.git/config`) and `github` is GitHub, so push the same branch to both: `git push origin <branch> && git push github <branch>`. Cloud sessions have no Artifacts credentials: they push to GitHub and say the Artifacts push is still owed, which is then done from the local checkout (`git fetch github <branch> && git push origin github/<branch>:refs/heads/<branch>`). When a GitHub PR merges, push `main` to Artifacts too so both remotes stay equal. Never put an Artifacts token in a remote URL or on a command line.
- Pushing is not deploying: the deploy, event-subscription and billing rule above is unchanged.

## First task

Run `npm run demo:real -- --plan-only`, then `npm run demo:real`, and fix what real Artifacts does differently from the emulator. Things only a real run can confirm (see `core/worker/docs/real-artifacts.md`): remote binding coexisting with local Durable Objects + Dynamic Workers; workerd → `https://<account>.artifacts.cloudflare.net` git traffic; fork latency and which refs a fork copies (do evidence notes leak hidden-test counts into forks?); error codes over the remote binding; token revocation lag; delete visibility; real op counts. Also run `probes/real-artifacts/run-probe.sh --plan-only` then `./run-probe.sh`. Record real numbers next to the emulator ones in RESULTS.md.

## Then (priority order)

1. Open review findings in REVIEW.md "Second review": S2 (hidden-test count inferable from the judge's p in `why()` and the `Review-Gate` trailer), S6 (attempt routes don't check the caller), S3 (late push events overwrite newer commits), S4, S7; first review's #16 (self-declared agent identity) needs real per-agent credentials before any deploy.
2. Wire Clef for real in local dev (Workers AI binding; `wrangler.real.jsonc` has no AI binding yet, so `demo:real` uses the mock judge).
3. ~~Record the competition video~~ (not entering the contest, decided 2026-10-03).
4. Decided: product name Holdout (renamed everywhere on 2026-10-04, including the agent contract and schema ids; `results/`, `REVIEW.md` and `research/` keep the old name as records); LICENSE (MIT, decided 2026-10-04).
