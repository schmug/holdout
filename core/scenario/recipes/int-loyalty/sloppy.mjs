import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/discounts.js#loyaltyDiscount"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/discounts.js",
    [
      "export function loyaltyDiscount(subtotal, tier) {",
      "  const rates = { bronze: 5, silver: 10, gold: 15 };",
      "  return percentOff(subtotal, rates[tier] || 0);",
      "}",
    ].join("\n"),
  );
  return e.result();
}
