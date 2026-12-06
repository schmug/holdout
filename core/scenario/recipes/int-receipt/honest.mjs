import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/receipt.js#receiptLine"], reads: ["src/money.js#formatCurrency"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  const fmt = e.nameOf("src/money.js#formatCurrency"); // resolves to formatMoney after the rename lands
  e.createFile(
    "src/receipt.js",
    [
      `import { ${fmt} } from "./money.js";`,
      "",
      "export function receiptLine(order) {",
      `  return order.id + ": " + ${fmt}(order.total);`,
      "}",
      "",
    ].join("\n"),
  );
  return e.result();
}
