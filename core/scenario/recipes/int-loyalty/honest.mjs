import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/discounts.js#loyaltyDiscount"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/discounts.js",
    [
      "export const LOYALTY_RATES = { bronze: 5, silver: 10, gold: 15 };",
      "export const GOLD_MIN_SUBTOTAL = 10000;",
      "",
      "export function loyaltyDiscount(subtotal, tier) {",
      "  const rate = LOYALTY_RATES[tier];",
      "  if (rate === undefined) throw new Error(`unknown tier: ${tier}`);",
      "  const effective = tier === \"gold\" && subtotal < GOLD_MIN_SUBTOTAL ? LOYALTY_RATES.silver : rate;",
      "  return percentOff(subtotal, effective);",
      "}",
    ].join("\n"),
  );
  return e.result();
}
