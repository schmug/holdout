# Holdout on real Cloudflare Artifacts (local, nothing deployed)

Status, 2026-10-03: everything below works end to end against the local emulator, including a dry run of the real-mode script (`npm run demo:real -- --emulator`). The sandbox that built it cannot reach Cloudflare, so the real run itself has not happened yet. [What only the real run can confirm](#what-only-the-real-run-can-confirm) lists the open questions.

## Commands (on your Mac)

```sh
cd ~/Projects/holdout-spike/core/git      && npm ci   # node_modules from the Linux sandbox won't run on macOS
cd ../recipes && npm ci
cd ../scenario && npm ci
cd ../worker  && npm ci
npm run demo:real -- --plan-only       # operation budget only; touches nothing
npm run demo:real                      # preflight, budget, asks, runs (about 5-10 min), cleans up, audits, summarizes
open results/real/holdout-run-*/summary.md
npm run demo:real -- --cleanup-stale   # only if a run died: lists holdout-run-* repos, asks, deletes them
```

You need Node 22.18 or newer, git 2.31 or newer, the `cf` CLI signed in (`cf auth login`), and Workers Paid with Artifacts. Ports 8788 and 8829 must be free: stop artifacts-worker's `cf dev`, which also uses 8788. If your login sees several accounts, prefix the command with `CLOUDFLARE_ACCOUNT_ID=<id>`.

Options: `--yes` (don't ask), `--keep` (leave the dashboard up after the run; Ctrl-C cleans up), `--max-ops N`, `--no-conformance`, `--pace MS`, `--deadline-scale N`, `--auth wrangler` (use `npx wrangler login` or `CLOUDFLARE_API_TOKEN` instead of your cf login), `--emulator` (offline dry run; the numbers mean nothing).

While it runs, the dashboard is at `http://127.0.0.1:8788/?project=holdout-run-<UTC>-<hex>-shop`, and the script prints the operations used every 30 s.

## What runs where

| piece | where | how |
|---|---|---|
| Holdout Worker (Durable Objects, Dynamic Workers, dashboard) | your Mac, local workerd | `wrangler dev -c wrangler.real.jsonc` on 127.0.0.1:8788, started without `--local` |
| `env.ARTIFACTS` | real Artifacts, namespace `default` | wrangler's remote binding: a short-lived remote-binding session, the same mechanism artifacts-worker's `cf dev` uses. It is a preview session, not a deployment. |
| Worker git traffic (fetch, CAS push, notes) | workerd on your Mac to `https://<account>.artifacts.cloudflare.net` | `GitEngine` with `Authorization: Bearer <token>`, using the Worker's own 10 to 60 minute tokens |
| agents (9 scripted agents) | your Mac, git CLI | clone and push their fork over HTTPS with a 15-minute token, sent in a header scoped to that origin (`http.<origin>/.extraHeader` via `GIT_CONFIG_COUNT`) |
| push signals | Worker | agent receipts verified with ls-refs, plus a fallback poll every 15 s. There are no Artifacts events: they need a deployed consumer. |

How the remote binding authenticates: the script starts wrangler with `CLOUDFLARE_CF_AUTH=true`. With that variable set, wrangler 4.147's remote-binding auth uses the cf CLI's OAuth login instead of wrangler's own; `cf dev` sets the same variable for its children. It also passes `CLOUDFLARE_ACCOUNT_ID`, so wrangler never has to ask which account to use. No API token is created, stored or printed.

### wrangler and cf configuration

| | cf CLI (`cloudflare.config.ts`, artifacts-worker) | wrangler (`wrangler.real.jsonc`) |
|---|---|---|
| binding | `bindings.artifacts({ namespace: "default", dev: { remote: true } })` | `"artifacts": [{ "binding": "ARTIFACTS", "namespace": "default", "remote": true }]` (wrangler 4.145.0 or newer) |
| dev server | `cf dev` (Vite plugin) | `wrangler dev`, **without `--local`**. `--local` sets `dev.remote = false`, which disables every remote binding, and Artifacts has no local simulator. |
| auth | `cf auth login` | the same login through `CLOUDFLARE_CF_AUTH=true`, or `--auth wrangler` |

The emulator stays the default: `npm run dev`, `e2e`, `itest`, `qtest` and `demo` use `wrangler.jsonc` with `--local`. `wrangler.production.jsonc` is the deploy shape; see [DEPLOY.md](../DEPLOY.md).

Per-run vars come in through `--var`: `ACCOUNT_ID` (the git origin is `https://<ACCOUNT_ID>.artifacts.cloudflare.net`), `REPO_PREFIX=holdout-run-<UTC>-<hex>-`, `MAX_OPS`, `OPS_RESERVE`, `PUSH_POLL_MS=15000` and `AUDIT_TOKENS=1`. With an empty `REPO_PREFIX`, the real config refuses every repo, so running `wrangler dev -c wrangler.real.jsonc` by hand cannot touch your existing repos.

## The adapter: mismatches found and fixed

`src/artifacts.ts` is now typed against the real binding's own definitions (`Artifacts`, `ArtifactsRepo` and `ArtifactsError` from `@cloudflare/workers-types` 5.20261003.1). The emulator client is wrapped so that it implements the same interfaces, so TypeScript catches any drift. The contract the Worker relies on lives in `src/conformance.ts`. It runs against the emulator in `npm test` (`test/conformance.test.mjs`) and against the real binding as the first step of `demo:real` (`POST /api/conformance`, about 38 operations). The contract also records which refs a `defaultBranchOnly` fork copies (it pushes `live`, `side` and `refs/notes/evidence` first), the revoked-token status, revocation lag and delete visibility.

| # | mismatch | effect on real Artifacts | fix |
|---|---|---|---|
| 1 | `IntentDO.claim` read `(await A.get(fork)).remote` | **every claim breaks**: a real repo handle is an RPC stub with no metadata properties, so agents would get no usable remote | use `fork()`'s result `.remote`, checked against the expected origin |
| 2 | forks assumed to be synchronous | real `fork()` returns while the fork is still `forking`, so `get()` throws `FORK_IN_PROGRESS` and `log()` can be empty | `getRepoWhenReady()` backs off (300 ms, 500, 800, ... 2.5 s, up to 30 s); the base comes from `log()` with retries, then from ls-refs |
| 3 | `get()` right after `create()` | can throw `CREATE_IN_PROGRESS` | same wait, built into the adapter |
| 4 | adapter types: `listTokens(state?)` returned an array, `list()` returned `cursor: string \| null`, `readFile` took an optional `ref`, repos had `name`/`remote`/`defaultBranch` properties | type-level drift from the binding | replaced by the workers-types interfaces |
| 5 | `isArtifactsError` matched only on `name === "ArtifactsError"` | an error that crosses an RPC or remote-binding boundary can lose its properties | `artifactsErrorCode()` reads `.code`, then `.numericCode` (the REST numbers 10100-10402), then the message |
| 6 | `gitUrl()` always built the emulator URL | git would never reach real Artifacts | real: `https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<ns>/<repo>.git`; every git request checks the origin before a token is sent (`assertGitOrigin`) |
| 7 | `TokenCache.drop` revoked by token id | a freshly minted id may not be revocable yet (the probe's question 4e) | revoke by plaintext (the cache holds it); agent tokens (id only) are retried |
| 8 | repo handles were never disposed | RPC stubs piled up until the request ended | `withRepo()` disposes every handle |
| 9 | REST `DELETE` returns 202 (asynchronous) | a deleted repo can still be listed for a moment | cleanup re-lists and reports anything still pending |

The GitEngine transport already sends the full token (`art_v1_<40 hex>?expires=<unix>`) as a Bearer header, never puts credentials in URLs, and works over HTTPS. Its only protocol assumption is that the server answers a v0/v1 advertisement when no `Git-Protocol` header is sent, which is standard git behaviour.

### Real vs emulator, as normalized by the adapter

| behaviour | real binding (types + docs) | raw emulator client | adapter |
|---|---|---|---|
| repo handle | RPC stub; metadata via `info()` | plain object with `name`/`remote` properties | the Worker never reads properties |
| `fork()` | asynchronous (`forking`, `FORK_IN_PROGRESS`) | synchronous; result has `objects` | waits; drops `objects` |
| `log()` of an unknown ref | `[]` | throws `NOT_FOUND` | `[]` |
| commit `message` | one trailing newline removed | newline kept | removed (found by the contract test) |
| `authoredAt`/`committedAt` | Unix seconds | ISO strings | seconds (found by the contract test) |
| `readCommit`/`readTree`/`readBlob` of a missing object | `null` | throws `NOT_FOUND`; `readTree` returns `{hash, entries}` | `null`; entries array |
| `listTokens()` | `{tokens (every state), total}` | array of active tokens | all states, `{tokens, total}` |
| `list()` | `cursor?: string`; no `remote` per repo | `cursor: null` on the last page | omitted |
| error `numericCode` | ALREADY_EXISTS 10201, NOT_FOUND 10200, INVALID_TTL 10103, FORK_IN_PROGRESS 10303, ... | 10005, 10004, 10003, ... | the real numbers |
| `description` when unset | `null` | `""` | passed through (unused) |
| token ids | opaque 16 chars `[0-9a-z]` | derived from the secret, same shape | never derived |
| `revokeToken` on an already revoked token | unknown (the contract records it) | `true` | n/a |
| emulator-only codes | none (the binding is pre-authorized) | `UNAUTHORIZED`, `FORBIDDEN`, `IMPORT_FAILED` | kept, emulator only |

## Push signals without deploying

Production would use Artifacts events, but an event subscription needs a deployed consumer. The local path uses two signals instead, and the default e2e keeps the emulator's webhook path.

1. **Receipts.** After `git push`, the agent calls `POST /attempts/:id/pushed {commit, pushedAt}`; MCP clients call the new `report_push` tool. The Worker never trusts the claim. It reads the fork's refs with one info/refs request (ls-refs) and evaluates whatever commit is really at the tip of `live`.
   - A receipt for a commit that is not there gets 409 and starts nothing.
   - A malformed commit gets 400.
   - A receipt for a push the Worker already saw is an idempotent 200 duplicate.
   - `IntentDO.onPush` is idempotent across all paths (webhook, queue, receipt, poll), and each push is evaluated exactly once (an e2e check).
   - The scripted agents of the e2e's adversarial act ([hardening.md](hardening.md)) send receipts too, so the act also runs with `--events=receipts`. It runs on the emulator only: its fault hooks are off with a real binding and its repos are not in the op budget, so `--external` (and `npm run demo:real`) skips it.
2. **Fallback poll.** Every `PUSH_POLL_MS` (15 s locally, 30 s in production; off by default), each IntentDO reads the refs of its forks whose attempt is still `claimed` and treats a moved `live` as a push. It costs one info/refs request per waiting fork per interval, and nothing when idle.
3. **Production events.** `queue()` in `src/index.ts`, with the router in `src/events.ts`, routes and de-duplicates exactly like `/events`.
   - Poison messages are acked and dropped; routing failures are retried with backoff after their dedupe key is released; events from another account or namespace are ignored.
   - `npm run qtest` feeds synthetic `cf.artifacts.repo.pushed` envelopes through a local Queue binding. Routing, the redelivery duplicate, and the ignored events all pass.

**Finding: repo-level push events need one subscription per repo.** The Event Subscriptions API requires `source.namespace` **and** `source.repo_name` for the `artifacts.repo` source. The account-level `artifacts` source only emits `repo.created/deleted/forked/imported`, not `pushed`. wrangler 4.147.0 cannot pass those fields at all ([workers-sdk#16043](https://github.com/cloudflare/workers-sdk/issues/16043)). Attempt forks are created per claim, so push events for them mean one Event Subscriptions API call per claim, made with an API token. That is why receipts plus the poll are the primary signal for forks, and events are an extra for fixed repos such as the trunk. [DEPLOY.md](../DEPLOY.md) has the commands.

Envelope (docs: queues/event-subscriptions/events-schemas):

```
{ type: "cf.artifacts.repo.pushed",
  source: { type: "artifacts.repo", namespace, repoName },
  payload: { ref, before, after, commits[], totalCommitsCount, commitsTruncated },
  metadata: { accountId, eventSubscriptionId, eventSchemaVersion, eventTimestamp } }
```

## Operation budget, hard cap and cleanup

The model is the probe's upper bound: every binding call (`get()` included) and every git HTTP request (`GET info/refs`, `POST git-upload-pack`, `POST git-receive-pack`) counts as one operation. The metrics docs record coarser actions (create, fork, push, pull, delete), so the real bill is probably lower.

It is calibrated on the emulator. In receipts mode, the e2e meters every Worker call (`GET /api/ops`) and counts every request the emulator served, including the agents' git and the audit clones:

| | operations |
|---|---|
| scenario, measured on the emulator (29 claims, B8 and B9 included; final merged tree) | **773** |
| control plane: `get()` 160, `revokeToken()` 95, `createToken()` 65, `fork()` 29, `log()` 29, `create()` 6 | 384 |
| git: `info/refs` 203, `git-upload-pack` 94, `git-receive-pack` 92 | 389 |
| + real forks are asynchronous: about 6 extra `get()` per claim while `FORK_IN_PROGRESS` | 174 |
| + adapter conformance check, first | 38 |
| + cleanup: delete 37 repos, revoke open tokens, 2 listings | 45 |
| + revocation lag: retry the revoked token 1/s until refused (at most 20 s) | 20 |
| + preflight `cf artifacts namespaces list` | 1 |
| + 20% margin for re-races and retries | 211 |
| **estimate** | **about 1,260** (1,262) |
| **hard cap** | **1,800** (the Worker's own cap: 1,767) |

That is about 13% of the 10,000 operations a month that Workers Paid includes. If it were all billed at $0.15 per 1,000, it would cost about $0.19. (Before the scale branch cut round trips, the same scenario measured 926 operations: estimate 1,445, cap 2,000; `MEASURED` in `scripts/lib/budget.mjs`, the fallback used when no receipts report exists, still holds those numbers.) Storage stays far under 1 GB and is deleted at the end. Billing starts on Oct 14, 2026.

- **Cap.** The LedgerDO meters every binding call and git request the Worker makes, and charges 5 operations per claim for the agent's clone and push. Past `MAX_OPS` minus the reserve, it refuses new work: claims get 503, and Artifacts calls throw `OP_BUDGET_EXCEEDED`. The reserve (10% of the Worker's cap, 197 operations by default) is kept for cleanup and revocation, which may use the whole cap. The scripts' own git requests (audit clones and revoked-token pushes, at most about 33) are counted on top. The script prints the count every 30 s and both totals at the end.
- **Names.** Every repo starts with `holdout-run-<yymmddthhmm>-<4 hex>-`. The Worker refuses any other name (`REPO_PREFIX`), so it cannot touch `holdout` or anything else in `default`.
- **Ledger.** `logs/<run>-ledger.json` is written before anything exists. The Worker's own ledger (LedgerDO `repos`, `GET /api/repos`) records each trunk, oracle and fork name before it creates the repo.
- **Cleanup.** `POST /api/cleanup {prefix}` revokes the agent tokens still open and deletes every repo from the ledger plus a listing of the namespace (forks first). It runs at the end, after a failure and on Ctrl-C (press Ctrl-C three times to abandon it). If the Worker is down, the script falls back to `cf artifacts namespaces repos delete`. `--cleanup-stale` covers runs that died completely.

## Credential hygiene

- The script never sees an API token: wrangler uses your cf login directly.
- Repo tokens exist in Worker memory, in each agent's environment (`GIT_CONFIG_COUNT`), and once in each claim response. They never appear in argv, remote URLs, git config files, logs or results.
- The Worker refuses to send a token to any origin other than `https://<account>.artifacts.cloudflare.net`. Agents check the remote's origin (`HOLDOUT_ARTIFACTS_ORIGIN`) before they push.
- Every log line, event and response passes a token redactor.
- At the end, the script scans `results/real/<run>/` and `logs/<run>-*` for token-shaped text, and checks the repo's git config and your global git config for an Authorization header. Your account id is shown as `<account-id>` in everything the script writes.

## What only the real run can confirm

1. **Remote binding.** wrangler's remote binding with `CLOUDFLARE_CF_AUTH=true` and your cf login, coexisting with local Durable Objects and the Worker Loader in one `wrangler dev`. artifacts-worker only proved `cf dev`.
2. **Git from workerd.** Git traffic from workerd on your Mac to `https://<account>.artifacts.cloudflare.net`: TLS, the Bearer header with the full token, the v0 advertisement without `Git-Protocol`, side-band and report-status on push, and the real CAS rejection text.
3. **Forks.** Fork latency, `FORK_IN_PROGRESS` behaviour, whether `log()` is empty while the fork is still settling, and which refs a `defaultBranchOnly` fork copies (SPIKES.md risk 3: notes).
4. **Errors.** Whether errors keep `.code` and `.numericCode` across the remote binding (the adapter copes either way).
5. **Tokens.** `revokeToken(id)` right after minting, revocation lag as an agent sees it (`revoke -> push refused`), and what `revokeToken` returns for an already revoked token.
6. **Delete visibility.** How soon a deleted repo stops being listed.
7. **Cost.** The real operation count against the estimate: compare with the GraphQL dataset `artifactsEventsAdaptiveGroups` after the run.
8. **Timings.** Real timings: fork usable at claim, push to verified receipt, evaluation including fetch, win to live, revoke to clean `verified`.

The summary reports each of these, real next to emulator.

## Emulator results (this sandbox, 2026-10-03, final merged tree unless marked)

| run | result |
|---|---|
| `npm run e2e` (webhook) | 102/102 checks, adversarial act included (its 12 receipts verified, all after the webhook) |
| `npm run e2e -- --events=receipts` | 103/103 checks; 27/27 swarm receipts and 12/12 adversarial receipts verified, 0 event deliveries, the poll found an unreported push 1.4 s after it, a forged receipt was refused |
| `npm run qtest` | pass: queue routed the push in about 1.1 s (local batch timeout 1 s); a redelivery was dropped as a duplicate; 3 irrelevant events were ignored |
| `npm run demo:real -- --emulator --yes` (before the scale branch merged) | conformance 18/18, scenario 83/83, 36 repos deleted plus 2 already gone, credential audit clean, 88 s; the Worker metered 1,017 operations against the estimate of 1,445 (results/real/ngit-run-261003t1405-983c-EMULATOR/; the run before B8 and B9: ngit-run-261003t1311-7b1a-EMULATOR/) |
| `npm run itest` | pass |
| `npm run build:prod` (before the scale branch merged) | bundles offline: Total Upload 972.50 KiB / gzip 242.20 KiB |
| `npm test` / `npm run typecheck` | 55/55 / clean |

The operation baseline (`opsEmulatorLog` in `results/e2e-receipts-report.json`, read by `--plan-only`; `MEASURED` in `scripts/lib/budget.mjs` is the committed fallback) counts the demo acts only: 773 requests on the final tree (926 before the scale branch cut round trips, 738 before B8 and B9 ([review-by-exception.md](review-by-exception.md)) became demo acts). The adversarial act adds 337 and is reported separately.

B8 and B9 run in both event modes and in `demo:real`:
- Their agents send receipts like everyone else's.
- The e2e plays the operator through the localhost-only review API (`GET /reviews`, `POST /reviews/:id/approve|reject`).
- Their provenance checks reuse the audit clone, so they add no clone of their own.

Emulator timings in receipts mode, p50/p95:

| | p50 / p95 |
|---|---|
| fork usable | 41 / 110 ms |
| push to verified receipt | 35 / 123 ms |
| ls-refs check | 28 / 88 ms |
| evaluation including fetch (visible and holdout runs) | 150 / 329 ms |
| win to live | 103 / 265 ms |
| time to live | 1.7 / 4.4 s |
| time to verified | 3.9 / 5.8 s |

## Troubleshooting

| symptom | fix |
|---|---|
| `BLOCKED: ... no workerd for darwin-arm64` | `npm ci` in core/worker, core/git, core/recipes and core/scenario. The node_modules came from Linux. |
| `BLOCKED: port 8788 ... is in use` | stop artifacts-worker's `cf dev` (or whatever else listens there) |
| `wrangler dev did not start` and the log asks for `CLOUDFLARE_API_TOKEN` or a login | `cf auth login --force`; or `npx wrangler login` and re-run with `--auth wrangler` |
| conformance `create` fails with a 502 or "remote" in the error | the remote binding could not connect: Workers Paid, Artifacts access, or the account (`CLOUDFLARE_ACCOUNT_ID`) |
| agents fail with TLS or proxy errors | git honours `HTTPS_PROXY`/`GIT_SSL_CAINFO` (passed through). The Worker's own git runs in workerd, which does not use a proxy. |
| `OP_BUDGET_EXCEEDED` in the summary | the cap stopped the run; cleanup still ran. Re-run with `--max-ops N` after checking why (the summary lists operations by kind). |
| repos left after a crash | `npm run demo:real -- --cleanup-stale`, or `cf artifacts namespaces repos delete <name> --namespace default` (names are in `logs/<run>-ledger.json`) |
