# ngit on REAL Cloudflare Artifacts: ngit-run-261003t1647-6682

Started 2026-10-03T16:47:34.732Z, 17 s in total. Namespace `default`, repos `ngit-run-261003t1647-6682-*`. Nothing was deployed.

**Stopped early:** create() failed against Artifacts: the binding or the account is not usable (details above); cleanup still runs

## Result

- Scenario checks: not run
- Adapter conformance against the real binding: skipped
- Cleanup: 0 repos deleted, 2 already gone, 0 failed, 0 still listed right after; 0 open tokens revoked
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
| fallback poll found an unreported push | — | 1370 ms | poll interval: ? ms here |

## Artifacts operations

- Estimated before the run: 1362 (hard cap 1900; the Worker's own cap 1867).
- Metered by the Worker: 9 (5 before cleanup): binding:create 1, binding:delete 5, binding:get 1, binding:list 2.
- Outside the Worker (audit clones, revoked-token pushes, cf CLI): about 33 at most.
- Check the real count later with the GraphQL dataset `artifactsEventsAdaptiveGroups` (docs: artifacts/observability/metrics).

Files: `e2e` report and transcript in this folder; `logs/` holds the wrangler log and the run ledger (gitignored).
