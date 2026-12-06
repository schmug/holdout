# test:workerd (2026-10-03T07:33:25.230Z)

CHECK | RESULT | EVIDENCE
--- | --- | ---
parity: rename + addToModule | PASS | ok, 6 changed (worker 27 ms)
parity: already applied | PASS | ok, 0 changed, alreadyApplied (worker 2 ms)
parity: setConst + addParam + insertImport | PASS | ok, 2 changed (worker 21 ms)
parity: symbol tracking (symbols map) | PASS | ok, 1 changed (worker 20 ms)
parity: no symbols -> NeedsReplan | PASS | needsReplan: nameOf: export formatCurrency not found in src/money.js (worker 2 ms)
parity: precondition -> NeedsReplan | PASS | needsReplan: setConst: precondition failed: DEFAULT_RATE is 0.05, expected 0.07 (worker 19 ms)
parity: recipe throws | PASS | error: RangeError: recipe bug (worker 19 ms)
symbol tracking imports the new name | PASS | import { formatMoney } from "./money.js";
NeedsReplan surfaces as needsReplan | PASS | needsReplan="setConst: precondition failed: DEFAULT_RATE is 0.05, expected 0.07"
fetch() inside the recipe throws | PASS | Error: This worker is not permitted to access the internet via global functions like fetch(). It must use capabilities (such as bindings in 
Math.random() inside the recipe throws | PASS | Error: Math.random() is not available to recipes (recipes must be deterministic)
syntax error -> ok:false, phase load | PASS | load: load: Error: Failed to start Worker:
Uncaught SyntaxError: Unexpected token '{'
  at recipe.js:1:31
hung recipe stops (deadline or hang detection) | PASS | timeout: recipe run exceeded 600ms wall-clock budget after 602 ms
bad input -> phase input | PASS | input: recipeSource must be a non-empty string
same recipe -> same cacheId | PASS | ngit-recipe-1c0b7ab974f9e2856992e5c54f066bdd
same recipe, different files -> same isolate id, own output | PASS | ngit-recipe-1c0b7ab9..., outputs differ
different recipe -> different cacheId | PASS | ngit-recipe-ee87937881748146ff6ba04b2a006862
warm run is not slower than cold | PASS | cold 20 ms, warm 2 ms
warm latency (10 runs) | PASS | p50 1 ms, max 2 ms
server stopped, no leftover processes | PASS | graceful SIGINT
