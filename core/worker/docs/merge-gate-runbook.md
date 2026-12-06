# Merge gate runbook (owner runs every step; agents do not)

Status: approved by Schmug 2026-10-04. No step has been run. Design: `docs/merge-gate.md`. Everything below happens in a **second Cloudflare account** (the "gate account"), whose credentials no agent session ever holds (owner decision 2026-10-04).

Run these from a shell that is not shared with an agent session. Don't export the gate account's token into a shell a Claude session uses, and don't run `cf auth login` / `wrangler login` for the gate account inside one.

## Test mode: one account (current, Schmug 2026-10-04)

While the gate is being tested, everything runs in the **primary account**, which already has Workers Paid. In this mode the gate is **not a security boundary**: any credential with Artifacts write in the account, including the `cf auth` session agents use, can mint a write token for the canonical repo or redeploy the gate. Test mode exercises the mechanics only. Move to the gate account (steps 1-9 below) before relying on the gate to protect `main`.

Test-mode differences from the steps below:
- Skip step 1. Use your existing primary-account login, run from your own shell.
- Use a dedicated pair of test repos, not the live `default/holdout`: canonical `holdout-gate-test`, intake `holdout-gate-test-work`. The gate freezes on any canonical ref change it did not make, and people and agents push branches to `default/holdout` today, so pointing the gate at it would freeze it immediately.
- Set these in `wrangler.gate.jsonc`: `GATE_CANONICAL_REPO=holdout-gate-test`, `GATE_INTAKE_REPO=holdout-gate-test-work`, `ACCOUNT_ID=<primary account>`. `REPO_PREFIX=holdout` already covers both repos.
- Set these in `ci/`: `INTAKE.repo` in `cloudflare.ci.ts`, and `filter.repo_name` in `wrangler.jsonc`, to `holdout-gate-test-work`.
- Step 3: create the two subscriptions for the test repos.
- Step 7: run the smoke against the test repos. Seed both with the current `main`.
- Ops: the test repos share the primary account's Artifacts allowance with `demo:real` (about 1,445 ops per run). Keep `MAX_OPS=3000` on the gate.
- Teardown: delete the test subscriptions, queues, both Workers, the R2 bucket and the two test repos.

## 0. Decisions to confirm before starting

- **Billing.** Containers (the CI Sandbox), Workflows and Durable Objects need the Workers Paid plan on the gate account. Turning that on is a billing change, so it is your call. Artifacts billing starts 2026-10-14; this plan assumes each account gets its own 10k ops/month allowance, which is unverified.
- **Ops cap.** `MAX_OPS=3000` per month on the gate. Expected usage: about 11 ops per push to a `land/` ref, plus about 720/month for the hourly reconcile. At 100 land pushes a month that is ≈1.8k.

## 1. Gate account and a scoped token

1. Create the account in the dashboard. Note its account id (`GATE_ACCOUNT_ID`).
2. Create an API token used only by you, with: Workers Scripts Edit, Queues Edit, Event Subscriptions Edit, Artifacts Edit, Containers Edit, Workflows Edit, R2 Edit, all limited to the gate account. Store it in your password manager. Never put it in a repo, a `.dev.vars` file, or a shell an agent uses.

## 2. Repos (namespace `default`)

The token goes to curl on stdin (`-K -`), never as an argument (`printf` is a shell builtin, so it does not appear in the process list).

There is no repo rename or transfer API, so this creates new repos and pushes the existing history to them. The current dev-account `default/holdout` becomes a read-only historical copy (you stop pushing to it).

```bash
export CLOUDFLARE_ACCOUNT_ID=<GATE_ACCOUNT_ID>
```

```bash
printf 'header = "Authorization: Bearer %s"\n' "$GATE_TOKEN" | curl -sS -K - -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/artifacts/namespaces/default/repos" -H 'content-type: application/json' --data '{"name":"holdout"}'
```

