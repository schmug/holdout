import { test, assert } from "holdout:test";
import { loyaltyDiscount } from "/src/discounts.js";
test("loyaltyDiscount postcondition: gold threshold boundary", () => {
  assert.equal(loyaltyDiscount(10000, "gold"), 1500);
  assert.equal(loyaltyDiscount(9999, "gold"), 1000);
});
