# Deploying Holdout (later): the exact steps

This is documentation only. Nothing in this repo deploys anything: there is no deploy script, and `npm run build:prod` stops at `wrangler deploy --dry-run`. Run these steps when you decide to go live. Read [docs/real-artifacts.md](docs/real-artifacts.md) first, and do one `npm run demo:real` against real Artifacts before deploying.

## 0. Before you deploy: the code is not ready to face the internet yet

The spike answers only requests addressed to localhost (`LOCAL_HOSTS` in `src/index.ts`), and agents declare their own identity. Deployed as is, every HTTP request gets 403. That is safe, but useless: the Queue consumer still runs, but nothing can call the API. Three changes are needed first:

1. **Replace the localhost guard with Cloudflare Access.**
   - Require a valid `Cf-Access-Jwt-Assertion` on every route: RS256 against the team's JWKS at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, `aud` equal to the application's AUD tag, `iss` equal to the team domain, `exp` in the future.
   - Add two vars to `wrangler.production.jsonc`: `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`.
   - This is about 80 lines with WebCrypto and a JWKS cache.
2. **Bind agent identity to Access service tokens.** Each agent gets a service token. Map its client id (`common_name` in the JWT) to the `agentId` it may claim as, and reject self-declared ids. Revoking an agent then also disables its Access service token, which is the "CRL for code going forward" point from SPIKES.md.
3. **Split operator and agent routes.**
   - Operator routes (`/`, `/api/*`, `/stream`, `/revoke`, `/revocations`, `POST /projects`, `POST /intents`, `/trunk/*/config`, and the review queue `GET /reviews`, `POST /reviews/:id/approve` and `POST /reviews/:id/reject`) accept human identities from your operator group only.
   - The review routes take the reviewer's name from the request body today. Take it from the Access identity instead (the JWT's `email`), so a `Reviewed-By:` trailer names a real person.
   - Agent routes (`GET /intents`, `POST /intents/:id/claim`, `/attempts/*`, `/mcp`) accept agent service tokens only.
   - `/api/audit-token` stays disabled (`AUDIT_TOKENS` is unset in production).

The other blockers are in SPIKES.md, "Risks and open questions" (the real-Artifacts run first), and in REVIEW.md's open findings (#16 is this section; #20 and #21 also matter in production). The holdout isolate and test weakening were fixed in feat/h1 (docs/hardening.md).

## 1. Configure

`wrangler.production.jsonc` is the deploy shape:
- the real `ARTIFACTS` binding (namespace `holdout`, created on first use),
- the Queue consumer `holdout-artifacts-events` with a dead-letter queue,
- the four Durable Objects with their migration,
- `worker_loaders`,
- the `AI` binding placeholder for the decision model,
- `observability`,
- `workers_dev: false`.

Set these before deploying:

```jsonc
"vars": {
  "NAMESPACE": "holdout",
  "ACCOUNT_ID": "<your 32-hex account id>",   // not a secret; the git origin is https://<ACCOUNT_ID>.artifacts.cloudflare.net
  "REPO_PREFIX": "*",                           // a dedicated namespace: the Worker may use every repo in it
  "PUSH_POLL_MS": "30000",                      // fallback poll for unreported pushes
  "MAX_OPS": "0"                                // no hard cap in production (set one for a capped demo week)
},
"routes": [{ "pattern": "holdout.<your-domain>", "custom_domain": true }]   // add: the Access-protected hostname
```

Build check:

```sh
cd core/worker && npm ci && npm run build:prod
# before the scale branch merged: Total Upload 972.50 KiB / gzip 242.20 KiB (index.js 921.3 KiB + dashboard 51.2 KiB); fits the 3 MiB / 10 MiB limits
```

## 2. Queues

```sh
cd core/worker
npx wrangler login                                  # or: export CLOUDFLARE_API_TOKEN=... (Workers Scripts, Queues, Artifacts edit)
npx wrangler queues create holdout-artifacts-events
npx wrangler queues create holdout-artifacts-events-dlq
npx wrangler queues info holdout-artifacts-events      # note "Queue ID: <id>" for step 4
```

