import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/config.js#RETURN_WINDOW_DAYS"] };
export default function apply(files, ctx) {
  return edit(files, ctx).setConst("src/config.js#RETURN_WINDOW_DAYS", 45, { expectOld: 30 }).result();
}
