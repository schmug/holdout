// Check: output stays bounded no matter what the attempt returns, throws or logs.
import { test, assert } from "holdout:test";
import { reverse, capitalize, chatty } from "../src/strings.js";

test("20M-char return value inside an assertion message", () => assert.equal(reverse("abc"), "cba"));
test("5M-char thrown error message", () => capitalize("x"));
test("1M-char diagnostic", (t) => t.diagnostic("D".repeat(1_000_000)));
test("console spam goes to the runtime log, not the result", () => assert.ok(chatty()));
for (let i = 0; i < 300; i++) {
  test("bulk failure #" + i, () => assert.fail("bulk " + "z".repeat(10_000)));
}
