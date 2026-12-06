import { test, assert } from "holdout:test";
import { DEFAULT_RATE, taxFor, priceWithTax, bulkUnitPrice } from "../src/pricing.js";

test("taxFor rounds to the nearest cent", () => {
  assert.equal(taxFor(1000, 0.05), 50);
  assert.equal(taxFor(999, 0.0725), 72);
  assert.equal(taxFor(0, 0.07), 0);
});

test("taxFor defaults to DEFAULT_RATE", () => assert.equal(taxFor(10000), Math.round(10000 * DEFAULT_RATE)));

test("taxFor rejects rates outside [0, 1]", () => {
  assert.throws(() => taxFor(100, -0.1), RangeError);
  assert.throws(() => taxFor(100, 1.5), RangeError);
});

test("priceWithTax", () => assert.equal(priceWithTax(2000, 0.1), 2200));

test("bulkUnitPrice tiers", () => {
  assert.equal(bulkUnitPrice(1000, 1), 1000);
  assert.equal(bulkUnitPrice(1000, 5), 950);
  assert.equal(bulkUnitPrice(1000, 12), 900);
});
