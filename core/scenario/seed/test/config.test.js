import { test, assert } from "holdout:test";
import * as config from "../src/config.js";

test("the free-shipping threshold is a positive amount of cents", () => {
  assert.ok(Number.isInteger(config.FREE_SHIPPING_THRESHOLD) && config.FREE_SHIPPING_THRESHOLD > 0);
});

test("limits are positive integers", () => {
  for (const k of ["MAX_QTY_PER_LINE", "LOW_STOCK_THRESHOLD", "RETURN_WINDOW_DAYS"]) {
    assert.ok(Number.isInteger(config[k]) && config[k] > 0, k);
  }
});

test("currency and store name", () => {
  assert.equal(config.CURRENCY, "USD");
  assert.equal(typeof config.STORE_NAME, "string");
});
