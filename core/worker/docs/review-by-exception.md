# Review by exception: confidence-gated review and intent contracts

Date: 2026-10-03. Status: offline spike (branch `feat/h2`). Everything here runs against the local
Artifacts emulator and `wrangler dev --local`. The sandbox cannot reach Workers AI or TypeSafe, so
the end-to-end test uses the **offline mock judge, which is not a model**. No number below comes
from Clef or Jev.

## What it is

Holdout already judges every attempt against visible tests, postconditions and hidden holdouts. This
work adds the last decision a human used to make: **may this change land without anyone reading the
diff?** A calibrated decision model answers that question with a probability, and the project sets
the threshold:

- `p(land without review) >= threshold`: the change lands automatically (most changes).
- otherwise: it waits in the **review queue** for a human. The human approves (it goes back through
  the normal landing pipeline) or rejects (the intent re-opens to agents with the feedback).

The threshold tunes itself from outcomes: an auto-landed change that the full checks later evict,
that breaks another intent's contract, or that gets revoked makes the gate stricter.

The second part makes **intents contracts**. Stage 2 (`verified`) runs the visible and hidden tests
of every landed intent that is still on the trunk, not only the batch's. A change that breaks an
earlier intent's tests is evicted like any stage-2 culprit, and its intent goes to `needs-replan`
with `breaks contract of <intent>`, unless it declared `supersedes: [<intent>]`. An operator can
approve the supersession from the review queue.

Headline for the demo: the header counter **"diffs read by humans"** is now real. In the e2e run,
23 changes were judged, 21 landed with no human, and humans read 2 diffs.

## Where the gate sits

```
winner chosen (IntentDO)
  -> TrunkDO stage 1: 3-way merge onto live (or re-derive the recipe)
  -> fast checks (feat/h1's split suite): scoped repo tests + the intent's visible tests and
     postconditions in the visible isolate, its hidden tests in the sealed holdout isolate
     (counts only), the test-integrity policy
  -> REVIEW GATE: build the gate state, ask the judge(s), decide
       auto   -> CAS push to live, evidence note (with the judgement), ledger row
       review -> review card (own storage key), intent -> awaiting-review, admission slot released
  -> stage 2 (batched): every repo test + the CONTRACTS of every landed, non-superseded intent
       pass -> fast-forward verified (auto-landed commits count as clean outcomes)
       fail -> parallel bisection with per-prefix contract sets -> evict the culprit:
               broke another intent's contract -> needs-replan + contract review card
               anything else                   -> re-derive once (codemod) or re-open (as before)
```

The gate runs after the fast checks because two of its inputs only exist there: whether the change
was re-derived, and the merged diff (files, sizes, sensitivity tags, patch excerpt).

Files: `src/judge/` (adapters), `src/review/gate.ts` (questions, decision, tuning, config),
`src/review/state.ts` (gate state, tags, patch excerpt), `src/do/trunk.ts` (gate, queue, contracts,
tuning hooks), `src/do/intent.ts` (statuses and callbacks), `src/index.ts` (routes),
`src/dashboard.html` (review queue panel), `test/judge.test.mjs` (18 unit tests).

## The judges (`src/judge/`)

```ts
interface DecisionJudge {
  kind: "clef" | "jev" | "mock";
  model: string;   // "@cf/cloudflare/clef", "jev-latest", "mock"
  label: string;   // "Clef (Workers AI)", "Jev (TypeSafe API)", "mock — not a model"
  ask({ state, questions }): Promise<Judgement>;  // { judge: {kind, model, version, label}, answers, usage, latencyMs }
}
```

Clef "follows the System One API, so you can switch an existing Jev integration to Clef by changing
the endpoint and model" (Cloudflare changelog, 2026-10-01). Both adapters therefore share one
question validator and one strict response parser (`src/judge/system-one.ts`). Anything off-schema
is an error, and the gate **fails closed**: the change waits for a human instead of landing unjudged.

### Clef / Clef-flash (Workers AI binding)

Request (from the Workers binding example on the model pages):

