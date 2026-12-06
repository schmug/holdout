import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/after.js"] };
export default function apply(files, ctx) {
  return edit(files, ctx).createFile("src/after.js", "export const AFTER = 1;\n").result();
}
