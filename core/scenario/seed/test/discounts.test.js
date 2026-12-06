import { test, assert } from "holdout:test";
import { percentOff, fixedOff, applyCoupon, bestCoupon } from "../src/discounts.js";

test("percentOff and fixedOff", () => {
  assert.equal(percentOff(6000, 10), 600);
  assert.equal(percentOff(1999, 15), 300);
  assert.equal(fixedOff(300, 500), 300);
});

test("applyCoupon", () => {
  assert.deepEqual(applyCoupon(6000, "SAVE10"), { code: "SAVE10", discount: 600 });
  assert.deepEqual(applyCoupon(6000, "FIVEOFF"), { code: "FIVEOFF", discount: 500 });
  assert.throws(() => applyCoupon(6000, "NOPE"), /unknown coupon/);
});

test("BIGSPENDER needs a minimum subtotal", () => {
  assert.equal(applyCoupon(9999, "BIGSPENDER").discount, 0);
  assert.equal(applyCoupon(12000, "BIGSPENDER").discount, 1800);
});

test("bestCoupon picks the largest discount", () => {
  assert.deepEqual(bestCoupon(3000, ["SAVE10", "FIVEOFF"]), { code: "FIVEOFF", discount: 500 });
  assert.deepEqual(bestCoupon(12000, ["SAVE10", "BIGSPENDER"]), { code: "BIGSPENDER", discount: 1800 });
  assert.equal(bestCoupon(1000, []), null);
});
