# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1700-bfc4

Started 2026-10-03T17:00:07.435Z, 1088 s in total. Namespace `default`, repos `ngit-run-261003t1700-bfc4-*`. Nothing was deployed.

## Result

- Scenario checks: 67/80
  - FAILED: revoked principal: push with its token gets 401: fatal: unable to access 'https://<account-id>.artifacts.cloudflare.net/git/default/ngit-run-261003t1700-bfc4-crl--att_6ac364_1.git/': The requested URL returned error: 403 (refused null ms after the revoke)
  - FAILED: int-loyalty (B1): landed-merge, winner agent:alice: status needs-replan, winner null, round 1
  - FAILED: int-loyalty: landed by a clean merge: 0 land.live
  - FAILED: int-splitprop (B6): landed-merge, winner agent:dave: status needs-replan, winner null, round 1
  - FAILED: int-splitprop: landed by a clean merge: 0 land.live
  - FAILED: int-splitprop: budget-adaptive (first claimer agent:sloppy-sam rejected, slots widened to 2): first agent:sloppy-sam cancelled; slots 1/1
  - FAILED: int-card-fee (B8): landed-after-review, winner agent:dave: status awaiting-review, winner agent:dave, round 1
  - FAILED: int-percent (B8): rejected-then-reraced, winner agent:erin: status verified, winner agent:gamer-gus, round 1
  - FAILED: verified exports everything the scenario expects: src/money.js#splitProportionally, src/discounts.js#loyaltyDiscount, src/payments.js#cardFee
  - FAILED: review queue: gate cards exist only for the B8 changes, each decided by the human: int-card-fee: pending by null
  - FAILED: "diffs read by humans" counts real reviews (one approval, one rejection): humanReviews 0 (approved 0, rejected 0) of 20 judged
  - FAILED: int-percent: rejected -> re-opened with the reviewer's feedback (agent:gamer-gus excluded) -> re-won by agent:erin, landed with no human: round 1, excluded ; agents see: ""
  - FAILED: int-card-fee: approved -> landed through the normal pipeline; the commit records the human (Reviewed-By) and the judgement that asked for one: commit undefined: Review-Gate: undefined; Reviewed-By: undefined
- Adapter conformance against the real binding: 18/18 steps, 3 with findings
  - finding `git.revokedToken`: 403 after 54 ms
  - finding `fork.ready`: usable 2513 ms after fork() started; 0 FORK_IN_PROGRESS answer(s); fork refs: refs/heads/live refs/heads/side refs/notes/evidence
  - finding `delete`: fork: true; repo: true; again: true; NOT_FOUND after 532 ms
- Cleanup: 33 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | 2768 ms / 3810 ms (n=23) | 18 ms / 55 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | 662 ms / 879 ms (n=23) | 22 ms / 76 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | 661 ms / 878 ms (n=23) | 20 ms / 73 ms | one info/refs request from the Worker |
| evaluation incl. fetch | 860 ms / 1236 ms (n=24) | 123 ms / 317 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | 11 ms / 15 ms (n=24) | 23 ms / 31 ms | local in both runs |
| win -> live (landing) | 453 ms / 628 ms (n=16) | 185 ms / 552 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | 7404 ms / 20.6 s (n=14) | 1250 ms / 4657 ms |  |
| time to verified | 10.9 s / 24.8 s (n=13) | 2627 ms / 6952 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | 1332 ms / 1332 ms (n=1) | 403 ms / 403 ms |  |
| revoke -> push refused (401) | — | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | 13.8 s | 1370 ms | poll interval: 15000 ms here |

Conformance measurements: tokenShape 68 chars: art_v2_x_<40 hex>?<7 alnum>=<10 digits>, createTokenTtlSec 86398, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 54, revokedTokenStatus 403, forkCallMs 1757, forkReadyMs 2513, forkInProgressAnswers 0, forkRefs refs/heads/live refs/heads/side refs/notes/evidence, forkCopiesNotes true, forkCopiesOtherBranches true, listCarriesRemote true, listStatusField ready, deleteTwiceReturns true, deleteVisibleMs 532

## Artifacts operations

- Estimated before the run: 1362 (hard cap 1900; the Worker's own cap 1867).
- Metered by the Worker: 836 (799 before cleanup): agent:git (estimated per claim) 135, binding:create 9, binding:createToken 62, binding:delete 38, binding:fork 28, binding:get 151, binding:info 1, binding:list 3, binding:listTokens 1, binding:log 30, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 92, git:info-refs 166, git:receive-pack 85, git:upload-pack 30.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
