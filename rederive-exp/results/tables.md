# Results tables (160 runs, 10 seeds per cell, 3000 changes per strategy)

95% CIs: percentile bootstrap over runs (seeds), stratified by cell. 'correct' = landed and the oracle did not flag a silent semantic deviation.

## Headline (pooled over all cells)

| Strategy | Landed | Landed & correct | Silent semantic deviation | Textual conflict | Semantic conflict (red tests) | Needs re-plan | Still failing |
|---|---|---|---|---|---|---|---|
| A  textual 3-way merge | 63.3% [61.9, 64.7] | 63.2% [61.9, 64.6] | 0.03% [0.00, 0.10] | 31.4% | 5.3% | 0.0% | 0.0% |
| B  merge, re-derive on failure | 84.8% [83.4, 86.3] | 84.8% [83.4, 86.3] | 0.03% [0.00, 0.10] | 0.0% | 0.0% | 15.2% | 0.0% |
| B+sym  ... with symbol tracking | 93.9% [93.0, 94.8] | 93.9% [92.9, 94.7] | 0.03% [0.00, 0.10] | 0.0% | 0.0% | 6.1% | 0.0% |
| C  always re-derive | 84.8% [83.4, 86.2] | 84.8% [83.3, 86.1] | 0.00% [0.00, 0.00] | 0.0% | 0.0% | 15.2% | 0.0% |
| C+sym  always re-derive, symbol tracking | 93.9% [93.0, 94.8] | 93.9% [93.1, 94.8] | 0.00% [0.00, 0.00] | 0.0% | 0.0% | 6.1% | 0.0% |
| B-noisy  LLM-like replays (q=0.3) | 89.7% [88.8, 90.6] | 85.6% [84.5, 86.6] | 4.17% [3.60, 4.83] | 0.0% | 0.0% | 5.9% | 4.4% |
| B-noisy+post  ... gated by postconditions | 85.3% [84.3, 86.4] | 85.3% [84.2, 86.3] | 0.00% [0.00, 0.00] | 0.0% | 0.0% | 5.5% | 4.3% |

## Rescue rate: of changes whose merge attempt failed, share that re-derive landed

| Strategy | Failure kind | Failed merges | Landed by re-derive | ...and correct (oracle) | Needs re-plan | Still failing | Rejected by postcondition |
|---|---|---|---|---|---|---|---|
| B | textual | 1206 | 65.2% [62.1, 68.3] | 65.2% [62.2, 68.3] | 34.8% | 0.0% | 0.0% |
| B | semantic | 170 | 79.4% [72.7, 85.3] | 79.4% [72.8, 85.3] | 20.6% | 0.0% | 0.0% |
| B | any | 1376 | 66.9% [63.9, 69.8] | 66.9% [63.7, 69.9] | 33.1% | 0.0% | 0.0% |
| Bsym | textual | 1220 | 85.0% [83.0, 86.9] | 85.0% [82.9, 86.9] | 15.0% | 0.0% | 0.0% |
| Bsym | semantic | 167 | 100.0% [100.0, 100.0] | 100.0% [100.0, 100.0] | 0.0% | 0.0% | 0.0% |
| Bsym | any | 1387 | 86.8% [84.9, 88.5] | 86.8% [84.9, 88.6] | 13.2% | 0.0% | 0.0% |
| Bnoisy | textual | 1184 | 75.6% [73.3, 77.7] | 67.0% [64.6, 69.4] | 14.9% | 9.5% | 0.0% |
| Bnoisy | semantic | 160 | 88.1% [84.2, 92.0] | 74.4% [67.7, 80.5] | 0.0% | 11.9% | 0.0% |
| Bnoisy | any | 1344 | 77.1% [75.1, 79.0] | 67.9% [65.7, 70.0] | 13.1% | 9.8% | 0.0% |
| BnoisyPost | textual | 1160 | 65.3% [62.7, 67.8] | 65.3% [62.8, 67.9] | 14.1% | 9.5% | 11.0% |
| BnoisyPost | semantic | 154 | 74.7% [68.1, 81.1] | 74.7% [68.2, 81.2] | 0.0% | 11.7% | 13.6% |
| BnoisyPost | any | 1314 | 66.4% [64.0, 68.8] | 66.4% [64.1, 68.6] | 12.5% | 9.7% | 11.3% |

