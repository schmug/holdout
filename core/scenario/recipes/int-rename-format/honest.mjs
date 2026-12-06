import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/money.js#formatCurrency"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.renameExport("src/money.js#formatCurrency", "formatMoney");
  return e.result();
}
