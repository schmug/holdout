# FINDINGS: evaluating attempts in Dynamic Workers

Date: 2026-10-03. All numbers come from local workerd in a 2-vCPU sandbox (Node 22.22.0) and are **not production numbers**. Raw output is in `results/demo-output.txt`, `results/demo-results.json`, `results/probes-output.txt` and `results/cf-dev-probe-output.txt`.

## Verdict

- **The Worker Loader binding works locally** on wrangler 4.147.0 (miniflare 5.20261001.0-alpha, workerd 1.20261001.1), on the miniflare API, and on `cf dev` (cf 1.0.0-beta.10, vite-plugin 2.0.0-beta.sha-52b0dc0e9, vite 8.3.2). The node:vm fallback was not needed.
- **Hidden tests catch both bad attempts.**
- **Evaluations take about 11 ms cold and about 1 ms warm.**
- **Local gap:** a synchronous CPU hog is not stopped locally. Production relies on `limits.cpuMs`, which still needs verifying.

## 1. Attempt variants (fresh isolate, visible and hidden tests in one evaluation)

| variant | visible | hidden | ok | load / run / total ms |
| --- | --- | --- | --- | --- |
| correct | 20/20 | 25/25 | true | 5 / 5 / 10 |
| buggy | 20/20 | 10/25 | false | 6 / 5 / 11 |
| gaming (memorized visible outputs) | 20/20 | 4/25 | false | 5 / 5 / 11 |

With `redactHidden`, the agent sees `<hidden> #1 / <redacted>` instead of messages like "expected -12, got 0".

## 2. Security and robustness checks

| check | result | evidence |
| --- | --- | --- |
| egress | PASS | With `globalOutbound: null`, `fetch` (127.0.0.1:8800 and example.com) and `connect` throw "This worker is not permitted to access the internet via global functions like fetch()…" |
| env/secrets | PASS | `cloudflare:workers` env `[]`; `SECRET_TOKEN` and `LOADER` undefined; `process.env` `[]` (nodejs_compat) |
| throw at import | PASS | `test/math.test.js: Error: boom…`; the other file ran 10/10; the manifest counts 10 tests that never ran |
| syntax error | PASS (coarse) | The whole Dynamic Worker fails to start: "Uncaught SyntaxError … at src/strings.js:5" (phase `load`). Every module is parsed up front. |
| huge output | PASS | 304 tests produce 30.2 KB; 50 failures kept, 252 omitted; longest message 520 chars; the parent caps the harness response at 1 MiB; console output goes to the runtime log |
| async hang | PASS | A never-settling promise and a 1-hour timer are both cut at 300 ms. An unsettled top-level await is rejected by workerd: "Top-level await in module is unsettled." |
| deadline | PASS | `timeoutMs: 700` gives `phase=timeout` at 713 ms; the call is aborted and the server stays healthy |
| tamper | PASS | Overwriting `assert` is blocked (frozen); `__claim` returns null; a forged `test()` is rejected (caller is not a trusted test file); `prepareStackTrace` is locked; patched `JSON.stringify`/`Object.is` are flagged. Still 12 failures, ok=false, phase=integrity. |
| CPU hog | LOCAL GAP | `limits.cpuMs=50` is not enforced locally. No response, `/health` hung, and the parent's timer can't fire (same thread). Killed with SIGKILL; the main server was unaffected. |

Probes also showed:

- With no pending I/O, a hang is cancelled by workerd's hang detection ("…code had hung…").
- There is no memory cap locally: 1 GB allocated without error, versus 128 MB in production.
- The production cap of 4 concurrent Dynamic Workers per request is not applied locally: 8 ran at once.

## 3. Latency (local; 20 evaluations per series; ms p50/p95)

Repo: 10 source files plus 5 test files, 50 tests.

| series | load | run | eval | client rtt | batch wall |
| --- | --- | --- | --- | --- | --- |
| cold load(), seq | 6/11 | 6/10 | 13/21 | 19/29 | 429 |
| cold get(new id), seq | 6/8 | 5/6 | 11/14 | 16/20 | 331 |
| warm get(same id), seq | 0/1 | 1/2 | 1/2 | 6.3/9.9 | 138 |
| cold load(), 20 concurrent | 116/118 | 83/83 | 199/201 | 318/320 | 321 |
| warm get, 20 concurrent | 3/4 | 12/12 | 15/17 | 95/97 | 100 |
| cold load() + 991 KB unused | 40/62 | 5/5 | 45/66 | 58/93 | 1319 |