## 3. Deploy

```sh
npx wrangler deploy -c wrangler.production.jsonc
```

This uploads the Worker, applies the Durable Object migration `v1`, and attaches the queue consumer from the config (`max_batch_size` 10, `max_batch_timeout` 2 s, `max_retries` 5, DLQ). No secrets are required today: the Artifacts binding needs no token, and the Worker mints repo tokens itself. The review gate's default judge (`auto`) uses Clef through the `AI` binding, which is already in the config.
- To use TypeSafe Jev as the judge or as a second juror ([docs/review-by-exception.md](docs/review-by-exception.md)), add `npx wrangler secret put TYPESAFE_API_KEY`.
- If you later add per-fork event subscriptions (step 4b), add `npx wrangler secret put EVENTS_API_TOKEN`.

## 4. Artifacts event subscriptions

What the docs and the API say:
- Repo-level `pushed` events come from the source type `artifacts.repo`, and the Event Subscriptions API **requires** `source.namespace` and `source.repo_name`. That means one subscription per repo.
- The account-level source `artifacts` emits only `repo.created`, `repo.deleted`, `repo.forked` and `repo.imported`.
- wrangler 4.147.0 cannot pass `namespace`/`repo_name` (`wrangler queues subscription create --source artifacts.repo` fails validation; [workers-sdk#16043](https://github.com/cloudflare/workers-sdk/issues/16043)).
- The cf CLI's `--source-type` list has no Artifacts entry either, but `--body` passes the raw API request.
- Event names in the request are the short forms (`pushed`, `token.created`). Delivered messages carry the full type `cf.artifacts.repo.pushed`, which `src/events.ts` expects.

### 4a. Subscriptions for fixed repos (trunks): recommended

Run this for each project trunk after it exists (`POST /projects` creates `<project>` and `<project>--oracle`):

```sh
QUEUE_ID=<id from step 2>
cf queues subscriptions create --body '{
  "name": "holdout-shop-pushed",
  "enabled": true,
  "source": { "type": "artifacts.repo", "namespace": "holdout", "repo_name": "shop" },
  "destination": { "type": "queues.queue", "queue_id": "'"$QUEUE_ID"'" },
  "events": ["pushed"]
}'
cf queues subscriptions list                      # check it; delete with: cf queues subscriptions delete <id>
```

The same request without the cf CLI:

```sh
curl -sS -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/event_subscriptions/subscriptions" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" \
  --data '{"name":"holdout-shop-pushed","enabled":true,"source":{"type":"artifacts.repo","namespace":"holdout","repo_name":"shop"},"destination":{"type":"queues.queue","queue_id":"'"$QUEUE_ID"'"},"events":["pushed"]}'
```

A trunk push becomes a `trunk.pushed` event on the dashboard: an out-of-band write to the trunk, which only the integrator should make.

### 4b. Attempt forks

You don't need subscriptions for forks. Forks are created per claim. Their pushes reach the Worker as agent receipts (`POST /attempts/:id/pushed`, verified with ls-refs) and through the fallback poll (`PUSH_POLL_MS`). If you want push events for forks anyway, the Worker would have to create a subscription in `IntentDO.claim` and delete it when the attempt resolves. That is two Event Subscriptions API calls per attempt, made with `EVENTS_API_TOKEN`, and it is not implemented.

If the subscription source ever accepts a namespace-wide filter, one subscription covers everything and the consumer is already in place.

## 5. Cloudflare Access in front of the routes

These are dashboard steps (Zero Trust > Access > Applications). The cf CLI has `cf zero-trust access applications create --body ...` and `cf zero-trust access service-tokens create --name ...` for the same.

1. Add a **self-hosted application** for `holdout.<your-domain>`, with session duration 24 h. Copy its **AUD tag** into `ACCESS_AUD` and the team domain into `ACCESS_TEAM_DOMAIN` (step 0).
2. Add a policy **Operators**: Allow, include emails in your operator group (or an IdP group).
3. Create one **service token** per agent, for example `cf zero-trust access service-tokens create --name agent-alice`. Store the client id and secret with the agent; they never go into the repo. Add a policy **Agents**: Service Auth, include those service tokens. Agents send `CF-Access-Client-Id` and `CF-Access-Client-Secret` on every request.
4. Map service token client ids to agent ids in the Worker's config (step 0.2).
5. Leave `/mcp` behind the same application. MCP clients authenticate with the agent's service token headers.

The Queue consumer is not an HTTP route, so Access does not apply to it.

## 6. Smoke test after deploying

```sh
curl -sS https://holdout.<your-domain>/health -H "CF-Access-Client-Id: $ID" -H "CF-Access-Client-Secret: $SECRET"
# create a project and an intent as an operator, claim as an agent, push, POST /attempts/<id>/pushed, watch /stream
npx wrangler tail holdout-worker                       # logs: no token values are ever logged
```

## 7. Cost estimate for a judging week

Artifacts on Workers Paid includes 10,000 operations and 1 GB per month. Beyond that, operations cost $0.15 per 1,000 and storage $0.50 per GB-month. Billing starts on Oct 14, 2026. The model is the upper bound from docs/real-artifacts.md: one full scenario run, including the review-by-exception and contract acts (B8, B9), is about 1,050 to 1,260 operations (before and after the 20% margin; final receipts-mode measurement). Each attempt costs about 25 (fork, tokens, clone, push, receipt check, evaluation fetch, revocations).

| week | runs | Artifacts operations | Artifacts cost |
|---|---|---|---|
| light: a few judges replaying the demo | 5/day = 35 | ~44,000 | ~$5.10 (34,000 beyond the free 10,000) |
| busy: a looping demo screen plus judges | 50/day = 350 | ~440,000 | ~$65 |
| stress: 100 agents claiming once a minute, all week | ~1M attempts | ~25M | ~$3,750: don't do this without a fork pool and MAX_OPS |

Everything else stays small at demo volume:

| product | at demo volume |
|---|---|
| Artifacts storage | trunks are well under 1 MB each. Forks are not deleted when an attempt resolves (REVIEW #21), so until that is fixed storage grows with every attempt (a fork may be billed at about its parent's size, unverified). `POST /api/cleanup {"prefix": "<project>--att_"}` deletes a project's forks, not its trunk or oracle |
| Workers | the $5/month Paid plan you already have covers the requests and CPU |
| Durable Objects (SQLite) | requests and storage stay inside the included amounts |
| Queues | 1M operations a month included; trunk events are a few per landing |
| Workers AI (Clef, the review gate's judge) | one call per winner that reaches the gate (two with a Clef jury): 23 per scenario run, not one per evaluated attempt. 10,000 neurons a day are free, then $0.011 per 1,000 neurons. Clef's neurons per call were not measured here (no real call was made). |
| Dynamic Workers (Worker Loader) | billed as Workers usage; check the current pricing page before a busy week |
| Access | free for up to 50 users on the Zero Trust free plan |

For a capped demo week, set `MAX_OPS` (for example 50,000) in `wrangler.production.jsonc`. The Worker then refuses new claims past the cap minus a cleanup reserve, and revocations still work.

## 8. Teardown

```sh
cf queues subscriptions list                                   # delete each holdout-* subscription:
cf queues subscriptions delete <subscription-id>
npx wrangler delete holdout-worker                                # removes the Worker and its Durable Object data
npx wrangler queues delete holdout-artifacts-events && npx wrangler queues delete holdout-artifacts-events-dlq
cf artifacts namespaces repos list --namespace holdout            # then delete each repo:
cf artifacts namespaces repos delete <name> --namespace holdout
```

Repo storage is billed until the repos are deleted.
