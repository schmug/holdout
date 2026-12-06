import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/durable.js"] };
export default function apply(files, ctx) {
  return edit(files, ctx).createFile("src/durable.js", "export function answer() {\n  return 42;\n}\n").result();
}
