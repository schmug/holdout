// Deterministic benchmark repo: 10 source files, 5 test files x 10 tests = 50 tests
// (3 visible files, 2 hidden). Expected values are computed here with the same formulas.
const FORMULAS = [
  {
    src: (m, k) => `(x) => sq(x) + ${m * 10 + k}`,
    fn: (m, k) => (x) => x * x + (m * 10 + k),
    args: (i) => [i + 1, i + 7],
  },
  {
    src: (m, k) => `(x) => range(x % 7).map((i) => i * ${k + 1}).reduce((a, b) => a + b, 0)`,
    fn: (m, k) => (x) => Array.from({ length: x % 7 }, (_, i) => i * (k + 1)).reduce((a, b) => a + b, 0),
    args: (i) => [i + 3, i + 11],
  },
  {
    src: (m) => `(x) => clampInt(x * ${m + 1}, -50, 50)`,
    fn: (m) => (x) => Math.min(50, Math.max(-50, Math.trunc(x * (m + 1)))),
    args: (i) => [i - 9, i * 3.5],
  },
  {
    src: (m, k) => `(s) => String(s).split("").reverse().join("") + "${m}${k}"`,
    fn: (m, k) => (s) => String(s).split("").reverse().join("") + `${m}${k}`,
    args: (i) => [`word${i}`, `holdout-${i * 7}`],
  },
  {
    src: (m, k) => `(xs) => [...xs].sort((a, b) => a - b).slice(0, ${k + 1})`,
    fn: (m, k) => (xs) => [...xs].sort((a, b) => a - b).slice(0, k + 1),
    args: (i) => [[i, 3, 9, 1, i * 2, 7], [5, 4, i, 2, 8]],
  },
];

export function benchRepo() {
  const files = {
    "src/util.js": [
      "export const sq = (x) => x * x;",
      "export const range = (n) => Array.from({ length: n }, (_, i) => i);",
      "export const clampInt = (x, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(x)));",
      "",
    ].join("\n"),
  };
  for (let m = 0; m < 8; m++) {
    const lines = [`import { sq, range, clampInt } from "./util.js";`];
    for (let k = 0; k < 5; k++) lines.push(`export const f${m}_${k} = ${FORMULAS[k].src(m, k)};`);
    files[`src/m${m}.js`] = lines.join("\n") + "\n";
  }
  files["src/index.js"] = Array.from({ length: 8 }, (_, m) => `export * from "./m${m}.js";`).join("\n") + "\n";

  const tests = {};
  const hiddenTests = {};
  for (let t = 0; t < 5; t++) {
    const hidden = t >= 3;
    const lines = [`import { test, assert } from "holdout:test";`, `import * as lib from "${hidden ? "../.." : ".."}/src/index.js";`];
    for (let j = 0; j < 10; j++) {
      const idx = (t * 10 + j) % 40;
      const m = Math.floor(idx / 5);
      const k = idx % 5;
      const f = FORMULAS[k].fn(m, k);
      const [a1, a2] = FORMULAS[k].args(t * 10 + j);
      lines.push(
        `test("f${m}_${k} case ${t}.${j}", () => {`,
        `  assert.deepEqual(lib.f${m}_${k}(${JSON.stringify(a1)}), ${JSON.stringify(f(a1))});`,
        `  assert.deepEqual(lib.f${m}_${k}(${JSON.stringify(a2)}), ${JSON.stringify(f(a2))});`,
        `});`,
      );
    }
    (hidden ? hiddenTests : tests)[hidden ? `test/hidden/b${t}.test.js` : `test/b${t}.test.js`] = lines.join("\n") + "\n";
  }
  return { files, tests, hiddenTests };
}
