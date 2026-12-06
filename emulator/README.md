# Artifacts emulator

A local, offline stand-in for **Cloudflare Artifacts**, so Holdout can be developed and tested
without reaching Cloudflare. One Node process, zero npm dependencies, real git on disk.

* **Git smart HTTP** at `http://127.0.0.1:<port>/git/<namespace>/<repo>.git`, served by
  `git http-backend`. Repo-token auth and scopes are enforced before git runs.
* **Control-plane REST** at `/client/v4/accounts/:acct/artifacts/namespaces/:ns/...`, in the
  Cloudflare v4 envelope (`{result, success, errors, messages}`).
* **Events** (`cf.artifacts.repo.pushed|created|forked|deleted|imported`) are POSTed as JSON
  to every `--webhook` URL: asynchronously, at-least-once, with 3 retries and backoff.
* **`client.mjs`** has the same shape as the Workers binding (`create/get/import/list/delete`,
  `repo.createToken/fork/log/readFile/...`) and calls the REST API using only `fetch`. It is
  tested under Node and inside workerd.

Requirements: Node >= 22, and git with `git-http-backend` (tested with git 2.43).

## Run it

```sh
node server.mjs --port 8790 --data ./.data \
  --account 0123456789abcdef0123456789abcdef \
  --api-token local-dev-token \
  --webhook http://127.0.0.1:8788/events
```

| Option | Default | Notes |
| --- | --- | --- |
| `--port` | 8790 | |
| `--host` | 127.0.0.1 | The `/__emulator/*` hooks have no auth. Keep the bind on loopback. |
| `--data` | ./.data | Bare repos at `<data>/<ns>/<repo>.git`; metadata and tokens in `<data>/.emulator/state.json` (tokens are stored only as SHA-256 hashes) |
| `--account` | 0123456789abcdef0123456789abcdef | The only account id accepted in REST paths |
| `--api-token` | local-dev-token | Static stand-in for a Cloudflare API token (REST only) |
| `--webhook <url>` | none | Repeatable. Can also be changed at runtime with `PUT /__emulator/webhooks` |
| `--public-url` | `http://<host>:<port>` | Base URL used in `remote` fields (for example when agents run in containers) |
| `--webhook-retries` | 3 | Retries after the first failed attempt |
| `--webhook-backoff-ms` | 500 | Doubles each retry: 500, 1000, 2000 ms |
| `--webhook-timeout-ms` | 5000 | Per attempt |
| `--no-fsck` | off | By default pushed objects are fsck'd (`receive.fsckObjects=true`) |
| `--quiet` | off | Turns off request logging (the startup banner still prints) |

Every request is logged as one line: method, path, status, duration, **token id** (never the
token value), scope, and for pushes the updated refs, e.g.
`POST /git/holdout/app.git/git-receive-pack 200 31ms token=9vktjrsjmds5o812 scope=write svc=receive-pack body=chunked refs/heads/main:44fcd4c..a006625`.
SIGINT/SIGTERM shut down cleanly: in-flight requests get 2 s to finish, git children are
killed, and the port is released.

### Use it from git

```sh
# token from the create/fork/import response or POST .../tokens
git -c http.extraHeader="Authorization: Bearer $TOKEN" clone "$REMOTE"

# or with no command-line config (what the tests do):
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.extraHeader \
GIT_CONFIG_VALUE_0="Authorization: Bearer $TOKEN" git push "$REMOTE" main

# or HTTP Basic: any username, password = token without its ?expires= suffix
git push "http://agent:${TOKEN%%\?*}@127.0.0.1:8790/git/holdout/app.git" main
```

### Use it from a Worker or Node (`client.mjs`)

