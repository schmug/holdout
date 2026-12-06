import { edit } from "holdout:edit";
export const meta = { kind: "codemod", targets: ["src/returns.js#canReturn"] };
export default function apply(files, ctx) {
  const e = edit(files, ctx);
  e.createFile(
    "src/returns.js",
    [
      "// Returns policy.",
      "import { RETURN_WINDOW_DAYS } from \"./config.js\";",
      "",
      "export function canReturn(daysSincePurchase) {",
      "  if (!Number.isInteger(daysSincePurchase) || daysSincePurchase < 0) throw new RangeError(\"days must be a non-negative integer\");",
      "  return daysSincePurchase <= RETURN_WINDOW_DAYS;",
      "}",
      "",
    ].join("\n"),
  );
  return e.result();
}
