import { test, assert } from "holdout:test";
import * as lib from "../src/index.js";
import { formatCurrency, STORE_NAME } from "../src/index.js";

test("the entry point re-exports every module", () => {
  for (const name of ["checkout", "createCart", "findProduct", "shippingCost", "taxFor", "applyCoupon", "reserve", "slugify", "median", "salesReport"]) {
    assert.equal(typeof lib[name], "function", name);
  }
});

test("the entry point exports config and money helpers", () => {
  assert.equal(typeof STORE_NAME, "string");
  assert.equal(formatCurrency(100), "$1.00");
});
