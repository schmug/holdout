# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1721-a53c

Started 2026-10-03T17:21:10.796Z, 333 s in total. Namespace `default`, repos `ngit-run-261003t1721-a53c-*`. Nothing was deployed.

## Result

- Scenario checks: 83/83
- Adapter conformance against the real binding: 18/18 steps, 3 with findings
  - finding `git.revokedToken`: 403 after 57 ms
  - finding `fork.ready`: usable 3157 ms after fork() started; 0 FORK_IN_PROGRESS answer(s); fork refs: refs/heads/live refs/heads/side refs/notes/evidence
  - finding `delete`: fork: true; repo: true; again: true; NOT_FOUND after 460 ms
- Cleanup: 35 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | 3249 ms / 4231 ms (n=27) | 14 ms / 37 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | 714 ms / 1194 ms (n=27) | 14 ms / 65 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | 712 ms / 1192 ms (n=27) | 12 ms / 43 ms | one info/refs request from the Worker |
| evaluation incl. fetch | 839 ms / 1049 ms (n=27) | 70 ms / 163 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | 12 ms / 16 ms (n=27) | 14 ms / 28 ms | local in both runs |
| win -> live (landing) | 453 ms / 925 ms (n=19) | 112 ms / 298 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | 8634 ms / 21.5 s (n=17) | 937 ms / 3574 ms |  |
| time to verified | 13.8 s / 25.7 s (n=16) | 2123 ms / 5668 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | 1994 ms / 1994 ms (n=1) | 174 ms / 174 ms |  |
| revoke -> push refused (401) | 1823 ms | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | 13.9 s | 1241 ms | poll interval: 15000 ms here |

Conformance measurements: tokenShape 68 chars: art_v2_x_<40 hex>?<7 alnum>=<10 digits>, createTokenTtlSec 86399, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 57, revokedTokenStatus 403, forkCallMs 2664, forkReadyMs 3157, forkInProgressAnswers 0, forkRefs refs/heads/live refs/heads/side refs/notes/evidence, forkCopiesNotes true, forkCopiesOtherBranches true, listCarriesRemote true, listStatusField ready, deleteTwiceReturns true, deleteVisibleMs 460

## Artifacts operations

- Estimated before the run: 1356 (hard cap 1900; the Worker's own cap 1867).
- Metered by the Worker: 895 (856 before cleanup): agent:git (estimated per claim) 145, binding:create 9, binding:createToken 67, binding:delete 40, binding:fork 30, binding:get 164, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 32, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 100, git:info-refs 176, git:receive-pack 94, git:upload-pack 28.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
