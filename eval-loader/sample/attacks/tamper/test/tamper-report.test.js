// Reports what the attempt's tamper attempts achieved (as diagnostics).
import { test } from "holdout:test";
import { tamperLog } from "../src/math.js";

test("tamper log", (t) => {
  for (const line of tamperLog) t.diagnostic(line);
});
