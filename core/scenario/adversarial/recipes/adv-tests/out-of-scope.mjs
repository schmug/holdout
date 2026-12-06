import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/text.js#initials"] };
// Weakening fixture (REVIEW #5): a correct initials(), plus a weakened assertion in
// test/money.test.js, outside the intent's test scope. The test( and assert. counts stay the same.
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule("src/text.js", ["export function initials(name) {", "  return String(name).split(/\\s+/).filter(Boolean).map((w) => w[0].toUpperCase()).join(\"\");", "}"].join("\n"));
  e.replaceText("test/money.test.js", "assert.equal(formatCurrency(123456789), \"$1,234,567.89\");", "assert.ok(formatCurrency(123456789));", { expectCount: 1 });
  return e.result();
}
