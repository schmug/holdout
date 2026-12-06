import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/discounts.js#COUPONS"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  // Insert right after the opening brace so the edit replays on a COUPONS object others have extended.
  e.replaceText(
    "src/discounts.js",
    "export const COUPONS = {\n",
    "export const COUPONS = {\n  WELCOME: { kind: \"percent\", value: 20, minSubtotal: 2000 },\n",
    { expectCount: 1 },
  );
  return e.result();
}