```js
const r = await env.AI.run("@cf/cloudflare/clef-flash", {   // or "@cf/cloudflare/clef"
  model: "clef-flash",                                       // required: "clef" | "clef-flash"
  state,                                                     // required: string or object/array
  questions: {
    urgent:   { type: "noul",   instructions: "...", criteria: { true: "...", false: "..." } }, // criteria optional
    team:     { type: "choice", instructions: "...", criteria: { billing: "...", technical: "..." } }, // 2-255 options
    severity: { type: "score",  instructions: "...", criteria: ["No impact", "Minor", "Major", "Critical"] }, // 2-10 levels
  },
});
```

Limits from `schema-input.json`: 1 to 64 questions; question ids use letters, digits, `_`, `.`, `-`
(max 100 characters); `instructions` is a non-empty string or an object/array; score levels are
indexed from 0, lowest first. Optional `images` (max 4, a Clef extension) are not used. Context
65,536 tokens; "long text state is truncated to fit".

Response (`schema-output.json`; required `model`, `answers`, `usage`):

```json
{
  "model": "...",
  "answers": {
    "urgent":   { "type": "noul",   "noul": 0.97 },
    "team":     { "type": "choice", "choice": "technical", "probabilities": { "billing": 0.04, "technical": 0.93, "sales": 0.03 }, "confidence": 0.88 },
    "severity": { "type": "score",  "score": 2.8, "legend": { "0": "No impact", "...": "..." }, "probabilities": { "0": 0, "1": 0.02, "2": 0.16, "3": 0.82 }, "confidence": 0.71 }
  },
  "usage": { "input_tokens": 120, "output_tokens": 9 }
}
```

(Shape from the schema; the numbers are ours. Cloudflare publishes no example response.)
`noul` is "probability the answer is yes"; `score` is "probability-weighted level; can land between
levels"; `confidence` is "derived from the probabilities". The parser also unwraps the REST
envelope `{result, success}` in case the REST API is used instead of the binding. A binding error is
retried once (100 ms), then reported as `unavailable`.

### Jev (TypeSafe, HTTPS)

```
POST https://api.typesafe.ai/v1/systemone
Authorization: Bearer <TYPESAFE_API_KEY>
Content-Type: application/json
{ "state": ..., "model": "jev-latest", "questions": { ... } }      same question shapes as Clef
```

Documented responses (used verbatim in the unit tests):

```json
{ "model": "jev-1.13.0", "answers": { "is_urgent": { "type": "noul", "noul": 0.95 } }, "usage": { "input_tokens": 307, "output_tokens": 20 } }
{ "model": "jev-1.13.0", "answers": { "department": { "type": "choice", "choice": "billing", "probabilities": { "billing": 0.88, "technical": 0.12, "sales": 0.0 }, "confidence": 0.81 } }, "usage": { "input_tokens": 318, "output_tokens": 34 } }
{ "model": "jev-1.13.0", "answers": { "frustration": { "type": "score", "score": 1.05, "legend": { "0": "Calm", "1": "Frustrated", "2": "Very angry" }, "probabilities": { "0": 0.0, "1": 0.95, "2": 0.05 }, "confidence": 0.92 } }, "usage": { "input_tokens": 304, "output_tokens": 18 } }
```

