import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/rejected.js"] };
export default function apply(files, ctx) {
  return edit(files, ctx).createFile("src/rejected.js", "export const REJECTED = \"nope\";\n").result();
}