```js
import { EmulatorArtifacts, ArtifactsError } from './client.mjs';

const artifacts = env.ARTIFACTS ?? new EmulatorArtifacts({
  baseUrl: 'http://127.0.0.1:8790',
  accountId: '0123456789abcdef0123456789abcdef',
  namespace: 'holdout',
  apiToken: 'local-dev-token',
  // fetch: env.EMULATOR.fetch.bind(env.EMULATOR),   // optional: route via a service binding
});

const { remote, token } = await artifacts.create('app', { description: 'demo' });
const repo = await artifacts.get('app');                     // EmulatorRepo (throws NOT_FOUND)
const attempt = await repo.fork('app-attempt-1');           // {id, name, remote, token, objects, ...}
const read = await repo.createToken('read', 3600);          // {id, plaintext, scope, expiresAt}
const log = await repo.log({ ref: 'main', limit: 10 });     // first-parent, newest first
const blob = await repo.readFile({ ref: 'main', path: 'README.md' }); // Blob | null
await repo.revokeToken(read.plaintext);                     // or the token id
try { await artifacts.create('app'); } catch (e) { if (e instanceof ArtifactsError) console.log(e.code); } // ALREADY_EXISTS
```

Raw `workerd` configs must allow outbound connections to loopback:
`(name = "internet", network = (allow = ["public", "private", "local"]))`. See
`test/workerd.test.mjs`.

## Tests

```sh
npm test                    # node --test "test/*.test.mjs"; plain `node --test` also works
WORKERD_BIN=/path/to/workerd npm test   # also runs client.mjs inside workerd
EMULATOR_LOG_DIR=/tmp/emu-logs npm test # keep each emulator's request log
```

Each test file starts its own emulator and dummy webhook receiver on free ports in
8790-8799, with a temporary data directory (helpers in `harness.mjs`, reusable by Holdout).

