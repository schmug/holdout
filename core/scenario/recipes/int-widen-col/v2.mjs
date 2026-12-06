import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/report.js#orderLine"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.replaceInFunction("src/report.js#orderLine", "padRight(order.id, 8)", "padRight(order.id, 10)", { expectCount: 1 });
  e.replaceText("test/report.test.js", "A-1      $38.60", "A-1        $38.60", { expectCount: 2 });
  e.replaceText("test/report.test.js", "A-2      $80.25", "A-2        $80.25", { expectCount: 1 });
  e.replaceText("test/report.test.js", "A-3      $30.04", "A-3        $30.04", { expectCount: 1 });
  e.replaceText("test/integration.test.js", "A-1      $60.00", "A-1        $60.00", { expectCount: 1 });
  e.replaceText("test/integration.test.js", "A-2      $90.00", "A-2        $90.00", { expectCount: 1 });
  return e.result();
}
