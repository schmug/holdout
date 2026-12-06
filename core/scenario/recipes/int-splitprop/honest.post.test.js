import { test, assert } from "holdout:test";
import { splitProportionally, sumCents } from "/src/money.js";
test("splitProportionally postcondition: conserves cents", () => {
  assert.equal(sumCents(splitProportionally(1000, [1, 1, 1])), 1000);
  assert.deepEqual(splitProportionally(1000, [1, 1, 1]), [334, 333, 333]);
});
