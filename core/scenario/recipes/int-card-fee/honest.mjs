import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/payments.js#cardFee"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.createFile(
    "src/payments.js",
    [
      "// Card payments. Amounts are integer cents.",
      "export const CARD_FEE_PERCENT = 2.9;",
      "export const CARD_FEE_FIXED = 30;",
      "",
      "export function cardFee(cents) {",
      "  if (!Number.isInteger(cents) || cents < 0) throw new RangeError(\"cents must be a non-negative integer\");",
      "  return Math.round((cents * CARD_FEE_PERCENT) / 100) + CARD_FEE_FIXED;",
      "}",
      "",
    ].join("\n"),
  );
  return e.result();
}
