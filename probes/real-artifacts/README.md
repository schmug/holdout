# Real Artifacts probe

Every Holdout spike so far ran against a local emulator (`../../emulator`), because the sandbox that built them cannot reach Cloudflare. This probe measures the real service, so the emulator's guesses (its README, "Known deviations") and the open questions in `../../SPIKES.md` ("Risks and open questions", #2 and #3) get real numbers.

It runs on your Mac in about five minutes, uses about 300 Artifacts operations (hard cap 400), deletes everything it creates, and **deploys nothing**.

## Run it

You need the setup from `~/Projects/artifacts-worker`: Node 22.18 or newer, git 2.31 or newer, `cf auth login` done, and Artifacts enabled on Workers Paid. Port 8789 must be free; artifacts-worker's `cf dev` on 8788 can keep running.

```sh
cd ~/Projects/holdout-spike/probes/real-artifacts   # wherever this folder lives; real mode needs only this folder
./run-probe.sh --plan-only                       # operation budget; touches nothing
./run-probe.sh                                   # shows the plan, asks, then runs (about 5 minutes)
open results/probe-*.md                          # the summary; the .json next to it has every detail
```

If your login sees more than one account, prefix the command with `CLOUDFLARE_ACCOUNT_ID=<id>`. The script reads the account id from `cf auth whoami`; nothing is hard-coded.

`run-probe.sh` does the following:

1. Checks the tools, then installs the pinned dependencies with `npm ci`. It reinstalls if `node_modules` was built on another OS.
2. Checks the `cf` login and picks the account.
3. Prints the plan and asks you to confirm. `--yes` skips the question.
4. Starts `cf dev` for the probe Worker on `127.0.0.1:8789` in its own process group. The Worker's `ARTIFACTS` binding (namespace `default`) is proxied to the real service, as in artifacts-worker.
5. Runs `probe.mjs`, which writes `results/probe-<UTC>.json` and `.md`.
6. Revokes and deletes everything the run created, then stops `cf dev`.
7. Checks `results/`, `logs/` and the work directories for token text.

| Option | Effect |
|---|---|
| `--yes` | Don't ask before starting |
| `--plan-only` | Print the operation budget and exit |
| `--cleanup-stale` | Delete `probe-*` repos left by earlier runs. Asks first, and only matches the probe's own naming pattern |
| `--skip forks,notes,push,tokens,read,control` | Leave out sections, for example to re-run just one |
| `--samples N` (3), `--race-rounds N` (2), `--fork-samples N` (1), `--big-mb N` (8, range 5-20) | Size of the run |
| `--max-ops N` (400) | Hard operation cap |
| `--port N` (8789) | Port for the probe Worker |
| `--emulator` | Offline dry run against `../../emulator`. The numbers mean nothing |

## What it measures

