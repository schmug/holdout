# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1818-0083

Started 2026-10-03T18:18:31.681Z, 331 s in total. Namespace `default`, repos `ngit-run-261003t1818-0083-*`. Nothing was deployed.

## Result

- Scenario checks: 85/85
- Adapter conformance against the real binding: 19/19 steps, 3 with findings
  - finding `git.revokedToken`: 403 after 66 ms
  - finding `fork.ready`: usable 2697 ms after fork() started; 0 FORK_IN_PROGRESS answer(s); fork refs: refs/heads/live refs/heads/side refs/notes/evidence
  - finding `fork.strip`: strip ok (refs/heads/live); want deleted id: served a 280-byte pack; re-point ref at it: accepted (now advertised)
- Cleanup: 35 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | 3666 ms / 3972 ms (n=27) | 63 ms / 230 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | 763 ms / 992 ms (n=27) | 24 ms / 66 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | 761 ms / 991 ms (n=27) | 21 ms / 63 ms | one info/refs request from the Worker |
| evaluation incl. fetch | 843 ms / 1183 ms (n=27) | 108 ms / 1581 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | 13 ms / 17 ms (n=27) | 22 ms / 275 ms | local in both runs |
| win -> live (landing) | 423 ms / 654 ms (n=19) | 181 ms / 989 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | 8401 ms / 22.6 s (n=17) | 1328 ms / 3839 ms |  |
| time to verified | 13.7 s / 26.8 s (n=16) | 3171 ms / 7007 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | 2088 ms / 2088 ms (n=1) | 239 ms / 239 ms |  |
| revoke -> push refused (401) | 1510 ms | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | 13.8 s | 1315 ms | poll interval: 15000 ms here |

Conformance measurements: tokenShape 68 chars: art_v2_x_<40 hex>?<7 alnum>=<10 digits>, createTokenTtlSec 86399, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 66, revokedTokenStatus 403, forkCallMs 2070, forkReadyMs 2697, forkInProgressAnswers 0, forkRefs refs/heads/live refs/heads/side refs/notes/evidence, forkCopiesNotes true, forkCopiesOtherBranches true, forkRefsAfterStrip refs/heads/live, stripWantDeletedOid served a 280-byte pack, stripRetipDeletedOid accepted, stripRetipVisible true, stripHidesNotes false, listCarriesRemote true, listStatusField ready, deleteTwiceReturns false, deleteVisibleMs 731

## Artifacts operations

- Estimated before the run: 1470 (hard cap 2000; the Worker's own cap 1967).
- Metered by the Worker: 995 (956 before cleanup): agent:git (estimated per claim) 145, binding:create 9, binding:createToken 69, binding:delete 40, binding:fork 30, binding:get 165, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 32, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 102, git:info-refs 239, git:receive-pack 125, git:upload-pack 29.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