| File | Covers |
| --- | --- |
| `test/emulator.test.mjs` | REST auth; create plus validation; push with Bearer (GIT_CONFIG_COUNT), Basic in the URL, a credential helper, and protocol v1; 401 + `WWW-Authenticate`; clone with a read token (protocol v2, v1, v0, shallow); read-token push is 403; gzip request bodies; TTL bounds and expiry (clock hook); fork (default-branch-only and full); revoke makes git fail; log/file/commit/tree/blob, including exec/symlink/gitlink entries and merges; event commit caps, deletions and tags; webhook retries and the dead-letter path; chunked 3 MB push; read-only repos; pagination; delete; no token values in logs or state; clean shutdown (exit 0, port freed, no orphan git processes) |
| `test/cas.test.mjs` | 10 rounds of natural push races, each with exactly one winner; forced overlap shows the server, not the client, rejects the stale push; `--force-with-lease` races; raw receive-pack with a stale old-oid gets `ng`; an atomic multi-ref push fails as a whole; pushes to different repos run in parallel |
| `test/client.test.mjs` | Every `EmulatorArtifacts`/`EmulatorRepo` method, error-code mapping, import (file:// and http:// from the emulator itself, with branch and depth), MIME types, fetch-only source |
| `test/workerd.test.mjs` | Same binding surface run inside workerd (skipped if no binary) |

## API coverage

| Surface | Real Artifacts | Emulator |
| --- | --- | --- |
| Clone/fetch (git-upload-pack) | protocol v1/v2 | v0/v1/v2, shallow, partial clone (`uploadpack.allowFilter`) |
| Push (git-receive-pack) | protocol v1 | v0/v1 (whatever the client sends); `atomic` supported |
| `Authorization: Bearer <token>` | yes | yes: the full token or the bare secret |
| HTTP Basic, password = secret | yes | yes; the full token with `?expires=` is also accepted |
| 401 + `WWW-Authenticate: Basic realm="artifacts"` | yes | yes (no credentials, unknown, expired or revoked token, or a token for another repo) |
| Read token pushing → 403 | yes | yes, on both `info/refs?service=git-receive-pack` and the POST |
| `POST .../repos` | yes | yes |
| `GET .../repos?limit&cursor` | yes | yes (`result_info.cursor` / `total_count`) |
| `GET/DELETE .../repos/:name` | yes | yes |
| `POST .../repos/:name/fork` | yes | yes (`objects` = reachable objects copied) |
| `POST .../repos/:name/import` | yes | yes: file://, http://, https://, synchronous |
| `POST .../tokens`, `DELETE .../tokens/:id` | yes | yes |
| `GET .../repos/:name/tokens?state=` | yes | yes (default `active`) |
| `GET .../repos/:name/log?ref&limit&offset` | yes | yes |
| `GET .../repos/:name/file?ref&path` | yes | yes (raw bytes, `application/octet-stream`, `ETag` = blob id) |
| `GET .../repos/:name/commit/:hash`, `/tree/:hash`, `/blob/:hash` | yes | yes |
| `cf.artifacts.repo.*` events | Queues / Workflow triggers | HTTP POST to `--webhook` URLs |
| Workers binding | `env.<BINDING>` (RPC) | `client.mjs` over REST |
| Namespace list/delete, repo update, quotas, rate limits, LFS | unknown or n/a | **not implemented** |

### Emulator-only hooks (no auth, for tests and dev)

| Endpoint | Purpose |
| --- | --- |
| `GET /__emulator/health` | Version, account, webhooks, repo count, pending deliveries |
| `GET /__emulator/events?since=&type=&namespace=&repo=&limit=` | Recent events plus per-URL delivery status (`pending/delivered/failed/dropped`, attempts, last error). Also in `<data>/.emulator/deliveries.jsonl` |
| `DELETE /__emulator/events`, `POST /__emulator/events/:seq/redeliver` | Clear the log, or resend one event |
| `GET/POST /__emulator/clock` `{offsetSeconds}` or `{advanceSeconds}` | Shift emulator time to test token expiry |
| `GET/PUT /__emulator/webhooks` `{urls: [...]}` | Change receivers at runtime |
| `GET/PUT /__emulator/faults` `{receivePackDelayMs}` | Hold the repo lock before each push, to force CAS conflicts deterministically |

## Known deviations from real Artifacts

Anything the spec did not pin down is a guess here. Do not let Holdout depend on these details.

**Transport and auth**
1. The git URL is plain HTTP on loopback, without the account id in the hostname
   (real: `https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<ns>/<repo>.git`). The `.git`
   suffix is optional.
2. The REST API accepts one static API token and one account id. Any other token is 401
   (code 10000); any other account is 403 (code 9109). No API-token scopes or permissions.
3. Repo tokens belong to one repo. A token for repo A used on repo B is 401, not 403.
   Without credentials the answer is always 401. With credentials, a missing repo is 404.
   The dumb HTTP transport is refused (403).
4. Token ids are **derived from the secret** (sha256 → 16 chars of base36), so
   `revokeToken(plaintext)` works client-side. Real ids are opaque; never derive them. The
   `?expires=` suffix is informational; the server's stored expiry is what counts.

**REST shapes (guessed where the spec was silent)**
5. Error `code`s are emulator-defined numbers: 10000 auth, 9109 account, 10001
   INVALID_INPUT, 10002 INVALID_REPO_NAME, 10003 INVALID_TTL, 10004 NOT_FOUND, 10005
   ALREADY_EXISTS, 10006 FORBIDDEN, 10007 IMPORT_FAILED, 10405 method, 10500 internal, 7000
   no route. HTTP statuses: 400/401/403/404/409/500.
6. All successes return HTTP 200. Lists put pagination in `result_info`
   (`count, per_page, total_count, cursor`; the cursor is `null` on the last page).
   `DELETE /repos/:name` returns `{id}`. Revoke returns `{id, revoked, revoked_at}` and is
   idempotent. Timestamps are ISO-8601 UTC strings; repo ids are 32 hex characters;
   `description` defaults to `""`.
7. `source` is `null` for created repos, `artifacts:<ns>/<repo>` for forks, and the import
   URL (credentials stripped) for imports.
8. Repo and namespace names: `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$` (the 100-character cap is
   a guess). Descriptions are capped at 1000 characters. `limit` maxima are 1000. There are
   no quotas or size limits at all.

**Repo operations**
9. Import is **synchronous**: the response arrives after the clone finishes. It creates the
   target repo (409 if it exists). Without `branch` it copies all branches and tags and uses
   the source's HEAD as the default branch. With `branch` it copies that branch only.
   `depth` makes a shallow repo.
10. Fork stays within the namespace. `default_branch_only` defaults to true; forking an empty
    repo, or one without its default branch, gives an empty repo.
11. The git server behaves like stock git 2.43: force pushes and branch or tag deletion are
    allowed, push options are not advertised, and pushed objects are fsck'd.

**Events**
12. Events are delivered by HTTP POST instead of Queues/Workflows. Delivery is per-URL FIFO
    and sequential: 1 attempt + 3 retries, exponential backoff, 5 s timeout. After that the
    event is marked `failed`; there is no batching and no ack API. `X-Emulator-Event-Id`,
    `-Seq`, `-Type` and `-Delivery-Attempt` headers are emulator-only. **The envelope itself
    has no event id.**
13. A push event is recorded before the push's HTTP response finishes, and delivery starts
    right after it. Latency is a few milliseconds and pushes to one repo arrive in order.
    Real Queues are presumably slower, batched, and not ordered.
14. `commits` run oldest → newest and keep the **newest 20** (the head commit is last).
    `totalCommitsCount` counts all new commits. A new ref only counts commits not reachable
    from refs that existed before the push. Messages are cut at 4 KiB
    (`messageTruncated: true`). `timestamp` is the author date in UTC.
15. A ref deletion emits `pushed` with `after` = 40 zeros. Tags emit `pushed` like branches.
    Fork and import emit only `forked`/`imported`, not `created`.

**`client.mjs` vs the real binding**
16. Methods return plain JSON-ish objects, not RPC stubs. `[Symbol.dispose]()` does nothing.
    `get()` makes a request and throws `NOT_FOUND` immediately. `readFile` returns `null`
    when the file is missing. `readCommit`, `readTree` and `readBlob` throw `NOT_FOUND`.
    `readTree` returns `{hash, entries}` and also accepts a commit hash. `readBlob` returns
    a `Blob`. `expiresAt` and the other timestamps are ISO strings. `listTokens(state?)`
    defaults to `active`. `UNAUTHORIZED`, `FORBIDDEN` and `IMPORT_FAILED` are extra error
    codes. Blob MIME types are guessed from the path.

## Notes for Holdout's core

* **CAS:** pushes to one repo are serialized (like a per-repo Durable Object), and git's ref
  transaction checks each command's old-oid. When two pushes race from the same base,
  exactly one wins. The loser sees `! [remote rejected] main -> main (failed to update ref)`
  with `remote: error: cannot lock ref 'refs/heads/main': is at <new> but expected <old>`.
  If its ref advertisement was already fresh, the client rejects locally instead
  (`[rejected] (fetch first)`). Treat any non-zero `git push --porcelain` with a `!` line as
  "lost the race, re-derive". `--force-with-lease=<ref>:<expected>` and `--atomic` both get
  server-side CAS. The exact wording in real Artifacts is unknown.
* **Events are hints, not a log:** consumers must be idempotent and tolerate duplicates,
  delays and reordering. Dedupe on `(namespace, repoName, ref, before, after)` and re-read
  refs over git or REST when the order matters.
* **Tokens:** use short-TTL read tokens for agents, and write tokens only for the
  integrator. Use `POST /__emulator/clock` to exercise refresh paths without waiting.
* **Scale:** this is a dev tool. Forks are real `git clone --bare --no-local` copies, so
  their cost grows with repo size (about 50 ms for a small repo). The state file is
  rewritten on every mutation. Thousands of repos and tokens are fine; 100k-agent load
  tests are not. Use `sim/` for those.