Local workerd is single-threaded, so concurrent evaluations queue (about 16 ms each across the batch). Load time grows with total source size because every module is parsed at startup.

## 4. Verified locally vs. needs production verification

- **Verified locally:** `load`/`get`, module resolution, egress block, env isolation, async timeouts, aborting on the deadline.
- **Verify in production:**
  - `limits.cpuMs`: the error text, that the parent survives, and partial-result loss.
  - Memory limit behaviour.
  - Whether a 5th concurrent Dynamic Worker queues or throws.
  - Edge cold-start cost of `load` vs `get`.
  - Startup CPU billing.
  - Per-test ms: `Date.now()` doesn't advance during execution in production, so sync tests read 0.
  - Tail Workers for logs.
  - Re-run the tamper attack once deployed.

## 5. Limits and pricing (docs read 2026-10-03)

- https://developers.cloudflare.com/dynamic-workers/pricing/
  - Paid plan only.
  - Creation: 1,000 unique Dynamic Workers per month included, then $0.002 per Dynamic Worker per day. Unique means ID + code. Billed since 2026-05-26.
  - Requests: 10M per month included, then $0.30 per million.
  - CPU: 30M ms per month included, then $0.02 per million ms. Startup CPU is billed.
  - `load()` without a stable ID bills every load as a new Dynamic Worker; use `get()` with a stable ID.
- https://developers.cloudflare.com/dynamic-workers/platform/limits/ : 4 in-flight Dynamic Workers per request, 10 per Durable Object.
- https://developers.cloudflare.com/dynamic-workers/usage/limits/ : `limits {cpuMs, subRequests}` in WorkerCode or `getEntrypoint`; the lower value wins; hitting one throws immediately.
- https://developers.cloudflare.com/dynamic-workers/usage/egress-control/ : `globalOutbound: null`, or a gateway entrypoint.
- https://developers.cloudflare.com/dynamic-workers/usage/observability/ : Tail Workers.
- https://developers.cloudflare.com/workers/platform/limits/ : 128 MB per isolate; 1 s startup CPU; CPU default 30 s, up to 5 min; 64 MiB uncompressed size.
- https://developers.cloudflare.com/workers/reference/security-model/ : `Date.now()` is frozen during execution.

Cost estimate (assumes ~10 ms CPU and 2 Dynamic Worker requests per evaluation):

- At 100k distinct attempts per day, creations cost about $200 per day.
- CPU and requests stay within the included amounts.
- So: dedupe with content-hash ids, use `get()` for reruns, and add pre-filters.

## 6. Gotchas

1. Module names are repo paths: relative and absolute imports resolve by path. Names that don't end in `.js` need typed module objects. Bare npm imports fail, so bundle dependencies first.
2. `"holdout:test"` resolves relative to the importer, hence a re-export file per test directory.
3. Everything is parsed at startup: one syntax error fails the run. Prune to the import graph.
4. `get(id)` caching is keyed by id only: stale code runs if the id is reused. Warm isolates are not hermetic, and runs within one isolate are serialized.
5. Import time counts as global scope: no timers, I/O or random values. Top-level await must settle.
6. CPU hogs are stopped only by the runtime limit. Local runs need disposable processes and a watchdog. A kill loses partial results; consider one invocation per test file.
7. Trusted tests override attempt files. `__holdout/` and any path with `:` are reserved. Never show hidden test names, messages or logs to agents. Stack traces reveal hidden paths.
8. Same-isolate tamper defenses are best-effort. Treat `phase: "integrity"` as disqualifying. For adversarial tasks consider RPC mode with a separate trusted test isolate.
9. Secrets in the Dynamic Worker's `env` are mirrored to `process.env` under nodejs_compat.
10. Concurrency cap: 4 per request, 10 per Durable Object.
11. Tooling:
    - Set `CLOUDFLARE_CF_FETCH_ENABLED=false`, `WRANGLER_SEND_METRICS=false` and `DO_NOT_TRACK=1`.
    - wrangler leaves zombie workerd processes; `scripts/reap.py` reaps them.
    - `cf dev` ignores `--port`.
    - Miniflare 5 needs `convertV4MiniflareOptions` for v4-style options.
    - `.js` files are always treated as ESM.

## 7. Process notes

- The first probes may have tried miniflare's `cf.json` download before it was disabled; the proxy has no record of a request to Cloudflare.
- `cf dev` briefly listened on 5173 before the port was pinned in `vite.config.ts`.
- No processes were left after any run.
