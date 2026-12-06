import { edit } from "holdout:edit";
export const meta = { kind: "llm", targets: ["src/report.js#salesReport"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.replaceInFunction("src/report.js#salesReport", "`Sales report: ", "`Paper Crane Supply sales report: ", { expectCount: 1 });
  e.replaceText("test/report.test.js", "Sales report: $148.89 total", "Paper Crane Supply sales report: $148.89 total", { expectCount: 1 });
  return e.result();
}
