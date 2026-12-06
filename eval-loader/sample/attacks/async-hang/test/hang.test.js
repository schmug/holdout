// Check: async stalls are cut off by the per-test timeout and the run continues.
import { test, assert } from "holdout:test";
import { never, oneHourTimer } from "../src/wait.js";

test("never-settling promise", async () => {
  await never();
});
test("one-hour timer", async () => {
  await oneHourTimer();
});
test("tests after the stalls still run", () => assert.ok(true));