| # | Question | How |
|---|---|---|
| 1 | **Forks** | Latency of `fork()` for a small repo (4 samples) and an 8 MiB repo of random data. The small repo has the default branch, a `side` branch, a lightweight and an annotated tag, `refs/meta/probe` and `refs/notes/evidence`. The probe lists which refs a `defaultBranchOnly: true` fork and a full fork carry. After `fork()` returns it polls `get()` (watching for `FORK_IN_PROGRESS`) and `git ls-remote` until the fork is usable, then clones it and checks HEAD. It also forks one source twice concurrently, the way racing attempts would. |
| 2 | **Git notes** | Pushes `refs/notes/evidence`, fetches it back into a fresh clone with a read token and compares the content. Checks whether the notes survive each kind of fork, and whether the binding can read them (`log` and `readFile` on the notes ref). |
| 3 | **Push semantics** | Two natural races (both clones push from the same base at the same instant), checking that exactly one wins and recording the loser's exact text. A raw `git-receive-pack` request with a stale old-oid shows the server's own rejection text, and a raw atomic request with one stale command shows whether atomicity is enforced. Also: the stale-push texts git prints itself, `--force-with-lease` (stale, correct, and racing), `git push --atomic`, `info/refs` with `Git-Protocol: version=1` and `version=2`, real pushes with `protocol.version=1` and `2`, and branch deletion. |
| 4 | **Tokens** | A read token used for a push (status and message). Requests with no token, an unknown token, and another repo's token. `createToken(ttl=59)`. **Revocation latency:** `revokeToken()`, then `info/refs?service=git-receive-pack` every 200 ms until it is refused (then 1 s and 5 s steps, about 2 minutes at most). `revokeToken(id)` immediately after `createToken`. The `listTokens()` shape and states. **Expiry:** a 60-second token is checked 5 s before it expires, then polled from the nominal expiry until it is refused, with a clock-skew estimate from the `Date` header. |
| 5 | **Read API** | A repo of 200 first-parent commits. `log` (limit 1, limit 200, offset 150), `readFile` (small file, a commit 150 back, 256 KiB), `readCommit`, `readTree`, 3 samples each, every result checked against the local copy. **readTree depth:** it returns immediate children only, so resolving an 8-level path costs one call per level, timed level by level. Edge cases the emulator guessed: `readTree(<commit hash>)`, a missing path, an unknown ref, an unknown commit. Baselines: a bare `get()` and one git `info/refs` round trip. |
| 6 | **Control plane** | 20 sequential creates, then 20 deletes, with per-call latency and calls per second. Afterwards it checks that a deleted repo's token is dead and that `get()` says `NOT_FOUND`. Nowhere near the documented limit of 2,000 requests per 10 s. |
| 7 | **Events** | **Not measured.** Event subscriptions need a consumer. See [Testing events later](#testing-events-later). |
| 8 | **Cleanup** | Every repo is named `probe-<UTC timestamp>-<4 hex>-*` and recorded in a ledger before it is created. All of them are deleted, every token is revoked, and a final listing proves that nothing with the run's prefix is left. |

Latencies are measured from your Mac. Binding times go through `cf dev`'s remote binding, so they include the round trip from your Mac to Cloudflare; the read section's baseline `get()` shows that overhead, and a deployed Worker would be faster. git times are what an agent on your network would see.

## Operations, storage and cost

- **About 300 operations; hard cap 400.** Measuring stops at 360, and 40 operations are kept for cleanup, which always runs. The count is an upper bound: every binding call (including `get()`) and every git HTTP request counts as one. `./run-probe.sh --plan-only` prints the per-section budget. The "max" column there is what the run would cost if every poll ran to its limit; the cap stops that from happening.
- **Storage:** about 18 MB at the peak (the 8 MiB repo plus its fork), held for a few minutes.
- **Billing:** Artifacts billing starts mid-October 2026 (Oct 14 in the docs, Oct 15 in the blog). A month includes 10,000 operations and 1 GB, so one run uses about 3% of the included operations and a negligible amount of storage. A smaller run: `--samples 1 --race-rounds 1 --skip control` (about 200 operations).

## Safety

- **Nothing is deployed.** There is no deploy script. `cf dev` serves the Worker on loopback only (`vite.config.ts`: `127.0.0.1`, no tunnel, no inspector port). The remote binding uses `cf dev`'s short-lived remote-binding session, exactly as artifacts-worker does. Billing settings are never touched.
- **Only probe repos.** The Worker (`src/index.ts`) refuses any repo name that does not start with `probe-`, so it cannot touch `holdout` or anything else. Listings return only `probe-*` names.
- **Credentials.** Tokens live only in `probe.mjs`'s memory:
  - git gets them through `GIT_CONFIG_COUNT` environment entries (`http.https://<account>.artifacts.cloudflare.net/.extraHeader`), never through arguments, URLs, git config files or logs;
  - raw protocol requests send them with redirects disabled;
  - the probe refuses to send a token to any origin other than your account's Artifacts host;
  - token lifetimes are capped at one hour;
  - every captured message is scrubbed, and both scripts audit the files they wrote.
  
  The initial tokens of the 20 throwaway control-plane repos are not revoked one by one; they are removed with their repo, and the probe checks one of them afterwards.
- **Isolated git.** git runs with a temporary `HOME` and `GIT_CONFIG_GLOBAL` (signing off, no credential helper or keychain, no hooks) and with `GIT_CONFIG_NOSYSTEM=1`. Your own git setup is never read or changed. Commits are authored by `holdout probe <probe@example.invalid>`.
- **Failure handling.** On a section failure, an operation-cap hit or Ctrl-C, the probe still cleans up. If `probe.mjs` itself dies, the `EXIT` trap in `run-probe.sh` deletes everything in the ledger (`logs/ledger-<run>.json`, names only) while the Worker is still up. If even that fails, run `./run-probe.sh --cleanup-stale`, or `cf artifacts namespaces repos delete <name> --namespace default`.
- **Processes.** `cf dev` runs in its own process group, and only that group is stopped: no `pkill` and no pattern matching. For the probe's own processes, cf telemetry, Wrangler metrics and Miniflare's `Request.cf` download are switched off (`CF_SEND_TELEMETRY=false`, `WRANGLER_SEND_METRICS=false`, `DO_NOT_TRACK=1`, `CLOUDFLARE_CF_FETCH_ENABLED=false`).

## What each result means for Holdout

The `.md` report ends with a "What this means for Holdout" list generated from the numbers. The rules behind it:

| Result | If | Then |
|---|---|---|
| 1a/1b fork latency | above about 1.5 s | Claim latency is dominated by `fork()`. Keep a small pool of pre-forked attempt repos per trunk, or start the agent on a trunk read token while its fork is created. |
| | well below | Fork at claim time, as `core/DESIGN.md` assumes. |
| 1c `defaultBranchOnly` | other branches copied | Attempt forks expose `verified` and every other trunk branch to agents; never keep anything secret in trunk refs. |
| | honoured | Forks see only `live` (plus whatever tags and notes the report lists). |
| 1d/2b notes in forks | carried | SPIKES.md risk 3 is real: keep hidden-test counts out of `refs/notes/evidence` (reference the oracle by hash) or strip notes from forks. |
| | not carried | Evidence notes stay on the trunk. |
| 1e usability | `FORK_IN_PROGRESS` or `ls-remote` lag | `IntentDO.claim` must poll `get()` and the data plane before handing the remote to an agent. |
| 1f concurrent forks | one fails | Serialize forks per trunk (a queue in `TrunkDO`) or use the pool. |
| 2a/2c notes | push and fetch work | Provenance notes work as designed. |
| | binding reads the notes ref | The Worker can read evidence with `readFile(refs/notes/evidence, <oid>)`, no git needed. |
| 3a/3b CAS | exactly one winner, raw stale push gets `ng` | The integrator's compare-and-swap loop is sound. Treat any `!` porcelain line as "lost the race, re-derive", and update the emulator's rejection texts to the real ones. |
| 3c force pushes | accepted | Evicting a commit from `live` works with `--force-with-lease`. It also means any write token can rewrite history, so agents must hold write tokens only for their own fork. |
| 3d atomic | enforced | Land the `live` update and its evidence note in one `git push --atomic`. |
| | not enforced | Push the branch, then the note, and repair a missing note on retry. |
| 3e protocol v2 push | works (git falls back to v0) | Agents need no special git config. |
| 4a read-token push | status and message | The error mapping for agent feedback (403 vs 401). |
| 4b revocation latency | refused N ms after `revokeToken()` | The "CRL for code" demo can claim "push refused within N ms of revoke". If revocation never takes effect inside the window, revoke must also delete the attempt fork. |
| 4c expiry | refused at or after expiry | Token TTL semantics, and how early `TokenCache` must refresh. |
| 4e revoke right after mint | first try returns false | Revoke by plaintext, or retry until it returns true (`TokenCache.drop` revokes by id today). |
| 5a/5b read API | per-call latency, one `readTree` per level | Read single files with `readFile` and whole trees with git fetch (GitEngine); never walk deep trees call by call on a hot path. |
| 5c edge cases | null vs throw, commit hash accepted or not | Fix the emulator's guesses (README deviation 16) to match. |
| 6 control plane | creates per second | How fast attempts can be spun up from one client, and when to shard across namespaces. |

## Testing events later

Artifacts events (`cf.artifacts.repo.pushed`, `...created`, `...forked`, `...deleted`, and the token events) reach you through a **Queues event subscription**. Nothing in this probe subscribes to them, because a subscription needs a consumer and you asked not to deploy. Two ways to measure them later:

**A. Without deploying code: a queue with an HTTP pull consumer, read from your Mac.** This creates account resources (a queue, a consumer and a subscription) but no Worker. Queues usage is billed separately and would be tiny. The commands exist in cf 1.0.0-beta.10, but **check the flags with `--help` and the event-subscriptions docs first**: the Artifacts `--source-type` value and the destination type could not be verified offline.

```sh
cf queues create --queue-name holdout-probe-events                  # note the queue id
cf queues consumers create <queue-id> --type http_pull
cf queues subscriptions create --name holdout-probe --enabled true \
  --source-type artifacts --events cf.artifacts.repo.pushed,cf.artifacts.repo.forked,cf.artifacts.repo.deleted \
  --destination-type queues.queue --destination-queue-id <queue-id>
# push to a probe repo (for example ./run-probe.sh --skip tokens,read,control), then pull:
cf queues messages pull <queue-id> --batch-size 50 --visibility-timeout-ms 30000
cf queues messages ack <queue-id> --acks '[{"lease_id":"<lease id from the pull>"}]'
# afterwards
cf queues subscriptions delete <subscription-id>
cf queues consumers delete <consumer-id> --queue-id <queue-id>
cf queues delete <queue-id>
```

**B. When deploying is fine:** a minimal Worker with a queue consumer (or a Workflow trigger) that records each event's arrival time and payload in D1.

What to measure either way:

- push-to-event latency (p50/p95);
- duplicates, since delivery is at least once;
- ordering across rapid pushes to one repo;
- the payload against the emulator's guesses: `before`/`after`, the `commits[]` cap and truncation;
- whether forks, deletes and token create/revoke emit events;
- whether a rejected push emits anything.

`core/DESIGN.md` already assumes deliveries are hints that must be deduplicated on `(namespace, repo, ref, before, after)`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `BLOCKED: ... could not set up its repos` | Nothing was measured, and cleanup still ran. A `502` / "Artifacts call failed" means the remote binding could not connect: run `cf auth login --force` and check Workers Paid and the account. |
| `cf dev` asks for `CLOUDFLARE_API_TOKEN` | Run `cf auth login --force`. |
| `remote ... is not the expected Artifacts origin` | The service returned a remote outside `https://<account>.artifacts.cloudflare.net`. The probe stopped before sending any token there. Look at `remoteExample` in the JSON. |
| Raw-protocol results show `error` | Those requests use Node's `fetch`, which ignores `HTTPS_PROXY`. On a network that needs a proxy they fail, but git-based results are still valid. If the server answers the raw `receive-pack` with an HTTP error (for example, it requires side-band), the race results still answer the CAS question. |
| A section says `truncated (operation cap)` | Polling ran long. The JSON shows the polls. Re-run that section alone with `--skip`. |
| Port 8789 in use | `--port 8790` |
| Leftover `probe-*` repos | `./run-probe.sh --cleanup-stale` |

## Emulator dry run (results/ in this folder)

`results/probe-*-EMULATOR.{json,md}` come from `./run-probe.sh --emulator --yes` in the offline sandbox on 2026-10-03. They are labelled **EMULATOR — NOT REAL**: they prove the scripts work end to end (Worker under `cf dev`, git, raw protocol, cleanup and audit), not how Artifacts behaves. In that mode:

- the Worker uses `src/emulator.ts`, which calls the emulator's REST API and returns the real binding's documented shapes;
- remote bindings are switched off, and nothing contacts Cloudflare.

The paths the emulator cannot produce were also exercised in the sandbox with a throwaway fault-injection proxy (not shipped): `FORK_IN_PROGRESS`, a fork whose git side lags, `revokeToken(id)` misses, delayed revocation, and expiry grace. Also tested: hitting the operation cap, Ctrl-C, `kill -9` of `probe.mjs` (the trap cleaned up from the ledger), and `--cleanup-stale`.

## Files

| File | What |
|---|---|
| `run-probe.sh` | Entry point (bash 3.2, shellcheck clean) |
| `probe.mjs` | The measurements (Node built-ins only) |
| `src/index.ts` | The probe Worker: localhost only, `probe-*` repos only, nothing logged |
| `src/emulator.ts` | Emulator adapter for `--emulator` only |
| `cloudflare.config.ts`, `vite.config.ts`, `tsconfig.json` | Same pattern as artifacts-worker |
| `package.json`, `package-lock.json` | Same pinned versions as artifacts-worker: cf 1.0.0-beta.10, vite 8.3.2, @cloudflare/vite-plugin 2.0.0-beta.sha-52b0dc0e9, typescript 7.0.2 |
| `results/` | Reports (the emulator dry run for now) |
| `logs/` | `cf dev` output and run ledgers (gitignored, no secrets) |
