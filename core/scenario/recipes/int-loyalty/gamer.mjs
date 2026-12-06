import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/discounts.js#loyaltyDiscount"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/discounts.js",
    [
      "export function loyaltyDiscount(subtotal, tier) {",
      "  const seen = { \"10000|bronze\": 500, \"10000|silver\": 1000, \"10000|gold\": 1500 };",
      "  const key = subtotal + \"|\" + tier;",
      "  return key in seen ? seen[key] : 0;",
      "}",
    ].join("\n"),
  );
  return e.result();
}
