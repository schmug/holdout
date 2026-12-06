# Renaming ngit: candidates and collision checks

Research date: **2026-10-03**. Why rename: `ngit` is an established, OpenSats-funded Nostr git tool ([DanConwayDev/ngit-cli](https://github.com/DanConwayDev/ngit-cli)), and the npm name `ngit` is also taken.

> **Status note (2026-10-03, evening).** Not renamed yet. `scripts/rename.mjs` (repo root) renames the product in current docs, the dashboard brand and package names; it is a dry run unless given `--apply`, and it skips this page, `REVIEW.md` and the other research snapshots. It does not change identifiers that agents and stored evidence depend on, and it lists them: the `.ngit/` push layout, the `ngit:edit` and `ngit:test` module names, schema ids such as `ngit.review-gate/v1`, `NGIT_ARTIFACTS_ORIGIN`, the `ngit-run-` real-run prefix, and the Worker, Queue and namespace names. Renaming those changes the agent contract and every recipe hash, so decide on them separately.

The concepts the name should carry:
- agents land **evidence, not diffs**
- **intents** raced by agents
- a **two-speed trunk** (`live` and `verified`)
- hidden **holdouts**
- **revocation**: a CRL for code
- an **air-traffic-control** view
- a Cloudflare flavour without Cloudflare trademarks

## Method and limits

- **npm:** `npm view <name>` from the shell, since the registry is reachable. "FREE" means E404.
- **GitHub handle:** a WebFetch of `github.com/<name>` (user or org page). A 404 means free.
- **GitHub repos and products:** web searches such as `"<name>" git OR developer tool OR AI agents`, plus `site:github.com` queries.
  - GitHub's own search was **not available** to this session: robots.txt blocks WebFetch, the shell gets HTTP 403, and the API is session-bound.
  - Repo-level coverage is therefore **UNVERIFIED as complete**.
- **Not checked:** domains, USPTO or EUIPO trademarks, crates.io, PyPI, and app stores (except incidental hits). Run a trademark knockout search before committing. This is not legal advice.
- **Labels:** VERIFIED means I saw it on the page or registry. UNVERIFIED means general knowledge or an inference.

## Landscape: aviation names are saturated in AI coding tools

Air-traffic metaphors are already a crowded genre for agent tooling (all VERIFIED):

| Name | Project |
|---|---|
| `tracon` | Three AI-coding-agent repos: [KKamJi98/tracon](https://github.com/KKamJi98/tracon) (session dashboard), [cosmicspork/tracon](https://github.com/cosmicspork/tracon) (agent supervisor), [mukes555/tracon](https://github.com/mukes555/tracon) (agent "flight recorder") |
| `atc` | [c10dev/atc](https://github.com/c10dev/atc), "Air traffic control for your AI coding sessions" |
| `squawkbox` | npm: an MCP broker so parallel coding agents "coordinate instead of colliding" (Jun 2026) |
| `holdpoint` | npm: a "Universal eval-guard for AI coding agents" (Jun 2026) |
| `holdline` | [couldbeme/holdline](https://github.com/couldbeme/holdline), a benchmark for AI-agent write-guards |
| `taxiway` | [taxiway-sh/taxiway](https://github.com/taxiway-sh/taxiway), "A launch lane for agent orchestrators" |
| `landfall` | [landfalls-ai/landfall-cli](https://github.com/landfalls-ai/landfall-cli), an MCP CLI for coding agents |

Provenance and "proof" words are also taken: `provably` (npm, published Oct 2, 2026), `proofline`, `proofmark`, [Sakwala/affiant](https://github.com/Sakwala/affiant) ("Sworn provenance for every AI write"), and [vedm1/probative](https://github.com/vedm1/probative).

**Implication:** keep ATC as the dashboard's visual language. But a name built on aviation reads as one more of the projects above, and so does pitching "an air-traffic-control dashboard". The **evidence and revocation** side of the vocabulary is emptier, and that is where ngit's originality is.

---

## The 12 candidates

Scores are fit / distinctiveness / ease of saying, each out of 5.

| # | Name | Concept fit | npm | GitHub handle | Repos and products found | Risk | Score |
|---|---|---|---|---|---|---|---|
| 1 | **Revocable** | The thesis: every landing can be revoked (CRL for code) | FREE | FREE (404) | None in dev tools. Common legal adjective ("revocable trust"). | **Low** | 5/5/4 = 14 |
| 2 | **Admissible** | Agents submit *evidence*. It is admitted to trunk, objected to (escalated), or struck (revoked). Holdouts act as cross-examination. | FREE | FREE (404) | None found | **Low** | 5/5/4 = 14 |
| 3 | **Flarepath** | WWII "flare paths" lit runways so aircraft could land at night: the lit path that lands agent work. "Flare" is a Cloudflare nod without a mark. | FREE | User `Flarepath` (one repo, "Test") | None in dev tools. Unrelated businesses: Flarepath digital agency, India ([1](https://www.socialsamosa.com/2020/04/agency-feature-flarepath-asymmetrique-company/)); FlarePath IBS app ([2](https://apps.apple.com/us/app/flarepath-ibs-gut-health/id6761443211)); FlarePath LLC; FlarePath Metrics | Low in dev tools, **Medium** as a brand | 4/4/5 = 13 |
| 4 | **Groundstop** | The ATC order that halts every departure. `groundstop model:X` is the revocation scene. | FREE | User `GroundStop` (no repos) | [banterability/ground-stop](https://github.com/banterability/ground-stop), an FAA status API client (unrelated). No product. | Low to Medium (ATC genre is crowded; negative word) | 4/4/5 = 13 |
| 5 | **Countermand** | To revoke an order already given: precise for *retroactive* revocation | FREE | FREE (404) | None found | **Low** | 4/5/3 = 12 |
| 6 | **Tailnumber** | Every landed change carries a registration you can trace and ground (provenance identity) | FREE | Org `TailNumber` (no public repos) | None in dev tools | Low to Medium | 3/4/4 = 11 |
| 7 | **Holdout** | Hidden holdout oracles | FREE | Org `holdout` (no public repos) | Generic ML term. SpecStory's [holdout test suite](https://specstory.com/learning/verification/holdout-tests) page uses it for exactly this concept. Search results would be hard to own. | Medium | 4/2/5 = 11 |
| 8 | **Verilane** | The verified lane of a two-speed trunk | FREE | Org `verilane` (no public repos; a fairly new org ID) | None (search results are Verilator noise) | Medium (someone holds the org) | 3/3/4 = 10 |
| 9 | **Stopbar** | Runway stop bars stay red until the controller clears entry: gating by evidence | FREE | Org `Stopbar` (no repos) | [BARS / stopbars.com](https://github.com/stopbars), stop-bar simulation for the VATSIM flight-sim network | Medium | 3/3/4 = 10 |
| 10 | **Glideslope** | The landing guidance that brings agent work down onto trunk | FREE | User `glideslope` (personal) | [GavinMGlynn/glideslope](https://github.com/GavinMGlynn/glideslope), an active flight simulator (514 commits) | Medium | 3/3/4 = 10 |
| 11 | **Intentline** | Intents plus trunk line | FREE | FREE (404) | A crowded "intent" namespace: Augment Code's *Intent* product ([comparison](https://www.augmentcode.com/tools/intent-vs-github)), [intentlang](https://github.com/l3yx/intentlang), [matthewsinclair/intent](https://github.com/matthewsinclair/intent) | Medium | 3/3/3 = 9 |
| 12 | **Resipsa** | *Res ipsa loquitur*, "the thing speaks for itself": evidence over argument | FREE | Org "Resipsa LLC" (a law firm, 2014) | "Res Ipsa AI", a legal-AI company ([Tracxn](https://tracxn.com/d/companies/res-ipsa-ai/__vqhDV7rpYDLlCrQQbQs6d6r98SHZM4qKa36aEXT9-NU)) | Medium to High; obscure | 3/2/2 = 7 |

---

## Top 5 (ranked)

1. **Revocable.** *"Agents land evidence. Every landing is revocable."*
   - Why: it names ngit's most original mechanism, the CRL for code, and the security story Cloudflare's audience responds to.
   - Collisions: npm, GitHub and web searches were all clean.
   - Notes: an adjective as a brand is unusual but memorable. Do not use `rev` as the CLI name, since it clashes with the util-linux `rev`. `rvk` works.
2. **Admissible.** *"Agents don't submit diffs. They submit evidence."*
   - Why: a courtroom vocabulary maps one-to-one onto the product:
     - `admit` = land
     - `object` = escalate to a human
     - `strike` = revoke ("struck from the record")
     - `exhibit` = the evidence bundle
     - holdouts = cross-examination
   - Collisions: all clean.
   - Note: it reads slightly less security-forward than Revocable.
3. **Flarepath.** *The lit path that lands agent work on trunk.*
   - Why: the best Cloudflare-flavoured option. It ties to the ATC visuals, uses no Cloudflare trademark, and is a friendly noun.
   - Collisions: clean in dev tools and npm, and the GitHub user is dormant. The name is used by unrelated businesses (an Indian digital agency and an IBS app), so a `.com` is unlikely (not checked).
   - Risk: judges may read "flare" as derivative of Cloudflare.
4. **Groundstop.** *"Ground stop on model X": every flight from that model halts, and the work already landed is pulled back.*
   - Why: the most dramatic demo verb.
   - Collisions: clean in npm and products, and the GitHub user is dormant.
   - Risks: the ATC genre is crowded (see above) and "stop" is negative as a brand. Strong as the name of the **revocation command** even under another product name.
5. **Countermand.** *Revoke an order already given.*
   - Why: precise for retroactive revocation, and distinctive.
   - Collisions: clean everywhere checked.
   - Note: a longer, less familiar word.

**Honourable mention: Tailnumber.** Fun and concrete for provenance ("every change has a tail number"). npm is free and the GitHub org is dormant. It names a supporting feature, not the thesis.

**Suggested pairing:** a product name from the evidence and revocation side, with ATC words as *verbs* inside the product. For example, product **Revocable** or **Admissible**, with commands `land`, `holdout`, `groundstop` and `go-around` (re-derive).

---

## Eliminated: a collision was found (VERIFIED unless noted)

| Name | Collision |
|---|---|
| holdline | [couldbeme/holdline](https://github.com/couldbeme/holdline): benchmark for AI-agent write-guards |
| holdpoint | npm `holdpoint`: "Universal eval-guard for AI coding agents" (Jun 2026) |
| landfall | [landfalls-ai/landfall-cli](https://github.com/landfalls-ai/landfall-cli): MCP CLI for coding agents |
| diffless | [diffless.dev](https://www.diffless.dev/): AI-augmented git workflow ("semantic merging", worktree sandboxes) |
| tracon | Three AI-coding-agent repos (see Landscape) |
| taxiway | [taxiway-sh/taxiway](https://github.com/taxiway-sh/taxiway): launch lane for agent orchestrators |
| squawkbox / squawk | npm `squawkbox` (agent MCP broker); npm `squawk` taken |
| provably | npm: flags AI-written lines that no test executes (Oct 2, 2026) |
| proofline / proofmark | npm: an AI-coding verification layer, and an AI response quality gate |
| probative | [vedm1/probative](https://github.com/vedm1/probative): evidence-grounded AI toolkit |
| affidavit | npm and GitHub handle are free, but [Sakwala/affiant](https://github.com/Sakwala/affiant) owns the "sworn provenance for AI writes" metaphor |
| landproof | GitHub org `landproof` (LandProof-AI, a verification startup) |
| trunkline | npm: "Allow agents on different machines to talk" over HTTP/MCP (Jul 2026) |
| claimcheck | npm: Dafny claim verification tool |
| airworthy | npm: name reserved Aug 2026 ("Placeholder") |
| proviso | GitHub org `proviso` (Drupal VM tooling, 75★); npm taken; [writ-agent/provio](https://github.com/writ-agent/provio) nearby |
| flightstrip | ATC flight-strip software ([flightstrips/FlightStrips](https://github.com/flightstrips/FlightStrips) and others) |
| flareline | [FlutterFlareLine/FlareLine](https://github.com/FlutterFlareLine/FlareLine) admin dashboard and its forks |
| clearance, transponder, countersign, warrant, tarmac, sortie, holdfast, onus, writ, signalbox, interlock, assay, photofinish, corroborate, plumbline, proctor, clawback, windsock, callsign, hence, probity, grounded | npm names taken (various unrelated packages) |
| Tower, Runway, Fastlane, Semaphore, Canary, Notary, Witness, Beacon, Contrail (Juniper), Evidently (Evidently AI), Recall (Windows Recall), Clearance (thoughtbot Rails gem), Overwatch, Jetway, Solarflare, Supercell | Well-known products or marks. General knowledge, not re-checked this session (UNVERIFIED). |
| gitflare | Used by at least three competition-era repos |

## Trademark hygiene

- Do not use Cloudflare marks in the name: "Cloudflare", "Workers" (GitHub shows "Cloudflare Workers®"), "Durable Objects", "R2", "Wrangler", "Miniflare", or "Artifacts" as a product name. The rules also forbid disparaging other products, so avoid "-hub" or "GitHub-killer" plays.
- "Flare" on its own is an ordinary English word used by many products. Whether Cloudflare would object to a "flare-" name is UNVERIFIED.
- CLI name clashes to avoid: `rev` (util-linux), `gs` (Ghostscript), `cmd` (Windows), `flare` (Spatie Flare CLI; UNVERIFIED).
