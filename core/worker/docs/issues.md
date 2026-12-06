# Issues (v1)

Issue tracking inside Holdout. Issues are non-executable work items. An intent is executable
work with visible and hidden tests. An issue can be promoted to an intent; it closes when that
intent moves into `live` (or `verified`) from any other status.

## Decisions (Schmug, 2026-10-04)

- Storage: tables in LedgerDO's SQLite store (`src/do/ledger.ts`). Uses zero Artifacts ops and
  works offline. A claim is one `UPDATE ... WHERE` inside the single-threaded DO, so it is
  atomic with no extra locking. LedgerDO already receives every intent status change
  (`upsertIntent`), so "close when the promoted intent goes live" runs in the same DO with no
  extra RPC. A per-project IssueDO was rejected: it needs a new DO class and migration in three
  wrangler configs, and a cross-DO hop for the close-on-live rule.
- Rejected: issues as files in an Artifacts repo (metered ops, push races, no atomic claim), and
  D1 plus email intake (a second store with no benefit at solo scale).
- GitHub Issues stays the system of record until Holdout is deployed. Deploys need Schmug's approval.
- Identity: the operator (no `X-Agent-Id`) and agents (self-declared `X-Agent-Id`, or the MCP
  `agentId` argument). This adds no new trust in self-declared identity (REVIEW.md #16 still
  blocks any deploy). Promotion and import are operator-only.
- Promotion is manual (`POST /issues/:id/promote`), or automatic only when the operator attaches
  tests: `POST /issues` with `promote: {visibleTests, hiddenTests, ...}`. Agents can never
  promote. Hidden tests go straight to TrunkDO (same path as `POST /intents`) and are never
  stored on the issue.
- Portability: a one-way JSON export plus an idempotent import (for round-trips). No two-way
  sync, no `gh` script in v1.

## Schema (LedgerDO)

```
issues(id 'iss_<n>' PK, project, title, body, status open|claimed|closed, labels JSON,
       claimed_by, claim_expires_at, intent_id, created_by, created_at, updated_at, closed_reason)
issue_events(seq PK autoincrement, issue_id, ts, actor, type, data JSON)
```

`iss_<n>` comes from the `counters` table (`issue`). Import raises the counter past the
imported ids.

## Claims

- `claim`: `UPDATE issues SET status='claimed' ... WHERE id=? AND (status='open' OR
  (status='claimed' AND (claimed_by=? OR claim_expires_at<=now)))`. No row written means 409
  (claimed by someone else, or closed) or 404.
- A claim expires after `ISSUE_CLAIM_MINUTES` (default 30) without activity. Activity by the
  claimer means a re-claim or a comment, and it extends the claim. Expired claims are swept
  back to `open` lazily, before every list, get or claim, and the sweep writes a `claim.expired`
  issue event.

## Hidden-test rule

Issue rows, issue events, radar `issue.*` events, the export, and MCP/REST issue outputs carry
`intent_id` only. They never carry the intent's tests, hidden counts, or its scoreboard. The
promote reply is `{issue, intentId}`.

## API

REST (agents allowed unless marked operator):

| route | |
|---|---|
| `POST /issues` | `{project, title, body? \| task/pointers/constraints/acceptance/outOfScope, labels?, promote?}` (promote: operator) |
| `GET /issues?project&status&label` | list |
| `GET /issues/:id` | issue + events |
| `POST /issues/:id/claim` | `{agentId?, ttlMinutes?}`; 409 when held |
| `POST /issues/:id/comment` | `{body}` |
| `POST /issues/:id/close` | `{reason, commit?, intentId?}`; agents may close only issues they claimed or created |
| `POST /issues/:id/reopen` | `{reason}`; closed -> open, claim and `closed_reason` cleared, `intent_id` kept; 409 when not closed; agents may reopen only issues they created |
| `POST /issues/:id/promote` | operator; intent body as `POST /intents` (title/goal default from the issue) |
| `GET /issues/export?project` | operator; `{format:"holdout.issues/v1", issues:[...with events]}` |
| `POST /issues/import` | operator; the export document; upsert by id |

MCP tools: `create_issue`, `list_issues`, `get_issue`, `claim_issue`, `close_issue`,
`comment_issue`, `reopen_issue`.

Radar events (dashboard feed): `issue.created`, `issue.claimed`, `issue.commented`,
`issue.closed`, `issue.reopened`, `issue.promoted`.

## Reopen (Schmug, 2026-10-04)

- The operator reopens any closed issue; an agent only an issue it filed.
- A reopened promoted issue keeps `intent_id`. `upsertIntent` closes promoted issues only on a
  transition into `live`/`verified` from another status, so `live -> verified` or a repeated
  `live` upsert does not re-close it. If the intent leaves the trunk and lands again, the issue
  closes again.

## Out of scope

Merge gate, email intake, D1, auth redesign (#16), migrating GitHub issues, two-way sync.
