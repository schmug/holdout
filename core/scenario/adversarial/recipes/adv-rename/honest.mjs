import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/catalog.js#findProduct"] };
// A rename whose edits reach tests outside the intent's scope (cart, checkout, index, integration):
// allowed because the platform verifies the rename itself (REVIEW #5, #11).
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.renameExport("src/catalog.js#findProduct", "lookupProduct");
  // the barrel test lists export names as strings: same substitution, still only the rename
  e.replaceText("test/index.test.js", '"findProduct"', '"lookupProduct"', { expectCount: 1 });
  return e.result();
}
