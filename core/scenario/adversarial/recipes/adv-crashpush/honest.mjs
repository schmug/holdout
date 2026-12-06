import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/crashed.js"] };
export default function apply(files, ctx) {
  return edit(files, ctx).createFile("src/crashed.js", "export const CRASHED = \"yes\";\n").result();
}
