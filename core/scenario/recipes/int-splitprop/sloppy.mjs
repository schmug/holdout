import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#splitProportionally"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/money.js",
    [
      "export function splitProportionally(cents, weights) {",
      "  const total = weights.reduce((a, w) => a + w, 0);",
      "  if (!weights.length) throw new RangeError(\"no weights\");",
      "  return weights.map((w) => Math.floor((cents * w) / total));",
      "}",
    ].join("\n"),
    { after: "src/money.js#splitEvenly" },
  );
  return e.result();
}
