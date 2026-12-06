# ngit on the EMULATOR (dry run: numbers are NOT real): ngit-run-261003t1311-7b1a

Started 2026-10-03T13:11:07.453Z, 57 s in total. Namespace `ngit`, repos `ngit-run-261003t1311-7b1a-*`. Nothing was deployed.

## Result

- Scenario checks: 60/60
- Adapter conformance against the emulator: 18/18 steps
- Cleanup: 29 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | this run | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | 114 ms / 182 ms (n=21) | 161 ms / 255 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | 40 ms / 105 ms (n=21) | 41 ms / 162 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | 24 ms / 68 ms (n=21) | 25 ms / 132 ms | one info/refs request from the Worker |
| evaluation incl. fetch | 139 ms / 255 ms (n=21) | 141 ms / 269 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | 31 ms / 61 ms (n=21) | 32 ms / 50 ms | local in both runs |
| win -> live (landing) | 147 ms / 414 ms (n=14) | 161 ms / 782 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | 1963 ms / 3844 ms (n=12) | 2129 ms / 4303 ms |  |
| time to verified | 5146 ms / 10.1 s (n=12) | 3247 ms / 6351 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | 253 ms / 253 ms (n=1) | 284 ms / 284 ms |  |
| revoke -> push refused (401) | 69 ms | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | 3169 ms | 1217 ms | poll interval: 3000 ms here |

Conformance measurements: createTokenTtlSec 86400, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 5, revokedTokenStatus 401, forkCallMs 42, forkReadyMs 47, forkInProgressAnswers 0, forkRefs refs/heads/live, forkCopiesNotes false, forkCopiesOtherBranches false, deleteTwiceReturns false, deleteVisibleMs 5

## Artifacts operations

- Estimated before the run: 1169 (hard cap 1600; the Worker's own cap 1567).
- Metered by the Worker: 796 (763 before cleanup): agent:git (estimated per claim) 115, binding:create 9, binding:createToken 74, binding:delete 34, binding:fork 24, binding:get 153, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 26, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 82, git:info-refs 156, git:receive-pack 72, git:upload-pack 41.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