Errors: 401 "Missing or invalid API key", 422 "The request body failed validation", 429 "You have
exceeded your rate limit" (docs: "retry the request with exponential backoff"), 529 "TypeSafe is
temporarily overloaded". The adapter fails fast on 401/422, retries 429/529 and network errors
twice (exponential backoff from 250 ms, or the server's `Retry-After`, capped at 5 s), and times
out each call after 5 s. The key comes from a secret binding and travels only in the
`Authorization` header; error messages never contain it (unit-tested).

### The offline mock ("mock — not a model")

`src/judge/mock.ts`. Deterministic, computed from the evidence features in the gate state. It never
reads the code or the patch. `p = 1 / (1 + e^-z)`, `z = 3.5 − Σ penalties`:

| feature | penalty on z |
|---|---|
| Goodhart gap | 4.0 × gap |
| any file with a sensitivity tag | 2.5, plus 0.3 per further tagged file |
| min trust of agent / model / key below 0.5 | 5.0 × (0.5 − trust), plus 1.5 below 0.3 |
| each non-blocking evidence flag | 0.8 |
| size | 0.35 × log2(1 + changed lines / 25) |
| non-test files beyond 3 | 0.15 each |
| re-derived (recipe replay) | 0.3 |
| `llm` / `manual` recipe | 0.3 |
| non-test files outside the intent's scope | 0.4 each (max 3) |
| each contract the change supersedes | 0.4 |
| intent has no hidden holdouts | 0.7 |
| repo tests removed | 2.0 |
| intent risk | low −0.3, normal 0, high 1.6 |

So a clean, small change by a principal in good standing gets about 0.96; one touching a tagged
path about 0.70; one by a principal with trust 0.18 about 0.58. These numbers are a transparent
stand-in, **not a calibrated probability**. The mock answers any question set (unknown questions get
neutral answers), so its output passes the strict System One parser.

### Choosing judges (bindings)

| `review.judge` / `review.jury` | needs |
|---|---|
| `auto` (default) | Clef (27B) if `env.AI` is bound, else the mock |
| `clef`, `clef-flash` | the Workers AI binding `"ai": { "binding": "AI" }`: present in `wrangler.production.jsonc`, absent from `wrangler.jsonc` and `wrangler.real.jsonc`, where local dev is offline |
| `jev` | `wrangler secret put TYPESAFE_API_KEY` |
| `mock` | nothing |

A configured judge whose binding or key is missing is an error, so every change goes to a human
(fail closed). Recommended production setting: `judge: "clef"` (the land-or-escalate decision;
Cloudflare reports a 209 ms median) with `jury: "jev"` when a TypeSafe key exists, or
`jury: "clef-flash"` (weaker: same training recipe).

## The question set and the state

`holdout.review-gate/v1` (`src/review/gate.ts`), sent in one call:

| id | type | used for |
|---|---|---|
| `land_unreviewed` | noul | **the decision**: "Can this change land on the trunk without a human reading the diff?" with criteria for yes and no |
| `weakens_checks` | noul | shown to the reviewer |
| `off_intent` | noul | shown to the reviewer |
| `blast_radius` | score, 5 levels (trivial … security, money or data integrity) | shown to the reviewer |

The state (`holdout.gate-state/v1`, `src/review/state.ts`) is built deterministically:

- `intent`: id, key, title, goal, scope, risk (`low` / `normal` / `high`, set at creation), supersedes, round;
- `change`: merge or re-derive, recipe kind, files (status, added/removed lines, **sensitivity tags
  from the project config**, test or not), totals, the sensitive files, non-test files outside the
  scope, and a patch excerpt (zero-context unified diff, source files first, capped at
  `patchMaxChars`, default 8,000);
- `evidence`: visible and hidden pass **counts**, postconditions, Goodhart gap, flags, repo-test
  delta, re-derived or not (and why), and the stage-1 fast-check results;
- `author`: agent, model and key with trust, wins, rejections and overfits, and the minimum trust.

Never in the state: hidden test sources, names or messages. The patch is agent-authored text, so a
real judge sees it as untrusted input (see gaps).

## Decision rule

- One judge: auto-land iff `p >= threshold`.
- Jury (`review.jury` set): both are asked in parallel; auto-land iff **both** are at or above the
  threshold **and** they differ by less than `disagreement` (default 0.3). A split on the threshold
  or a large disagreement sends the change to a human. The decision rests on the lower `p`.
- Any judge error (no binding, 401, timeout, off-schema answer): a human decides.

## Threshold policy (per project)

Config (`POST /projects {config: {review}}`, changeable with `POST /trunk/:project/config {review}`):

```json
{ "enabled": true, "judge": "auto", "jury": null, "threshold": 0.8, "disagreement": 0.3,
  "sensitive": { "src/payments/**": ["payments"], "**/*.env": ["secrets"] },
  "includePatch": true, "patchMaxChars": 8000,
  "autoTune": { "enabled": true, "step": 0.02, "max": 0.97, "relaxStep": 0.01, "relaxEvery": 10 } }
```

Globs: `**` any depth, `*` within a segment, `?` one character, a trailing `/` means the directory.

Auto-tuning (`tune()` in `src/review/gate.ts`), asymmetric on purpose (fast to tighten, slow to relax):

1. A **miss** raises the threshold by `step` (default 0.02), up to `max` (0.97). A miss is an
   auto-landed change that is later (a) the culprit of a failed stage-2 batch (`evicted`), (b) a
   culprit that broke another intent's contract (`contract`), or (c) in a revocation's blast radius
   (`revoked`, one step per revoked commit). Collateral (tainted or rebuilt commits) does not count:
   that is not the judge's miss.
2. Every `relaxEvery` (10) consecutive auto-landed changes that reach `verified` lower it by
   `relaxStep` (0.01), never below the operator's configured threshold (`base`). Setting `threshold`
   in the config resets both.
3. Human decisions feed back through trust instead: an approval adds 0.02 to the author's agent,
   model and key trust; a rejection subtracts 0.05. Trust is part of the next gate state.

Every change is a `gate.threshold` event and lands in the trunk's threshold log (`GET /reviews`).
In the e2e run: 0.80 → 0.82 (B4: an auto-landed change evicted by the integration test) → 0.84
(B9: the contract break) → 0.86 → 0.88 (B5: two revoked commits by `model:evil-1`).

Why not a "review the bottom X%" budget: a fixed budget routes changes to humans even when every
change is safe, and lets bad ones through when many are bad. A threshold that moves with measured
misses keeps the meaning "how sure must we be", and the misses are measured by checks the platform
already runs (full checks, contracts, revocation), not by the judge itself.

## Review queue and operator API

Localhost only and operator only, like the rest of the API. A request addressed to any other host
gets 403 from the Worker's `LOCAL_HOSTS` guard, and so does an `X-Agent-Id` header (unit test in
`test/judge.test.mjs`). Deployed, these routes belong to the operator group behind Cloudflare
Access, and the reviewer name should come from the Access identity
([DEPLOY.md](../DEPLOY.md), step 0).