```bash
printf 'header = "Authorization: Bearer %s"\n' "$GATE_TOKEN" | curl -sS -K - -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/artifacts/namespaces/default/repos" -H 'content-type: application/json' --data '{"name":"holdout-work"}'
```

Seed both repos with the current gated `main`. Push `main` first so each new repo's HEAD follows `main`. Pass a short-lived write token through the environment only (`GIT_CONFIG_COUNT`/`http.<origin>.extraHeader`), never in a URL or argument. After seeding, the gate is the only writer of `holdout`. Revoke the seeding token.

## 3. Queue and event subscriptions (one per repo)

```bash
npx wrangler queues create holdout-gate-events
```

```bash
npx wrangler queues create holdout-gate-events-dlq
```

Create two subscriptions (`artifacts.repo`, events `pushed`) to `holdout-gate-events`: one with `repo_name: holdout`, one with `repo_name: holdout-work`. Use the curl form in `DEPLOY.md` §4, since wrangler 4.147.0 cannot pass `repo_name` (workers-sdk#16043). The namespace and repo name must match exactly; a mismatch fails silently.

## 4. Gate Worker

1. Edit `wrangler.gate.jsonc`: set `ACCOUNT_ID` to the gate account id. Leave `GATE_UNFREEZE_MAIN` empty.
2. `npm run build:gate`. This is a dry run; check the binding list.
3. `npx wrangler deploy -c wrangler.gate.jsonc`.
4. Put Cloudflare Access in front of the Worker's route (`GET /gate`). For any service token, set Action = Service Auth, not Allow.
5. First request: `GET /gate`. The gate bootstraps by adopting the current canonical `main`. Check that `main` equals the SHA you seeded.

## 5. CI Worker (`ci/`)

1. Before enabling, read cloudflare/ci issues #8, #9 and #15 (credentials leaking into failure output or step state).
2. Create a dedicated R2 bucket `holdout-gate-ci-snapshots`, and R2 keys scoped to that bucket only. Run `wrangler secret put R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Do **not** set `CF_TOKEN`; no runner requests Cloudflare credentials.
3. Set `CLOUDFLARE_ACCOUNT_ID` in `ci/wrangler.jsonc`, then `cd ci && npm ci && npm run typecheck && npm run build`.
4. `npx wrangler deploy`. The gate Worker must already exist, because the service binding targets `holdout-gate#GateEntrypoint`.
5. Treat raw runner logs as public. Upstream says `CiRunnerResult.logs` is not redacted.

## 6. Tokens for humans and agents

- Agents and you get **repo-scoped write tokens for `holdout-work` only**, minted by you from the gate account with a short TTL. Nobody but the gate's own binding writes `holdout`. Readers get read tokens for `holdout`.
- Local checkout: fetch from canonical, push to intake.

```bash
git remote set-url --push origin https://<GATE_ACCOUNT_ID>.artifacts.cloudflare.net/git/default/holdout-work.git
```

- To land: `git push origin HEAD:refs/heads/land/<name>`. Watch `GET /gate`.

## 7. First landing (smoke)

Push a trivial change to `land/smoke`. Expect: 5 checks report, `main` fast-forwards, the gate logs `gate.landed`. Then mirror:

```bash
node core/worker/scripts/mirror-github.mjs --expect <gate main sha>
```

Re-run that command with `--push` after reading the plan it prints.

## 8. If the gate freezes

1. `GET /gate` shows `frozen.reason` and the observed SHA.
2. Review what moved `main` and revoke the credential that did it.
3. Restore `main` yourself if needed. That is a force-push, so it's your decision.
4. Deploy with `GATE_UNFREEZE_MAIN=<current canonical main>`, confirm it unfroze, then redeploy with the variable cleared.

## 9. Teardown

Delete the two subscriptions, the queues, both Workers, the R2 bucket, and the repos (only once canonical lives elsewhere).
