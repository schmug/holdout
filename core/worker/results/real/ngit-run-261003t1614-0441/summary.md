# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1614-0441

Started 2026-10-03T16:14:11.177Z, 511 s in total. Namespace `default`, repos `ngit-run-261003t1614-0441-*`. Nothing was deployed.

## Result

- Scenario checks: 1/2
  - FAILED: e2e completed without errors: POST /intents -> 500: GET https://<account-id>.artifacts.cloudflare.net/git/default/ngit-run-261003t1614-0441-shop--oracle.git/info/refs?service=git-upload-pack failed: Artifacts operation budget exhausted (1590/1767, 177 kept for cleanup): refusing git:info-refs
- Adapter conformance against the real binding: skipped
- Cleanup: 69 repos deleted, 3 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | — / — (n=0) | 41 ms / 110 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | — / — (n=0) | 35 ms / 123 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | — / — (n=0) | 28 ms / 88 ms | one info/refs request from the Worker |
| evaluation incl. fetch | — / — (n=0) | 150 ms / 329 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | — / — (n=0) | 32 ms / 52 ms | local in both runs |
| win -> live (landing) | — / — (n=0) | 103 ms / 265 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | — / — (n=0) | 1688 ms / 4439 ms |  |
| time to verified | — / — (n=0) | 3893 ms / 5843 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | — / — (n=0) | 267 ms / 267 ms |  |
| revoke -> push refused (401) | — | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | — | 1442 ms | poll interval: 15000 ms here |

## Artifacts operations

- Estimated before the run: 1262 (hard cap 1800; the Worker's own cap 1767).
- Metered by the Worker: 1668 (1593 before cleanup): agent:git (estimated per claim) 340, binding:create 3, binding:createToken 133, binding:delete 75, binding:fork 67, binding:get 334, binding:list 2, binding:log 66, binding:revokeToken 199, git:info-refs 380, git:receive-pack 5, git:upload-pack 64; refused by the cap: {"agent:git (estimated per claim)":43,"binding:fork":1,"binding:get":21,"binding:log":1,"git:info-refs":1}.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
