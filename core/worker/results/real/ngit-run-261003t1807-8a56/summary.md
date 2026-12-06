# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1807-8a56

Started 2026-10-03T18:07:46.235Z, 25 s in total. Namespace `default`, repos `ngit-run-261003t1807-8a56-*`. Nothing was deployed.

## Result

- Scenario checks: not run
- Adapter conformance against the real binding: 19/19 steps, 4 with findings
  - finding `git.revokedToken`: 403 after 59 ms
  - finding `fork.ready`: usable 2284 ms after fork() started; 0 FORK_IN_PROGRESS answer(s); fork refs: refs/heads/live refs/heads/side refs/notes/evidence
  - finding `fork.strip`: strip ok (refs/heads/live); want deleted id: served a 280-byte pack; re-point ref at it: accepted (now advertised)
  - finding `delete`: fork: true; repo: true; again: true; NOT_FOUND after 311 ms
- Cleanup: 0 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | — / — (n=0) | 14 ms / 37 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | — / — (n=0) | 14 ms / 65 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | — / — (n=0) | 12 ms / 43 ms | one info/refs request from the Worker |
| evaluation incl. fetch | — / — (n=0) | 70 ms / 163 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | — / — (n=0) | 14 ms / 28 ms | local in both runs |
| win -> live (landing) | — / — (n=0) | 112 ms / 298 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | — / — (n=0) | 937 ms / 3574 ms |  |
| time to verified | — / — (n=0) | 2123 ms / 5668 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | — / — (n=0) | 174 ms / 174 ms |  |
| revoke -> push refused (401) | — | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | — | 1241 ms | poll interval: ? ms here |

Conformance measurements: tokenShape 68 chars: art_v2_x_<40 hex>?<7 alnum>=<10 digits>, createTokenTtlSec 86398, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 59, revokedTokenStatus 403, forkCallMs 1787, forkReadyMs 2284, forkInProgressAnswers 0, forkRefs refs/heads/live refs/heads/side refs/notes/evidence, forkCopiesNotes true, forkCopiesOtherBranches true, forkRefsAfterStrip refs/heads/live, stripWantDeletedOid served a 280-byte pack, stripRetipDeletedOid accepted, stripRetipVisible true, stripHidesNotes false, listCarriesRemote true, listStatusField ready, deleteTwiceReturns true, deleteVisibleMs 311

## Artifacts operations

- Estimated before the run: 1356 (hard cap 1900; the Worker's own cap 1867).
- Metered by the Worker: 50 (46 before cleanup): binding:create 3, binding:createToken 4, binding:delete 5, binding:fork 1, binding:get 5, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 3, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 7, git:info-refs 8, git:receive-pack 3, git:upload-pack 1.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
