# ngit on the EMULATOR (dry run: numbers are NOT real): ngit-run-261003t1405-983c

Started 2026-10-03T14:05:01.128Z, 88 s in total. Namespace `ngit`, repos `ngit-run-261003t1405-983c-*`. Nothing was deployed.

## Result

- Scenario checks: 83/83
- Adapter conformance against the emulator: 18/18 steps
- Cleanup: 36 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | this run | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | 128 ms / 202 ms (n=28) | 115 ms / 189 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | 37 ms / 129 ms (n=28) | 36 ms / 170 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | 21 ms / 124 ms (n=28) | 25 ms / 156 ms | one info/refs request from the Worker |
| evaluation incl. fetch | 144 ms / 263 ms (n=28) | 123 ms / 296 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | 29 ms / 42 ms (n=28) | 33 ms / 42 ms | local in both runs |
| win -> live (landing) | 165 ms / 258 ms (n=19) | 173 ms / 809 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | 1543 ms / 6131 ms (n=17) | 1863 ms / 4493 ms |  |
| time to verified | 5171 ms / 10.4 s (n=16) | 3918 ms / 6450 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | 345 ms / 345 ms (n=1) | 299 ms / 299 ms |  |
| revoke -> push refused (401) | 142 ms | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | 3192 ms | 1461 ms | poll interval: 3000 ms here |

Conformance measurements: createTokenTtlSec 86400, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 6, revokedTokenStatus 401, forkCallMs 41, forkReadyMs 47, forkInProgressAnswers 0, forkRefs refs/heads/live, forkCopiesNotes false, forkCopiesOtherBranches false, deleteTwiceReturns false, deleteVisibleMs 5

## Artifacts operations

- Estimated before the run: 1445 (hard cap 2000; the Worker's own cap 1967).
- Metered by the Worker: 1017 (975 before cleanup): agent:git (estimated per claim) 150, binding:create 9, binding:createToken 95, binding:delete 41, binding:fork 31, binding:get 195, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 33, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 103, git:info-refs 203, git:receive-pack 92, git:upload-pack 55.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
