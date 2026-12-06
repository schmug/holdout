# Holdout: spikes and core prototype

Spikes (2026-10-03) that de-risk Holdout's core bets, and the end-to-end prototype built on them: an agent-first git platform on Cloudflare Workers and Artifacts where agents land evidence, not diffs, and any landing can be revoked. Start with **SPIKES.md** for the answers and **REVIEW.md** for the independent review.

Everything here ran offline: Claude's sandbox can't reach Cloudflare, so the Artifacts parts run against a local emulator that mirrors the real API. Two pieces are meant to run against real Artifacts, on your Mac: `core/worker` `npm run demo:real` (the prototype's paced demo, with an operation budget and cleanup) and `probes/real-artifacts/` (platform measurements). Neither has been run against Cloudflare yet.

| Dir | Question it answers |
| --- | --- |
| `emulator/` | Can we run the whole loop offline? Local Artifacts stand-in: git smart HTTP, control plane, push events. |
| `eval-loader/` | Can attempts be judged in milliseconds, inside Dynamic Workers, against hidden tests? |
| `rederive-exp/` | How often does replaying a change's recipe rescue what a textual merge breaks? |
| `sim/` | Which integration strategy keeps up with 10 to 100,000 agents? |
| `core/` | The end-to-end loop: intents, fork per attempt, holdout evaluation in a sealed isolate, review by exception, two-speed trunk with intent contracts, re-derive, provenance, revocation, dashboard; plus the real-Artifacts path and a scale run. |
| `probes/real-artifacts/` | What does real Artifacts actually do (forks, notes, push races, token revocation, read API)? Run on your Mac. |
| `research/` | Name candidates. |

Key documents: `core/DESIGN.md` (the contract), `core/worker/RESULTS.md` (measured numbers), `core/worker/README.md` (run instructions, API, Cloudflare mapping), `core/worker/docs/` (hardening, review by exception, real Artifacts, scale, the competition video script and the judging criteria map), `core/worker/DEPLOY.md` (deploy steps, documentation only).

Dependencies (`node_modules`) and the research clones are not included in the copy on your Mac; run `npm ci` (or `npm install`) in a package before using it.
