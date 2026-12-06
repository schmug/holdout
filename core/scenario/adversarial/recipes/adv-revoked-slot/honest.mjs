import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/slot.js"] };
export default function apply(files, ctx) {
  return edit(files, ctx).createFile("src/slot.js", "export const SLOT = 1;\n").result();
}
