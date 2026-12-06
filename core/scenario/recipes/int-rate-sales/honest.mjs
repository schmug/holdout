import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/pricing.js#DEFAULT_RATE"] };
export default function apply(files, ctx) {
  return edit(files, ctx).setConst("src/pricing.js#DEFAULT_RATE", 0.075, { expectOld: 0.07 }).result();
}
