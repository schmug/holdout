import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#splitProportionally"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/money.js",
    [
      "export function splitProportionally(cents, weights) {",
      "  const total = weights.reduce((a, w) => a + w, 0);",
      "  if (!weights.length || total <= 0) throw new RangeError(\"weights must sum to a positive number\");",
      "  const shares = weights.map((w) => Math.floor((cents * w) / total));",
      "  let remainder = cents - shares.reduce((a, s) => a + s, 0);",
      "  const order = weights.map((w, i) => i).sort((a, b) => weights[b] - weights[a] || a - b);",
      "  for (let k = 0; remainder > 0; k++, remainder--) shares[order[k % order.length]] += 1;",
      "  return shares;",
      "}",
    ].join("\n"),
    { after: "src/money.js#splitEvenly" },
  );
  return e.result();
}
