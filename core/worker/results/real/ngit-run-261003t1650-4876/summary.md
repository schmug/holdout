# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1650-4876

Started 2026-10-03T16:50:17.503Z, 551 s in total. Namespace `default`, repos `ngit-run-261003t1650-4876-*`. Nothing was deployed.

## Result

- Scenario checks: 1/2
  - FAILED: e2e completed without errors: POST /intents -> 500: Error: Network connection lost.
    at async Object.fetch (file://~/Projects/ngit/spikes/.claude/worktrees/real-artifacts-baseline-73cafa/core/worker/node_modules/miniflare/dist/src/workers/
- Adapter conformance against the real binding: 12/18 steps, 2 with findings
  - FAILED `create.duplicate`: expected ALREADY_EXISTS, got a non-Artifacts error: ArtifactsError: repo already exists: ngit-run-261003t1650-4876-conf
  - FAILED `create.invalidName`: expected INVALID_REPO_NAME, got a non-Artifacts error: ArtifactsError: Invalid repo name.
  - FAILED `get.missing`: expected NOT_FOUND, got a non-Artifacts error: ArtifactsError: Repository not found: ngit-run-261003t1650-4876-conf-missing.
  - FAILED `createToken`: expected INVALID_TTL, got a non-Artifacts error: ArtifactsError: Invalid TTL 59: must be between 60 and 31536000 seconds.
  - FAILED `revokeToken`: expected INVALID_INPUT, got a non-Artifacts error: ArtifactsError: Invalid tokenOrId: must be a token id or artifact token.
  - finding `git.revokedToken`: 403 after 66 ms
  - finding `fork.ready`: usable 3143 ms after fork() started; 0 FORK_IN_PROGRESS answer(s); fork refs: refs/heads/live refs/heads/side refs/notes/evidence
  - FAILED `delete`: ArtifactsError: Repository not found: ngit-run-261003t1650-4876-conf.
- Cleanup: 14 repos deleted, 0 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
- Credential audit: clean

## Timings: real vs emulator (p50 / p95)

| | real Artifacts | emulator (receipts mode) | notes |
|---|---|---|---|
| fork usable at claim | — / — (n=0) | 18 ms / 55 ms | fork() + waiting out FORK_IN_PROGRESS; 0 in-progress answers in total |
| push -> verified receipt | — / — (n=0) | 22 ms / 76 ms | agent push done -> ls-refs on the fork confirms the commit |
| receipt check (ls-refs) | — / — (n=0) | 20 ms / 73 ms | one info/refs request from the Worker |
| evaluation incl. fetch | — / — (n=0) | 123 ms / 317 ms | fetch the attempt + run every test in a Dynamic Worker |
| evaluation (Dynamic Worker only) | — / — (n=0) | 23 ms / 31 ms | local in both runs |
| win -> live (landing) | — / — (n=0) | 185 ms / 552 ms | merge, scoped checks, CAS push, evidence note |
| time to live (from intent) | — / — (n=0) | 1250 ms / 4657 ms |  |
| time to verified | — / — (n=0) | 2627 ms / 6952 ms | paced run: 4 s batch timer (the emulator baseline uses 2 s) |
| revoke -> clean verified | — / — (n=0) | 403 ms / 403 ms |  |
| revoke -> push refused (401) | — | immediate | token revocation lag as an agent sees it |
| fallback poll found an unreported push | — | 1370 ms | poll interval: 15000 ms here |

Conformance measurements: tokenShape 68 chars: art_v2_x_<40 hex>?<7 alnum>=<10 digits>, createTokenTtlSec 86400, tokenIdFormat 16 [0-9a-z], revokeByIdTries 1, revokeTwiceReturns true, revocationLagMs 66, revokedTokenStatus 403, forkCallMs 2467, forkReadyMs 3143, forkInProgressAnswers 0, forkRefs refs/heads/live refs/heads/side refs/notes/evidence, forkCopiesNotes true, forkCopiesOtherBranches true, listCarriesRemote true, listStatusField ready, deleteTwiceReturns false

## Artifacts operations

- Estimated before the run: 1362 (hard cap 1900; the Worker's own cap 1867).
- Metered by the Worker: 1613 (1596 before cleanup): agent:git (estimated per claim) 75, binding:create 5, binding:createToken 190, binding:delete 5, binding:fork 16, binding:get 233, binding:info 1, binding:list 2, binding:listTokens 1, binding:log 16, binding:readCommit 2, binding:readFile 2, binding:readTree 1, binding:revokeToken 43, git:info-refs 834, git:receive-pack 21, git:upload-pack 166.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
