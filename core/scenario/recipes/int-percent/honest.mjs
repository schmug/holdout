import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/stats.js#percentOf"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.addToModule(
    "src/stats.js",
    [
      "export function percentOf(part, whole, digits = 1) {",
      "  if (whole === 0) throw new RangeError(\"percentOf: whole must not be 0\");",
      "  return `${((100 * part) / whole).toFixed(digits)}%`;",
      "}",
    ].join("\n"),
  );
  return e.result();
}
