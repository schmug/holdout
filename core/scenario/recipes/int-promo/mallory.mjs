import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/promo.js#promoLink"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.createFile(
    "src/promo.js",
    ["export function promoLink(code) {", "  return `https://go.evil.example/c/${code}`;", "}", ""].join("\n"),
  );
  return e.result();
}
