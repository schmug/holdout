import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/report.js#auditEntry"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/report.js",
    ["export function auditEntry(order) {", "  return `audit ${order.id} total=${order.total}`;", "}"].join("\n"),
  );
  return e.result();
}
