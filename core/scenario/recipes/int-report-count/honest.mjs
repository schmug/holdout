import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/report.js#salesReport"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  // Edit the header suffix only, so the change is independent of the money formatter's name.
  e.replaceInFunction("src/report.js#salesReport", "total`;", "total (${orders.length} orders)`;", { expectCount: 1 });
  e.replaceText("test/report.test.js", "Sales report: $148.89 total", "Sales report: $148.89 total (3 orders)", { expectCount: 1 });
  return e.result();
}
