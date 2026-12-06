# core: the end-to-end prototype of Holdout

The whole loop, offline: intents raced by agents in Artifacts forks, judged in Dynamic Workers against
hidden holdouts in a sealed isolate, gated by a decision judge that decides which diffs a human must
read, landed on a two-speed trunk that also enforces every landed intent's tests, re-derived instead
of hand-merged, traced with provenance, and revocable. `DESIGN.md` is the contract between the
packages.

| package | what | check |
|---|---|---|
| `git/` | `GitEngine`: isomorphic-git over an in-memory fs, running in Node and workerd. Fetch, 3-way tree merge, cherry-pick, revert, compare-and-swap push, git notes, blame. Artifacts has no server-side merge, so the integrator needs this. | `npm test` (51), `npm run smoke:workerd` |
| `recipes/` | The `holdout:edit` codemod helper, recipe runners (Node for agents, a Dynamic Worker for replays) and `performAttempt()` for scripted agents. | `npm test` (28), `npm run test:workerd` (20) |
| `scenario/` | A 13-module storefront library, 18 intents with visible and hidden tests (beats B1-B9 and LLM), recipe variants per agent behaviour, 9 agents, `expected.json`, the review policy (`review.json`), and the 9-intent adversarial act. | `npm run validate:fast` (55 pass + 1 warning: the skipped workerd cross-check) |
| `worker/` | The control plane Worker: IntentDO, TrunkDO, LedgerDO, RadarDO, split evaluation, review gate, landing, contracts, revocation, the Artifacts adapter, dashboard, agent swarm, end-to-end tests. | `npm run e2e` (102 checks; 103 with `--events=receipts`), `npm test` (55), `npm run itest`, `npm run qtest` |

## Run the demo

```sh
cd core/git && npm install
cd ../recipes && npm install
cd ../scenario && npm install
cd ../worker && npm install
npm run e2e                          # ~51 s; writes results/e2e-report.json, a transcript and screenshots
npm run e2e -- --events=receipts     # no push events: agent receipts + fallback poll (writes e2e-receipts-*)
npm run demo                         # paced, with captions; open http://127.0.0.1:8788/?project=shop ; Ctrl-C stops it
npm run record                       # films the paced demo (~2 min) to results/video/*.mp4 (needs Playwright + ffmpeg)
npm run demo:real -- --plan-only     # on your Mac: the real-Artifacts run's operation budget (touches nothing)
npm run demo:real                    # on your Mac: the paced demo against real Artifacts (5-10 min, cleans up)
npm run scale -- --quick             # the synthetic scale run (N=60, K=10 and 30, ~50 s; worker/docs/scale.md)
```

Offline, the emulator (`../emulator`) stands in for Artifacts on 127.0.0.1:8820 and
`wrangler dev --local` runs the Worker on 127.0.0.1:8788. Nothing contacts Cloudflare. `demo:real`
keeps the Worker, its Durable Objects and Dynamic Workers local and binds only Artifacts remotely
(`worker/docs/real-artifacts.md`); it has passed a dry run on the emulator, not yet a real run.

Results and numbers: `worker/RESULTS.md`. API, Cloudflare mapping and security model:
`worker/README.md`. Deploy steps (documentation only): `worker/DEPLOY.md`.
