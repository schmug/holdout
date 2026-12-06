# eval-loader: judging attempts inside Dynamic Workers

Spike for Holdout. Can an agent's attempt be judged in milliseconds by running its JavaScript plus test
files, including hidden tests the agent never sees, inside a Cloudflare Dynamic Worker (Worker Loader
binding) with no network access?

Locally, yes. The evaluator runs on `wrangler dev` (and on `cf dev`). It catches the buggy and the
test-gaming attempts with hidden tests, and one evaluation of a 10-file, 50-test repo takes about 11 ms
cold and 1 to 2 ms warm. There is one local gap: a synchronous CPU hog is not stopped locally, because
`limits.cpuMs` is accepted but not enforced by local workerd.

The measured numbers from the last run are in `results/demo-output.txt`, `results/demo-results.json`
and `results/probes-output.txt`. The analysis (limits, pricing, gotchas) goes in `FINDINGS.md`.

## Run it

```sh
npm install          # node >= 22, python3 (used by the process reaper)
npm run demo         # start the server on :8800, run every check, print tables, stop everything
npm run probes       # small single-question probes of Worker Loader behaviour (miniflare, no ports)
npm run dev          # just the server: wrangler dev on http://127.0.0.1:8800
npm run typecheck
```

`npm run demo` writes `results/demo-output.txt` and `results/demo-results.json`, and
exits non-zero if any check FAILs. It uses ports 8800 and 8808 (inspector) for the main server, plus
8801 and 8809 for a throwaway server that the CPU-hog check wedges and then kills. Every process it
starts is stopped. `scripts/reap.py` adopts and reaps the workerd children that `wrangler dev` leaves
behind, which would otherwise linger as zombies in this sandbox.

The scripts keep everything offline. They set `WRANGLER_SEND_METRICS=false`, `CF_SEND_TELEMETRY=false`,
`DO_NOT_TRACK=1` and `CLOUDFLARE_CF_FETCH_ENABLED=false`. Without the last one, miniflare tries to
download `https://workers.cloudflare.com/cf.json` at startup.

### Versions verified

| Toolchain | Versions | Worker Loader locally |
| --- | --- | --- |
| wrangler dev (used by the demo) | wrangler 4.147.0, miniflare 5.20261001.0-alpha, workerd 1.20261001.1 (2026-10-01) | works |
| miniflare API (used by the probes) | miniflare 5.20261001.0-alpha, through `convertV4MiniflareOptions({ workerLoaders: { LOADER: {} } })` | works |
| cf CLI (`probes/cf-dev`) | cf 1.0.0-beta.10, @cloudflare/vite-plugin 2.0.0-beta.sha-52b0dc0e9, vite 8.3.2 (miniflare 5.20260930.0-alpha) | works with `bindings.workerLoader()` in `cloudflare.config.ts` |

All three ran on Node 22.22.0. `@cloudflare/vitest-pool-workers` was not tried.

## Layout

```
src/evaluator.ts     evaluate(loader, input) / evaluateMany(): the reusable module for holdout's core
src/harness.ts       test harness injected into the Dynamic Worker (test(), assert, runner)
src/index.ts         Worker: POST /evaluate, POST /evaluate-many, GET /health
wrangler.jsonc       worker_loaders: [{ binding: "LOADER" }] (+ a fake SECRET_TOKEN for the isolation check)
sample/              repo tests (visible + hidden), attempts (correct, buggy, gaming), attacks/*
scripts/demo.mjs     the demo (scripts/lib/*: server control, bench repo, tables)
scripts/reap.py      subreaper wrapper so no zombie workerd processes are left behind
probes/*.mjs         single-question probes; probes/cf-dev is the cf CLI / Vite plugin variant
results/             output of the last demo and probe runs
```

## Evaluator API

```ts
import { evaluate, evaluateMany } from "./src/evaluator";

const result = await evaluate(env.LOADER, {
  files,              // the attempt's tree: { "src/math.js": "...", ... } (.js/.mjs/.cjs/.json become modules)
  tests,              // trusted visible tests: { "test/math.test.js": "..." } (they override attempt files)
  hiddenTests,        // trusted hidden tests, reported separately
  timeoutMs: 10_000,  // wall-clock budget for the whole evaluation (parent side)
  testTimeoutMs: 2000,// budget per async test and per test-file import (inside the isolate)
  cpuMs: 2000,        // getEntrypoint limits.cpuMs: enforced in production, NOT locally
  cache: false,       // false: LOADER.load() (fresh isolate); true: LOADER.get(<content hash>); "id": LOADER.get("id")
  expect,             // optional manifest of "file::name" ids; tests that never ran count as failed
  redactHidden: false,// true for agent-facing feedback: hidden names and messages become placeholders
  includeTests: false,// per-test list with timings
});
// => { ok, total, passed, failed, failures: [{ file, name, message, hidden, ms }],
//      durationMs, loadMs, runMs, error?, phase?, visible: {total,passed,failed}, hidden: {...},
//      files, missing?, diagnostics?, integrity?, suspicious?, cache, harness, warnings? }
```

- `ok` is true only when the evaluation completed, at least one test ran, nothing failed and the
  integrity checks passed.
- `error` and `phase` describe infrastructure-level outcomes: `input` (bad request), `load` (the Dynamic
  Worker failed to start, e.g. a syntax error in any module), `run`, `timeout` (the `timeoutMs` deadline),
  and `integrity` (attempt code tried to register tests, or the assertion canaries failed).
- `loadMs` is isolate creation plus module parse plus harness start, measured with a `/__ping` request.
  `runMs` covers importing the test files (which import the attempt) and running every test.
- `evaluateMany(loader, inputs, { concurrency = 4 })` exists because production allows only 4 Dynamic
  Workers in flight per Worker request (10 per Durable Object).

HTTP: `POST /evaluate` takes the same JSON and returns the result (400 for `phase: "input"`).
`POST /evaluate-many` takes `{ jobs, concurrency? }`.

### Writing tests

```js
import { test, assert } from "holdout:test";      // resolved by per-directory shims the evaluator injects
import { add } from "../src/math.js";          // module names are repo paths; relative imports just work

test("adds", () => assert.equal(add(2, 3), 5));
test("async + diagnostics", async (t) => {
  t.diagnostic("shows up in result.diagnostics");
  await assert.rejects(async () => { throw new RangeError("x"); }, RangeError);
});
```

`assert` provides ok, equal/strictEqual, notEqual, deepEqual/deepStrictEqual, notDeepEqual, throws,
rejects, match and fail. Messages are bounded: values are truncated and each message is capped at 500
characters.