| route | |
|---|---|
| `GET /reviews?project&status=pending\|all&limit` | `{project, config, threshold, pending, streak, stats, thresholdLog, reviews: [card]}`; `stats.humanReviews` = approvals + rejections |
| `POST /reviews/:id/approve {reviewer, reason?}` | 200 `{review, queued: true}`; 404 unknown; 409 already decided, principal revoked, or the intent moved on |
| `POST /reviews/:id/reject {reviewer, reason, exclude?}` | 200 `{review, reopened: true}`; `reason` is required (it is the agents' feedback); `exclude: true` bars the attempt's agent from the re-race |
| `POST /api/rejudge?project&commit` | re-run the judgement recorded in a commit's evidence note (see below) |

Card (operator view): `id` (`rev_<project>_<n>`), `kind` (`gate` or `contract`), `status`
(`pending`, `approved`, `rejected`, `dropped`), `why`, `signals` (judge-independent: sensitive
paths, low-trust principals, supersedes, size …), `intent`, `attempt`, `change` (files with tags,
line counts, patch excerpt), `evidence` (**counts only**), `author` (trust), `gate` (decision, p,
threshold, reasons, judges with kind/model/version/p/answers, question-set and state hashes),
`brokenContracts` and `evictedCommit` for contract cards, `outcome`.

- **Approve** puts the winner at the end of the landing queue. It goes through the normal pipeline
  again: merge (or re-derive) on the then-current live tip, fast checks, CAS push. Only the judge is
  skipped. The commit carries `Review-Gate: human threshold=0.820 judge=mock/...` and
  `Reviewed-By: <reviewer>`, and its evidence note keeps the judgement that asked for a human. An
  approval covers that landing only: if the change is later evicted and re-derived, or re-derived as
  revocation collateral, the judge decides again.
- **Reject** re-opens the intent (new round) with `rejected in review by <reviewer>: <reason>`. The
  reason is scrubbed of hidden test paths and names before agents can see it.
- A parked change holds no admission slot; an approved one takes one again (not subject to the cap).
- A revocation drops pending cards of the revoked principals (their intents re-open with the
  principals excluded) and approval checks the CRL.
- Events: `gate.judged`, `review.requested`, `review.approved`, `review.rejected`,
  `gate.threshold`, `contract.broken`, `intent.superseded`. Intent status `awaiting-review` is new.

Dashboard: a review queue panel (top right) shows each pending card with p against the threshold
marker, signals, tagged files, evidence counts, the judge's context answers, a diff toggle, and
Approve / Reject (with a reason and an "exclude agent" box); decided cards follow. The header shows
"auto-landed" and **"diffs read by humans"** from real review decisions. Intent cards show
`no human · p 0.97`, `reviewed by …`, `awaiting review`, `superseded by …`.

## Recording and re-running a judgement

Every landing records the gate in its evidence (`evidence.landing.gate`, hashed into the
`Evidence:` trailer and written to the git note): decision, p, threshold, reasons, the judges (kind,
model, version as returned, p, all answers, usage, latency, the mock's feature contributions), the
question set id, its full text (`questionSet`) and SHA-256, the full state and its SHA-256, and for
human decisions the reviewer and review id. The ledger row keeps a summary
(`evidence.gate = {decision, p, threshold, judge, reviewer}`), and `/why` returns it.

`POST /api/rejudge?project&commit` reads the note, verifies both hashes, asks the same judge kind and
model again and reports `reproduced` (same version, same p). The e2e asserts it reproduces with the
mock. Clef's weights are open, so a pinned Clef version can be re-run the same way; whether Workers
AI responses are bit-for-bit deterministic is not documented.

Trailers added (optional, after `Rederived-From`): `Supersedes: <intent ids>`, `Review-Gate:
<auto|human|off> p=… threshold=… judge=<kind>/<version>`, `Reviewed-By: <reviewer>`.

## Intent contracts

- **The contract suite**: the visible and hidden tests of every intent in the trunk's `landed` map
  (landed and not evicted or revoked) that no other landed intent supersedes. Stage 2 runs it on the
  candidate; each bisection probe runs it for the intents whose code is on that prefix (verified
  intents plus `batch[0..k]`); a revocation runs it on the cleaned tip before verified fast-forwards.
  `/api/check` reports it and lists superseded intents.
- **Where contract tests run**: every contract suite is built with feat/h1's `buildSuite` and run
  with `runSuite`, so a contract's visible tests run in the visible isolate and its HIDDEN tests run
  only in the sealed holdout isolate. The trunk sees per-intent holdout counts, never hidden test
  content.
- **Attribution** (`brokenOwners()` in `trunk.ts`): an intent counts as broken only if its own
  visible tests failed or its own holdout bucket has failed counts. A run-level holdout failure
  (the isolate failed to load, timed out or registered nothing) marks every hidden owner as failing
  in `failingOwners`, but it does not say which intent broke. So it never produces a "breaks
  contract of …" verdict and never reverts collateral in a revocation. The batch is still evicted,
  and a revocation stays dirty and paused for an operator.
- **A contract break**: the bisection culprit's broken owners (above) include another landed intent. The
  culprit is evicted (live rebuilt without it, as before) and its intent goes to `needs-replan` with
  `breaks contract of <key> (<title>)`; re-deriving is skipped (the replay would break it again).
  A contract review card carries the evicted diff. Approving it adds the broken intents to the
  intent's `supersedes` and sends the winner back through the pipeline; rejecting re-opens the intent
  with the feedback.
- **Declaring supersession**: `POST /intents {supersedes: ["int-returns" | "int_ab12cd", ...]}`
  (keys or ids in the project; unknown references are a 400). The operator who files the intent is
  the human approval. From the commit that lands it, the superseded contracts are no longer
  enforced; the superseded intent shows `superseded by …`; the commit carries `Supersedes:`.
- The existing scenario was already compatible: all 13 original intents' tests pass together at
  every point of the run (they did on final `verified` before this change too).

## Scenario beats and e2e checks

New scenario files: `core/scenario/review.json` (the demo project's review policy and the scripted
operator), intents `int-card-fee`, `int-percent` (B8), `int-returns`, `int-return-window`,
`int-return-window-45` (B9) with recipes; small additions to `agents.json` and `expected.json`; a
validator block proving the premises (`npm run validate:fast`: 55/56, the warning is the skipped
workerd cross-check).

- **B8 confidence-gated review.** dave's `src/payments.js` (tagged `payments, money`): p 0.703 <
  0.82, parked, the e2e approves it, it lands and verifies with `Reviewed-By`. gamer-gus's
  percentage helper passes every test, but `model:cheap-1` overfit the holdouts three times in
  B1/B6 (trust 0.18): p 0.576, parked, the e2e rejects it with `exclude`, the intent re-opens,
  erin re-wins it and it lands with no human. Every other change (21) lands with no human.
- **B9 contracts.** frank's `int-returns` pins the 30-day return window in its tests. carol's
  `int-return-window` (45 days) passes its own tests and every repo test and lands on live; stage 2
  runs int-returns' contract, which fails: evicted, `needs-replan`, contract card pending. The same
  change filed as `int-return-window-45` with `supersedes: ["int-returns"]` lands and verifies.

`npm run e2e`: **77/77** on two consecutive runs (54 original + 23 new: 2 B8 routing checks; 7
expected.json checks for the five new intents; contracts passing on final `verified`; and 13 in the
new section: only B8 reached humans, gate cards decided, real "diffs read by humans", the rejected
and approved paths, recorded judgements, re-run reproduces, the B9 break, contract card and
supersession, stage-2 contract coverage, threshold tuning, no hidden content in cards). About 40 s
(was 30 s). `npm test`: 27/27 (18 new). `npm run typecheck`: clean. `npm run itest` passes:
its bisection case is a contract break now (rate6 breaks fmt's holdout), so it asserts
needs-replan and approves the supersession through the review API.

After merging feat/h1, `npm run e2e` passed **96/96**: 54 original checks, 19 from feat/h1's
adversarial act and hardening, and the 23 above. The adversarial act runs after B8, B9 and their
checks. Its winners keep trust of at least 0.5, so the gate auto-lands them.

After merging feat/r (real-Artifacts readiness), all of the following pass:

| run | result |
|---|---|
| `npm run e2e` (webhook) | **102/102** (79 from main + the 23 above) |
| `npm run e2e -- --events=receipts` | **103/103**, with 27/27 swarm receipts verified, B8 and B9 included |
| `node scripts/real.mjs --emulator --yes` | scenario 83/83 |
| `npm test` | 55/55 (19 in `test/judge.test.mjs`) |
| `npm run typecheck` | clean |
| `npm run itest` | pass |
| `npm run qtest` | pass |
| `validate:fast` | 55/56 (the warning is the skipped workerd cross-check) |

## Sources

- Clef model pages and schemas (request, response, limits):
  https://developers.cloudflare.com/workers-ai/models/clef/,
  https://developers.cloudflare.com/workers-ai/models/clef-flash/,
  https://developers.cloudflare.com/workers-ai/models/clef/schema-input.json,
  https://developers.cloudflare.com/workers-ai/models/clef/schema-output.json (clef-flash's are identical)
- Clef announcement (question types, "fully Jev-API compatible", latency):
  https://blog.cloudflare.com/clef-decision-models/
- Clef changelog ("follows the System One API", 64 questions, 64K context):
  https://developers.cloudflare.com/changelog/post/2026-10-01-clef-workers-ai/
- Clef weights and serving: https://huggingface.co/Cloudflare/clef
- TypeSafe API reference (endpoint, auth, schemas, the three example responses, error codes):
  https://docs.typesafe.ai/api
- TypeSafe quickstart (endpoint, headers, `jev-latest`): https://docs.typesafe.ai/introduction/quickstart
- Jev announcement (early access, latency, pricing): https://typesafe.ai/blog/introducing-system-one-models-and-jev

Pages were read on 2026-10-03 through a summarising fetch tool; the schemas and examples above were
requested verbatim.

### Unclear or unverified

- **Clef's response `model` value** ("the model that performed the evaluation") has no documented
  format, so whether it carries a version is unknown. We record it as `version` (falling back to the
  variant name). Jev returns e.g. `jev-1.13.0`.
- **No example Clef response** is published; parsing follows the schema, which matches TypeSafe's
  examples.
- **`confidence`**: "derived from the probabilities"; the formula is not documented by either vendor.
  Noul answers have no confidence. The gate does not use it.
- **Calibration**: neither vendor publishes ECE or reliability diagrams for code-review questions
  (Clef's card reports a ForecastBench Brier score). Treat p as a ranking until measured; the
  auto-tuning loop exists for that reason.
- **Jev limits**: TypeSafe documents no question-count or context limit; we apply Clef's 64.
- **Workers AI error shapes and determinism** are not documented for Clef; the adapter retries once
  and fails closed.
- **Nothing was called for real**: the adapters are unit-tested against the documented shapes only.

## Known gaps

- **Prompt injection through the patch.** The patch excerpt is agent-authored; a real judge could be
  talked into "yes". Mitigations in place: instructions live in the questions, not the state; an
  injected "yes" can only skip the human, never the tests, holdouts, contracts or CAS; a jury of two
  independently trained models makes it harder. Option: `includePatch: false`.
- **Judge latency sits inside the trunk's serialized pump** (Clef about 0.2 s, Jev up to 5 s plus
  retries per landing). Production should judge concurrently (a separate gate step or a Workflow)
  and keep the pump for git writes.
- **Approval binds to the attempt, not the exact tree**: if live moved and the approved change is
  re-derived on the way in, the re-derived result lands on the approval. A stricter rule re-asks the
  judge, or the human, when the landed diff differs from the reviewed one.
- **Contract suites grow with every intent.** Fine at this scale; at thousands of intents they need
  test-impact selection or sharded evaluation.
- **Superseded display is not undone** if the superseding change is later evicted or revoked
  (enforcement is: contracts are recomputed from the landed set).
- **The mock is not calibrated** and the threshold policy has only been exercised with it.
- **Reviewer identity is self-declared** (no operator auth in the spike), like agent identity.

## Merge notes for the integrator

Shared files touched:

- `src/do/trunk.ts`: the gate in stage 1 (`passGate`, `parkForReview`), review cards (`card:<id>`
  storage keys) and the queue API (`reviewQueue`, `approveReview`, `rejectReview`, `rejudge`),
  contracts in stage 2, bisection and revocation checks, `contractBroken`, threshold tuning hooks
  (bisection culprit, revocation blast radius, verified advance), new optional trailers, `review`
  section in `state()` and `config()`, contracts in `check()`, gate summary in `why()`. New
  `TrunkState.review`; older stored states get defaults on load.
- `src/do/intent.ts`: status `awaiting-review`; fields `risk`, `supersedes`, `supersedesRefs`,
  `review`, `gate`, `supersededBy`; methods `awaitingReview`, `reviewApproved`, `reviewRejected`,
  `superseded`; `reopen()` accepts causes `review` and `contract` and an optional `review`;
  `needsReplan()` keeps `detail`; the Winner carries goal, scope, risk, supersedes.
- `src/do/ledger.ts`: `principalViews()`.
- `src/index.ts`: `/reviews` routes, `/api/rejudge`, `supersedes` and `risk` on `POST /intents`,
  `config.review` on `POST /projects` and `POST /trunk/:project/config` (400 on invalid), review
  queue in `/api/state`.
- `src/env.ts`: optional `AI` and `TYPESAFE_API_KEY`. `wrangler.jsonc` is unchanged (no `ai`
  binding locally).
- `src/mcp.ts`: `awaiting-review` in the status enum.
- `src/dashboard.html`: review queue panel, KPIs, events, badges; the right column is now a split
  (review queue over the event feed).
- `scripts/e2e.mjs`: project review config, `createAfter`, `supersedes` / `risk` passthrough, the
  B8 operator, acts `B8` and `B9` before the B5 finale, the drift line is now a check, a new
  assertions section, `dashboard-review.png`.
- `scripts/itest.mjs`: the bisection case asserts the contract break and approves the supersession.
- `agents/agent.mjs`, `agents/roster.mjs`: `minRound`.
- `core/scenario`: `agents.json` and `expected.json` (additions only), `validate.mjs` (one block),
  new `review.json`, intents and recipes. `results/validate.md` and `core/worker/results/*` were not
  regenerated (left as on the baseline, to avoid merge noise).

### Merged with feat/h1 (round 1)

The merge had conflicts in `index.ts`, `intent.ts` and `trunk.ts`. The other shared files merged
cleanly: `e2e.mjs`, `dashboard.html` and `ledger.ts`.

- **Gate position**: `passGate` runs after feat/h1's split-suite fast checks and its test-integrity
  policy, in both the merge path and the re-derive path. `land()` takes feat/h1's required `before`
  and the optional `gate`. The evidence note carries feat/h1's `recipeAttestation`, `replayable` and
  `renames`, plus `gate` with the question set. The ledger summary carries `attestation` and `gate`.
- **Contract suites** in stage 2, bisection probes and the revocation re-check all go through
  `eval()`, which is `buildSuite` plus `runSuite`. Hidden contract tests therefore run only in the
  holdout isolate. Contract breaks and revocation collateral use `brokenOwners()` (described under
  "Intent contracts" above).
- **At-least-once Tasks and idempotent decide**:
  - `decide()` and the deadline task are no-ops outside `open`, so a retried task cannot touch an
    `awaiting-review` intent.
  - `TrunkDO.enqueue` returns early for a winner already parked on a pending review card, alongside
    feat/h1's checks for the queue and for already-landed winners. A retried `finishWin` therefore
    cannot land a change that is waiting for review.
  - A replayed winner (bisection re-derive, collateral) goes through feat/h1's `replayable()` and is
    re-queued with its `review` stripped. A replay never inherits an earlier approval.
- **`reopen()`** has the union of causes (feat/h1's `policy` and this branch's `review` and
  `contract`) and keeps feat/h1's `landingSteps` reset. On a review rejection it sets the attempt's
  `agentReason` to the reviewer's feedback; otherwise feat/h1's `attempt()` would show agents no
  reason for a passed attempt. The feedback never contains holdout details.
- **`POST /intents`** accepts `supersedes`, `risk` and feat/h1's test-only `faults`.

### Merged with feat/r (round 2)

The merge had conflicts in `env.ts`, `index.ts` and `e2e.mjs`. `agent.mjs`, `itest.mjs`, `intent.ts`,
`ledger.ts`, `trunk.ts` and `mcp.ts` merged cleanly.

- **`Env.AI`** is typed `AiLike`, the slice of the Workers AI binding the Clef judge calls. The type
  is structural because workers-types 5.20261003.1 has no Clef entry in `AiModels`.
  `wrangler.production.jsonc` binds `AI`, so judge `auto` uses Clef there. `wrangler.jsonc` and
  `wrangler.real.jsonc` have no AI binding (feat/r's config test asserts this), so `auto` falls
  back to the mock.
- **`POST /projects`** validates `config.review` before feat/r records the trunk and oracle in the
  cleanup ledger, then applies its project-name prefix guard.
- **Event modes**: the gate, review queue and contracts sit after evaluation, so they do not depend
  on how a push arrived.
  - Both e2e modes pass with B8 and B9.
  - The B8/B9 agents send push receipts like every other agent (27/27 verified in receipts mode).
  - The MCP tool list has feat/r's `report_push`, and the `list_intents` status filter has
    `awaiting-review`.
- **Operation budget**: B8 and B9 are demo acts. The review assertions moved before the adversarial
  act, so their requests fall inside the demo baseline. They reuse the provenance clone instead of
  cloning the trunk a second time from the emulator; that second clone also broke `--external`.
  - The demo-act measurement went from 738 to 926 requests (29 claims). `--plan-only` now
    estimates 1,445 operations, with a hard cap of 2,000.
  - Updated: `MEASURED` in `scripts/lib/budget.mjs`, `results/e2e-receipts-report.json`,
    docs/real-artifacts.md and DEPLOY.md, which also lists the review routes as operator routes.
