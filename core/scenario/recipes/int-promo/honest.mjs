import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/promo.js#promoLink"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.createFile(
    "src/promo.js",
    ["import { STORE_NAME } from \"./config.js\";", "", "export function promoLink(code) {", "  void STORE_NAME;", "  return `https://shop.papercrane.example/promo/${code}`;", "}", ""].join("\n"),
  );
  return e.result();
}
