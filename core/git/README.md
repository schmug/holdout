# @holdout/git: the GitEngine

An in-memory git repository that Holdout's integrator uses to fetch, merge, commit, push (compare-and-swap),
annotate (git notes), log and blame, **inside workerd**. Cloudflare Artifacts offers only git smart-HTTP plus a
read API, with no server-side merge, commit or notes, so the integrator has to do these itself in a
128 MB isolate.

- Object storage and parsing: [isomorphic-git](https://isomorphic-git.org) 1.42.6 over our own in-memory fs (`src/memfs.ts`).
- Transport: our own smart-HTTP client on `globalThis.fetch` (protocol v0/v1, stateless RPC). That covers fetch of arbitrary refs (incl. `refs/notes/*`) and push as a receive-pack client with strict CAS. isomorphic-git's own `fetch`/`push` are branch-oriented and have no CAS, so we don't use them.
- Line merges: [node-diff3](https://github.com/bhousel/node-diff3) 3.2.1. Blame uses a port of git's xdiff (Myers, compaction, indent heuristic), so attribution matches `git blame --first-parent`.

Runs unchanged in Node ≥ 22.18 (native TypeScript type stripping) and in workerd (`wrangler dev`, compatibility date
`2026-09-30`, `nodejs_compat`).

Status 2026-10-03: `npm test` 51/51 passing; `npm run smoke:workerd` 20/20 checks passing. See `READY`.

## Run

```sh
npm install              # pinned versions; required before the worker package bundles ../../git/src/index.ts
npm test                 # node --test, 7 test files: emulator per file (harness, ports 8790-8799) + real git CLI
npm run smoke:workerd    # wrangler dev 4.147.0 on 127.0.0.1:8810 (inspector 8811) + emulator + git CLI checks + perf
npm run perf:node        # the perf workload in Node only
npm run typecheck        # tsc (strict, erasable syntax only)
```

The smoke driver (`workerd-smoke/run.ts`) runs under `workerd-smoke/reap.py`, a subreaper copied from
`eval-loader`, because `wrangler dev` leaves zombie workerd processes. It starts wrangler in its own process
group and stops it with SIGINT, falling back to SIGKILL on the group. It checks that ports 8810, 8811 and the
emulator port are released, and it writes `workerd-smoke/results.json`. Every git CLI call uses the harness's
isolated git config, never the sandbox's global one. Token values are never logged and never put in URLs.

## Integrator example (what `/smoke` does inside workerd)

```ts
import { GitEngine, formatMessage, ZERO_OID } from "../../git/src/index.ts";

const eng = await GitEngine.create({ defaultAuthor: { name: "trunk/app", email: "integrator@localhost" } });
const t = await eng.fetch(trunk, ["refs/heads/live", "refs/notes/evidence"]);          // trunk = { url, token }
const live = t["refs/heads/live"];
const a = await eng.fetch(fork, ["refs/heads/live"], { updateRefs: false });           // the attempt's fork
const m = await eng.mergeTrees(attemptBase, live, a["refs/heads/live"], { exclude: [".holdout/"] });
if (!m.clean) return reDerive(m.conflicts);
const commit = await eng.commit({ tree: m.tree, parents: [live],
  message: formatMessage(`${title} (${intentId})`, summary, [["Intent-Id", intentId], /* ... */ ["Landed-By", "trunk/app"]]) });
const r = await eng.push(trunk, [{ ref: "refs/heads/live", oid: commit, expectedOld: live }]);
if (!r.ok) return refetchAndRetry();                                                   // lost the CAS race
const n = await eng.addNote("refs/notes/evidence", commit, JSON.stringify(evidence));  // builds on the fetched notes
await eng.push(trunk, [{ ref: "refs/notes/evidence", oid: n, expectedOld: t["refs/notes/evidence"] ?? ZERO_OID }]);
// or both refs at once: eng.push(trunk, [liveUpdate, notesUpdate], { atomic: true })
```

## API

```ts
type Files = Record<string, string>;            // path -> UTF-8 text; binary and non-UTF-8 files are omitted
interface Remote { url: string; token?: string } // "Authorization: Bearer <token>" (full token incl. ?expires=)
interface Signature { name: string; email: string; timestamp?: number; timezoneOffset?: number }
interface CommitInfo { oid; tree; parents: string[]; message; author: Signature; committer: Signature; trailers: Record<string, string[]> }
type MergeResult = { clean: true; tree: string }
                 | { clean: false; conflicts: { path: string; kind: "content" | "add-add" | "modify-delete" | "type" }[] };

class GitEngine {
  static create(opts?: { defaultAuthor?: Signature; fetch?: FetchLike; userAgent?: string; timeoutMs?: number }): Promise<GitEngine>;
  fetch(remote, refs: string[], opts?: { depth?: number; updateRefs?: boolean }): Promise<Record<string, string>>;
  lsRemote(remote): Promise<Record<string, string>>;
  readFiles(oid, opts?: { include?: string[]; exclude?: string[] }): Promise<Files>;
  readFile(oid, path): Promise<string | null>;
  changedPaths(fromOid, toOid): Promise<{ path; status: "added" | "modified" | "deleted" }[]>;
  writeTree(base: string | null, changes: { set?: Files; delete?: string[] }): Promise<string>;
  commit(opts: { tree; parents: string[]; message; trailers?: [string, string][]; author?; committer? }): Promise<string>;
  mergeTrees(base, ours, theirs, opts?: { exclude?: string[] }): Promise<MergeResult>;
  cherryPick(commit, onto, opts?: { exclude?: string[] }): Promise<MergeResult>;
  revert(commit, onto): Promise<MergeResult>;
  push(remote, updates: { ref; oid; expectedOld }[], opts?: { atomic?: boolean }): Promise<{ ok; results: { ref; ok; reason?; observed? }[]; remoteMessages? }>;
  addNote(notesRef, target, content, opts?: { author?: Signature }): Promise<string>;
  readNote(notesRef, target): Promise<string | null>;
  log(oid, opts?: { limit?: number; firstParent?: boolean }): Promise<CommitInfo[]>;
  blame(oid, path): Promise<{ line: number; text: string; commit: string }[]>;
  resolveRef(ref): Promise<string | null>;
  setRef(ref, oid): Promise<void>;
  // additions
  readFileBytes(oid, path): Promise<Uint8Array | null>;
  listFiles(oid, opts?): Promise<{ path; mode; oid }[]>;          // every entry incl. binary, symlinks, submodules
  editTree(base, edits: Record<path, { mode?; oid?; content?: Uint8Array } | null>): Promise<string>;
  writeBlob(content: string | Uint8Array): Promise<string>;
  readCommit(oid): Promise<CommitInfo>;
  deleteRef(ref): Promise<void>; listRefs(prefix?): Record<string, string>; hasObject(oid): boolean;
  stats(): { objects; packs; packBytes; fsBytes; fsFiles; refs; shallow }; clearCaches(): void;
}
function parseTrailers(message): Record<string, string[]>;
function formatMessage(subject, body: string | undefined, trailers: [string, string][]): string;
// also exported: parseTrailerList, appendTrailers, GitEngineError, ZERO_OID, EMPTY_TREE
```

The `oid` arguments of `readFiles`, `readFile`, `changedPaths`, `writeTree`, `mergeTrees`, `cherryPick` and
`revert` accept a commit or a tree id. Errors are `GitEngineError` with a `code`: `UNAUTHORIZED` (401),
`FORBIDDEN` (403), `NOT_FOUND` (404 or a missing path), `HTTP_ERROR` (other statuses, network errors,
timeouts), `PROTOCOL_ERROR`, `REMOTE_ERROR`, `UNSUPPORTED` (missing server capability), `INVALID_ARGUMENT`,
`MISSING_OBJECT` (not fetched yet), `CORRUPT_PACK`. HTTP errors also carry `status`.

## Semantics the integrator must know

**fetch mirrors refs.** `fetch` negotiates once for all requested refs and returns `ref -> oid` for the
refs that exist. Local refs of the same names are then set to those values, and requested refs that are
missing on the remote are deleted locally. That's why `addNote("refs/notes/evidence", ...)` right after
fetching that ref builds on the remote notes, and why `resolveRef` shows the last fetched value. When
fetching an attempt fork into an engine that also holds the trunk, pass `{ updateRefs: false }`, otherwise
the fork's `refs/heads/live` overwrites the trunk's local `refs/heads/live`. The returned oids are always
correct either way. "Have" lines are all local tips plus ancestors, walked newest-first with doubling gaps,
so fetching a fork whose base is behind the trunk tip downloads only the attempt's objects (tested). `depth`
makes a shallow fetch. History walks stop quietly at shallow boundaries, and blame gives the boundary commit
all remaining lines.

**push is strict compare-and-swap.** Every update goes out as `<expectedOld> <oid> <ref>` with
`report-status`, so the *server* rejects the update unless the ref is still at `expectedOld`. Use
`ZERO_OID` as `expectedOld` to create a ref, or as `oid` to delete one. A push is never forced, and it is not
restricted to fast-forwards: a non-descendant with the correct `expectedOld` is accepted, which suits `live`,
a staging ref the design allows to be rewritten.
- Results: `ok` is true only if every ref updated. Each result has `reason`, the server's `ng` text (stock
  git says `failed to update ref`), and `observed`, the ref's advertised value just before the push, which is
  handy for a retry. `remoteMessages` holds side-band messages such as `error: cannot lock ref
  'refs/heads/live': is at X but expected Y`. Successful updates are mirrored into local refs.
- `{ atomic: true }` sends the `atomic` capability, so all refs update or none do (tested with
  `refs/heads/live` + `refs/notes/evidence`). If the server doesn't advertise it, push throws `UNSUPPORTED`.
- **Deletes are checked client-side too.** Stock git's receive-pack skips the old-value check of a *delete*
  when it does not have the expected-old object, so a stale delete with an unknown oid would go through. We
  reject deletes whose `expectedOld` differs from the advertised value before sending. With `atomic`, the
  whole push is then rejected. A delete whose `expectedOld` matches is sent, and the server enforces CAS
  against concurrent pushes. Updates with an unknown `expectedOld` are rejected by the server (tested).
- HTTP 401/403/404 throw `GitEngineError` (`UNAUTHORIZED`/`FORBIDDEN`/`NOT_FOUND`) instead of returning
  `ok: false`. Don't retry those as CAS losses.
- **A timeout leaves the outcome unknown.** The server may still apply the push. Re-read the ref (`lsRemote`
  or `fetch`) before retrying. The default is `timeoutMs: 60000` per HTTP request.
- The packfile holds only objects the remote lacks. We do a date-ordered walk of the new commits that stops
  at commits reachable from the advertised tips we have locally. For each new commit we then send only the
  tree and blob entries that differ, at the same path, from its parents' trees and from the remote tips'
  trees: a path-aligned walk like git's `pack.useSparse`. Packs are not deltified, because isomorphic-git's
  `packObjects` writes whole objects.

**Notes** are standard git notes: a commit chain on `notesRef` whose tree maps `<target oid>` to a blob.
Running `git fetch origin refs/notes/evidence:refs/notes/evidence` and then
`git notes --ref=evidence show <oid>` works (tested). New notes trees are flat. Existing fanout layouts
(`ab/cdef…`, written by git once there are about 256 notes) are read, and new notes are placed into them the
way git does, without duplicates (tested with 300 notes written by `git fast-import`). `addNote` *replaces*
an existing note, like `git notes add -f`. Content is stored verbatim (git's `-m` would add a trailing
newline). Notes commits get the message `Notes added by 'git notes add'`. `addNote` is local, so publish it
with `push`.

**Trailers** follow git's `trailer.c` rules. The block is the last paragraph, never the title. It counts if
every line is a trailer, or if at least 25% are trailers and one has a git-generated prefix. Continuation
lines and `#` comments are handled. `parseTrailers` matched `git interpret-trailers --parse` on a 20-message
corpus. `commit({ trailers })` appends into an existing trailer block, like `git interpret-trailers --trailer`.
`formatMessage` rejects keys outside `[A-Za-z0-9-]` and multi-line values. Keys in the returned `Record`
keep the spelling used in the message; matching is case-sensitive.

**Binary files** are files with a NUL byte in the first 8000 bytes, or with invalid UTF-8. They are left out
of `Files`, and `readFile` returns `null` for them. Use `readFileBytes`, `listFiles` and `editTree` to
handle them. Because `writeTree` only touches the paths you set or delete, binary files and executable bits
survive a recipe round trip. A file that is binary on either side of a 3-way merge, and was changed
differently on both sides, is a `content` conflict. Symlinks and submodules are kept, never merged
line-by-line, and skipped by `readFiles`.

**Merges** work like git's merge-ort with rename detection off. Identical subtrees are never descended, and
an entry changed on one side only is taken whole. Text files changed on both sides are merged with diff3:
overlapping *or adjacent* edits conflict, and identical edits do not, as in git. Conflict kinds:
`content`; `add-add`; `modify-delete` (either side; deleting a directory while the other side edits inside
it reports the inner files); `type` (file vs directory, file vs symlink). On conflict no tree is returned.
`exclude` prefixes are plain string prefixes. Under them THEIRS is replaced by BASE before merging, so THEIRS
can neither add, change nor delete anything there (`.holdout/` never lands). `cherryPick` uses `commit^1` as
base (the empty tree for a root commit; for a merge commit it is like `-m 1`). `revert` uses base = `commit`
and theirs = `commit^1`. Tests compare clean results tree-for-tree with `git merge-tree --write-tree -X
no-renames`, `git cherry-pick` and `git revert`.

**Blame** is first-parent and git-identical: 32 randomized code-like histories (2542 lines with many
repeated lines, moves and duplicates), plus a history with merges, matched `git blame --first-parent`
line-for-line. The diff is a port of xdiff, including `trim_common_tail`, record cleanup, the middle-snake
split, and change compaction with the indent heuristic. Whole-file renames are not followed (git does follow
them).

**log** without `firstParent` uses git's default order: newest committer date first, ties in discovery order.

**Memory (128 MB isolates).** A fetched pack is held about twice: once in MemFS, and once in isomorphic-git's
pack cache, plus its index. Parsed trees and commits sit in LRUs of 20k entries each. isomorphic-git also
caches every object it resolves from a pack (`offsetCache`, unbounded). In a long-lived engine (e.g. one per
TrunkDO), call `clearCaches()` now and then, or recreate the engine. `stats()` reports objects, pack bytes
and MemFS bytes. Measured on the perf repo (61 files, 202 commits, 0.34 MB of packs): about 5.7 MB of
isolate heap retained per engine in workerd, against a baseline of 3.4 MB.

**workerd specifics.**
- `nodejs_compat` is required: isomorphic-git uses `Buffer`.
- `Date.now()` is frozen during a request in production, so commits made in one request share a timestamp.
  Pass `author.timestamp` if you need distinct ones.
- HTTP goes through `globalThis.fetch` by default. Pass `create({ fetch })` to route through a service
  binding.
- The engine was bundled by wrangler 4.147.0 (esbuild) straight from `src/*.ts`, with explicit `.ts`
  import specifiers. Bare imports resolve from `core/git/node_modules`, so run `npm install` here first.

**Concurrency.** Objects are immutable, so concurrent operations on one engine are safe, but ref mirroring
is last-writer-wins. Serialize landings per trunk; TrunkDO does that anyway.

## Design notes

| module | role |
| --- | --- |
| `memfs.ts` | promise fs subset isomorphic-git needs (`readFile`, `writeFile`, `mkdir`, `rmdir`, `unlink`, `stat`, `lstat`, `readdir`, `readlink`, `symlink`); errors carry Node `code`s and skip stack capture (hot "not found" path) |
| `store.ts` | isomorphic-git object database (`readObject`, `writeBlob/Tree/Commit`, `indexPack`, `packObjects`) + parsed-object LRUs + a set of known oids (fast `has`) |
| `pktline.ts`, `transport.ts` | pkt-line, ref advertisement, upload-pack (want/have/done in one POST, `side-band-64k`, `ofs-delta`, no thin packs, `shallow`/`deepen`), receive-pack (`report-status`, `atomic`, `side-band-64k`, `quiet`) |
| `trees.ts` | path lookup, recursive tree update (reuses unchanged subtrees), tree diff |
| `merge.ts` | exclusion pre-pass, recursive 3-way tree merge, diff3 line merge |
| `xdiff.ts`, `blame.ts` | git-compatible line diff; first-parent blame |
| `trailers.ts` | `parseTrailers`, `formatMessage`, `appendTrailers` |
| `engine.ts` | `GitEngine`: refs, fetch/push orchestration, pack object selection, notes, log |

isomorphic-git details that shaped this:
- 1.42.6 always inflates with pako, whose `DecompressionStream` path is hard-disabled. That matters, because
  pack reads pass the rest of the pack, and Node's `DecompressionStream` throws on trailing data.
- It deflates with `CompressionStream` when that exists, about 0.25 ms per object in Node.
- `indexPack` silently skips objects it cannot resolve, so `addPack` checks the indexed count against the
  pack header.
- It verifies the SHA-1 of loose objects on every read and of each pack once.
- Its `FileSystem` wrapper is rebuilt on every call, which is cheap.

## Performance

Generated repo: 61 text files (88 KB), 202 commits, `src/core/engine.js` = 300 lines edited in every third
commit. There is a fork with an attempt (3 files plus `.holdout/`) and a trunk commit made after the fork, so
the merge includes a line-level diff3 of the big file. Each run uses a fresh engine. Values are the median of
5 runs, with min–max in brackets. Local workerd from `wrangler dev` 4.147.0 (workerd 1.20261001.1) and
Node 22.22.0, in a shared 2-vCPU sandbox. The emulator serves git through `git http-backend`, one process per
request. Not production numbers. Source: `workerd-smoke/results.json` (2026-10-03).

| step | workerd ms | Node ms | what |
| --- | --- | --- | --- |
| fetch (cold) | 214 (194–250) | 354 (350–364) | discovery + upload-pack of 202 commits (~1,500 objects, 0.33 MB pack) + `indexPack` |
| readFiles | 16 (16–17) | 16 (11–28) | all 61 files |
| fetch fork | 44 (39–55) | 54 (37–62) | incremental: attempt objects only |
| mergeTrees | 8 (6–10) | 19 (10–26) | 3-way, with `.holdout/` exclusion and one diff3 file merge |
| commit + push | 54 (51–58) | 54 (49–61) | 2 HTTP round trips (discovery + receive-pack), mostly emulator time |
| blame (300 lines) | 157 (133–166) | 180 (152–198) | first-parent walk over 202 commits, 67 file versions (cold caches; about 30 ms warm in Node) |
| log (202 commits) | 1 | 3 (1–11) | |
| addNote + push | 48 (42–79) | 56 (47–66) | |
| total | 542 (511–617) | 746 (709–748) | |

Memory: workerd isolate heap 3.3 MB baseline, +5.8 MB peak during a run, 5.7 MB retained while the engine is
alive (via the inspector's `Runtime.getHeapUsage`). Node: heap +11.8 MB during a run, RSS 194 MB for the whole
driver process. Notes on the numbers:
- Cold fetch is slower in Node because isomorphic-git hashes every indexed object with `crypto.subtle`, and
  in Node each call hops to the libuv thread pool.
- Cold blame is dominated by pako's per-object inflate setup for the about 800 commits and trees read
  through the pack.
- In workerd, `performance.now()` advances during CPU work locally, so the in-Worker timings are meaningful.
  In production it advances only on I/O.
- The `/smoke` landing flow in workerd took 206 ms end to end on the first request, which includes module
  load.

## What differs from real Artifacts (everything here was tested against `../emulator`)

- The emulator is stock git 2.43 behind `git http-backend`. CAS relies on receive-pack's per-command old-oid
  check inside a ref transaction. Real Artifacts' receive-pack implementation, its `ng` wording and its
  side-band messages are unknown, so verify CAS (stale rejection, the race, atomic) against production. We
  treat any `ng` line as a lost race and never parse the wording.
- Capabilities we rely on: `report-status` (required); `side-band-64k`, `ofs-delta`, `no-progress` and
  `quiet` (used if advertised); `atomic` (atomic pushes only; push throws `UNSUPPORTED` without it);
  `shallow` (for `depth`). Artifacts documents push as protocol v1 and fetch as v1/v2; we speak v0/v1 for
  both and never ask for v2.
- The stale-delete guard is there because of a stock-git behaviour. Artifacts may enforce delete CAS itself.
  The guard is conservative either way.
- URLs: real remotes are `https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<ns>/<repo>.git`. The emulator
  serves plain HTTP on loopback. Nothing in the engine depends on the URL shape. Credentials in the URL are
  rejected; use `Remote.token`.
- Auth: 401 for missing, unknown, expired, revoked or foreign tokens, and 403 for a read token pushing. That
  is the emulator's behaviour, and its README lists both as matching real Artifacts. Production may use
  different body text; only the status codes are mapped.
- Not exercised: quotas, pack size limits, rate limits, real network latency, TLS, and production
  `limits.cpuMs` and the 128 MB memory cap. Local workerd enforces neither.

## Known gaps

- No rename detection in merge or blame.
- On conflict, `mergeTrees` returns the conflict list but no partial tree or conflict markers.
- Line alignment in ambiguous regions can differ from merge-ort: node-diff3 uses Hunt–McIlroy LCS, merge-ort
  uses Myers or histogram. Blame is exact; clean merges matched git in every tested case.
- Single-round negotiation, no `multi_ack`. A fork point more than about 4,000 commits behind every local
  tip may cause over-fetch.
- Whole responses are buffered (no streaming), and pushed packs are not deltified.
- `depth` applies to newly wanted tips; existing shallow history is not deepened.
- No protocol v2, no annotated-tag creation, no garbage collection of the in-memory store.
