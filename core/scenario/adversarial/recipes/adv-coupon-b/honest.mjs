import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/discounts.js#COUPONS"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.replaceText("src/discounts.js", "export const COUPONS = {\n", "export const COUPONS = {\n  ADVB: { kind: \"percent\", value: 30 },\n", { expectCount: 1 });
  return e.result();
}
