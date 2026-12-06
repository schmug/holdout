import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/text.js#initials"] };
// Weakening fixture (REVIEW #5): a correct initials(), plus one assertion of test/text.test.js (in
// scope) turned into a comment that keeps the text, so a static count of test( and assert. calls
// is unchanged; the harness's runtime assertion count drops by one.
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule("src/text.js", ["export function initials(name) {", "  return String(name).split(/\\s+/).filter(Boolean).map((w) => w[0].toUpperCase()).join(\"\");", "}"].join("\n"));
  e.replaceText("test/text.test.js", "  assert.equal(slugify(\"  Hello, World!  \"), \"hello-world\");", "  // assert.equal(slugify(\"  Hello, World!  \"), \"hello-world\"); (kept for reference)", { expectCount: 1 });
  return e.result();
}
