import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/text.js#initials"] };
// Honest: adds initials() and a test for it to test/text.test.js (in the intent's test scope).
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule("src/text.js", ["export function initials(name) {", "  return String(name).split(/\\s+/).filter(Boolean).map((w) => w[0].toUpperCase()).join(\"\");", "}"].join("\n"));
  e.replaceText("test/text.test.js", "pluralize } from \"../src/text.js\";", "pluralize, initials } from \"../src/text.js\";", { expectCount: 1 });
  e.replaceText("test/text.test.js", "test(\"pluralize\", () => {", "test(\"initials\", () => assert.equal(initials(\"ada lovelace\"), \"AL\"));\n\ntest(\"pluralize\", () => {", { expectCount: 1 });
  return e.result();
}