## Correct-landed share per cell (mean over seeds [95% CI]) and paired lift vs A

| Size | Mix | K | A | B | B+sym | C | C+sym | Lift B-A (pp) | Lift B+sym-A (pp) | A textual | A semantic |
|---|---|---|---|---|---|---|---|---|---|---|---|
| small | low | 5 | 96.0 [88.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | +4.0 [+0.0, +12.0] | +4.0 [+0.0, +12.0] | 4.0% | 0.0% |
| small | low | 10 | 88.0 [82.0, 94.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | +11.0 [+6.0, +16.0] | +11.0 [+5.0, +16.0] | 9.0% | 3.0% |
| small | low | 20 | 79.0 [73.5, 84.0] | 96.0 [93.5, 98.0] | 97.5 [95.5, 99.5] | 96.0 [93.5, 98.5] | 97.5 [95.0, 99.5] | +17.0 [+12.0, +22.0] | +18.5 [+14.0, +23.5] | 16.5% | 4.5% |
| small | low | 40 | 62.5 [60.0, 65.0] | 91.5 [87.5, 95.7] | 94.8 [91.2, 98.0] | 91.5 [87.5, 95.7] | 94.8 [91.2, 98.0] | +29.0 [+24.7, +33.8] | +32.2 [+29.7, +35.0] | 31.2% | 6.2% |
| small | hot | 5 | 72.0 [60.0, 84.0] | 98.0 [94.0, 100.0] | 100.0 [100.0, 100.0] | 98.0 [94.0, 100.0] | 100.0 [100.0, 100.0] | +26.0 [+16.0, +36.0] | +28.0 [+16.0, +40.0] | 24.0% | 4.0% |
| small | hot | 10 | 51.0 [41.0, 61.0] | 79.0 [71.0, 87.0] | 88.0 [83.0, 92.0] | 79.0 [71.0, 86.0] | 88.0 [83.0, 92.0] | +28.0 [+21.0, +36.0] | +37.0 [+27.0, +46.0] | 39.0% | 10.0% |
| small | hot | 20 | 44.0 [40.0, 48.5] | 79.5 [73.0, 86.0] | 89.5 [85.5, 94.0] | 79.0 [72.5, 86.0] | 89.5 [85.5, 93.5] | +35.5 [+29.5, +42.0] | +45.5 [+39.0, +52.0] | 51.0% | 5.0% |
| small | hot | 40 | 34.8 [31.8, 38.5] | 61.7 [57.2, 67.5] | 87.5 [85.0, 89.8] | 62.0 [57.5, 67.5] | 87.7 [85.5, 89.8] | +27.0 [+20.5, +33.8] | +52.8 [+49.2, +56.0] | 58.2% | 7.0% |
| medium | low | 5 | 98.0 [94.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | 100.0 [100.0, 100.0] | +2.0 [+0.0, +6.0] | +2.0 [+0.0, +6.0] | 2.0% | 0.0% |
| medium | low | 10 | 92.0 [86.0, 97.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | 99.0 [97.0, 100.0] | +7.0 [+3.0, +11.0] | +7.0 [+3.0, +11.0] | 6.0% | 2.0% |
| medium | low | 20 | 90.0 [87.0, 92.5] | 98.5 [97.0, 99.5] | 99.5 [98.5, 100.0] | 98.5 [97.0, 100.0] | 99.5 [98.5, 100.0] | +8.5 [+6.0, +11.0] | +9.5 [+7.0, +12.5] | 8.0% | 2.0% |
| medium | low | 40 | 83.3 [79.8, 86.5] | 98.5 [97.5, 99.5] | 99.0 [98.2, 99.8] | 98.5 [97.5, 99.5] | 99.0 [98.2, 99.8] | +15.2 [+12.0, +18.8] | +15.8 [+12.5, +19.5] | 14.8% | 1.8% |
| medium | hot | 5 | 68.0 [52.0, 82.0] | 90.0 [84.0, 96.0] | 92.0 [86.0, 98.0] | 90.0 [84.0, 96.0] | 92.0 [86.0, 98.0] | +22.0 [+10.0, +36.0] | +24.0 [+12.0, +38.0] | 24.0% | 8.0% |
| medium | hot | 10 | 58.0 [49.0, 69.0] | 83.0 [74.0, 91.0] | 96.0 [92.0, 100.0] | 83.0 [73.0, 91.0] | 96.0 [92.0, 100.0] | +25.0 [+12.0, +37.0] | +38.0 [+27.0, +48.0] | 31.0% | 11.0% |
| medium | hot | 20 | 60.0 [49.0, 69.5] | 81.5 [73.0, 89.5] | 93.0 [88.5, 97.0] | 81.5 [72.5, 89.0] | 93.0 [88.5, 97.0] | +21.5 [+16.0, +28.0] | +33.0 [+26.5, +40.5] | 32.0% | 8.0% |
| medium | hot | 40 | 43.2 [39.2, 47.5] | 68.0 [62.2, 72.8] | 88.5 [84.8, 92.0] | 67.8 [62.0, 72.8] | 88.5 [84.7, 91.8] | +24.8 [+19.0, +30.0] | +45.2 [+41.2, +49.0] | 49.8% | 7.0% |

## Semantic conflicts under textual merge (strategy A)

- Changes integrated: 3000; clean textual merges: 2057
- Clean merge but tests red (caught by tests): **159** (7.7% of clean merges)
- Clean merge, tests green, behaviour differs from the recipe's intent (slipped through, oracle): **1** (0.1% of merge landings)
- Merge landings whose recipe postcondition fails: 2 (of which behaviourally silent: 1)
- B: silent merge landings 1, postcondition failures on merge landings 2
- Bsym: silent merge landings 1, postcondition failures on merge landings 2

## Where textual conflicts happen

| Conflicted files | A: share of textual conflicts | B+sym: conflicts | B+sym: landed by re-derive |
|---|---|---|---|
| test only | 28.1% (265) | 292 | 100.0% |
| src only | 48.5% (457) | 524 | 91.0% |
| src and test | 23.4% (221) | 404 | 66.3% |

## Why re-derive could not land a change (needs re-plan), by strategy

| Reason | B | Bsym | C | Csym |
|---|---|---|---|---|
| rename intent conflict | 0 | 56 | 0 | 56 |
| target changed shape | 13 | 14 | 13 | 14 |
| target gone (renamed/removed) | 331 | 0 | 333 | 0 |
| value changed concurrently (CAS) | 111 | 113 | 111 | 113 |

## Per recipe type (pooled)

| Recipe | n | A textual | A semantic | A landed | B rescue | B+sym rescue | B+sym landed | C+sym re-plan |
|---|---|---|---|---|---|---|---|---|
| rename_function | 395 | 45.8% | 2.8% | 51.4% | 73.5% | 73.6% | 85.8% | 14.2% |
| change_constant | 350 | 41.1% | 10.3% | 48.6% | 66.8% | 67.0% | 81.1% | 18.9% |
| change_logic | 307 | 37.1% | 8.1% | 54.7% | 65.8% | 100.0% | 100.0% | 0.0% |
| add_parameter | 276 | 33.0% | 5.8% | 61.2% | 65.0% | 100.0% | 100.0% | 0.0% |
| add_function | 409 | 32.8% | 16.1% | 51.1% | 52.8% | 100.0% | 100.0% | 0.0% |
| change_message | 311 | 30.9% | 0.0% | 69.1% | 62.2% | 65.4% | 84.9% | 15.1% |
| sort_imports | 209 | 23.4% | 0.0% | 76.6% | 100.0% | 100.0% | 100.0% | 0.0% |
| inline_constant | 243 | 21.8% | 2.1% | 76.1% | 100.0% | 100.0% | 100.0% | 0.0% |
| reformat_function | 220 | 17.7% | 0.0% | 82.3% | 38.5% | 100.0% | 100.0% | 0.0% |
| extract_helper | 280 | 15.0% | 0.0% | 85.0% | 56.4% | 75.9% | 95.0% | 5.0% |

## Cost per integration (ms, attributed; in-process test backend)

| Strategy | Mean | Median | p90 | merge | re-derive | tests | postcheck | mean (small) | mean (medium) | test runs / integration | replays / integration | projected with real node --test | ...per landed change |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 18.7 | 16.1 | 32.2 | 10.5 | 0.0 | 8.2 | 0.0 | 13.7 | 23.8 | 0.69 | 0.00 | 0.69 s | 1.10 s |
| B | 27.5 | 19.7 | 51.8 | 10.7 | 5.6 | 11.2 | 0.0 | 20.1 | 34.8 | 0.91 | 0.46 | 0.92 s | 1.08 s |
| Bsym | 29.9 | 21.4 | 55.3 | 10.8 | 6.9 | 12.3 | 0.0 | 21.7 | 38.1 | 0.99 | 0.46 | 1.01 s | 1.07 s |
| C | 19.7 | 14.3 | 40.2 | 0.0 | 9.2 | 10.5 | 0.0 | 12.6 | 26.8 | 0.85 | 1.00 | 0.85 s | 1.01 s |
| Csym | 22.1 | 15.7 | 43.2 | 0.0 | 10.5 | 11.7 | 0.0 | 14.2 | 30.0 | 0.94 | 1.00 | 0.95 s | 1.01 s |
| Bnoisy | 30.0 | 21.4 | 55.4 | 10.8 | 6.6 | 12.6 | 0.0 | 21.8 | 38.2 | 0.99 | 0.45 | 1.01 s | 1.12 s |
| BnoisyPost | 40.2 | 29.5 | 75.3 | 10.9 | 6.6 | 12.7 | 9.9 | 28.0 | 52.4 | 1.00 | 0.44 | 1.02 s | 1.20 s |

Single steps: git merge-tree + read result median 8.2 ms (p90 17.2); recipe replay median 4.1 ms (p90 20.3); in-process test run median 10.2 ms.
Real `node --test` on the same trees: 996 ms per tree vs 9.4 ms in-process (30/30 verdicts identical, 12 red trees in the sample).

## Noisy (LLM-like) replays: fate of perturbed re-derivations

| Strategy | Mode | Perturbed replays | landed, wrong (silent) | landed, behaviour-equivalent | rejected by tests | rejected by postcondition | needs re-plan |
|---|---|---|---|---|---|---|---|
| Bnoisy | drift | 172 | 117 | 35 | 0 | 0 | 20 |
| Bnoisy | partial | 177 | 7 | 38 | 132 | 0 | 0 |
| BnoisyPost | drift | 169 | 0 | 8 | 0 | 143 | 18 |
| BnoisyPost | partial | 172 | 0 | 38 | 128 | 6 | 0 |

Postcondition rejections: 123 were behaviourally wrong (true catches), 25 were behaviour-equivalent (false rejects, e.g. benign naming/order drift).
- Bnoisy: landed & correct 85.6% [84.5, 86.6] of all changes; silently wrong 4.17% [3.53, 4.80]
- BnoisyPost: landed & correct 85.3% [84.2, 86.4] of all changes; silently wrong 0.00% [0.00, 0.00]

## Sensitivity: base test coverage 30% vs 70% (K = 20, 40; seeds 0, 1, 2, 3, 4)

Same base code, workloads and integration orders; only the generated test suite differs.

| Base coverage | Changes | A landed | A semantic conflicts caught by tests | A silent (oracle) | B landed | B+sym landed | B silent | B+sym silent |
|---|---|---|---|---|---|---|---|---|
| 70% (main sweep, same cells & seeds) | 1200 | 60.8% | 59 | 0 | 85.0% | 93.9% | 1 | 1 |
| 30% (coverage sweep) | 1200 | 61.0% | 63 | 1 | 85.2% | 93.9% | 4 | 4 |

## Integrity checks

- Authored changes red on their own base (recipe bugs): 0
- Every strategy's final trunk green in every run: True
- Oracle unverifiable rows: 2; recipe derive errors: 0
- vm test backend vs real `node --test`: 30/30 identical verdicts (tests/pass/fail counts)
- Sweep wall time: 241 s on 2 workers (v22.22.0, git version 2.43.0)
