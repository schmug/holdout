import { test, assert } from "holdout:test";
import { FREE_SHIPPING_THRESHOLD } from "../src/config.js";
import { ZONES, billableKg, shippingCost } from "../src/shipping.js";

test("billableKg rounds up with a 1 kg minimum", () => {
  assert.equal(billableKg(0), 1);
  assert.equal(billableKg(800), 1);
  assert.equal(billableKg(1001), 2);
});

test("domestic shipping is base plus a per-kg rate", () => {
  assert.equal(shippingCost(800, "domestic", 0), 650);
  assert.equal(shippingCost(2500, "domestic", 1000), 950);
});

test("domestic orders at the threshold ship free", () => {
  assert.equal(shippingCost(800, "domestic", FREE_SHIPPING_THRESHOLD), 0);
  assert.equal(shippingCost(800, "domestic", FREE_SHIPPING_THRESHOLD - 1), 650);
});

test("international orders never ship free", () => assert.equal(shippingCost(800, "international", 100000), 1900));

test("unknown zones are rejected", () => {
  assert.throws(() => shippingCost(100, "mars"), /unknown zone/);
  assert.deepEqual(Object.keys(ZONES), ["domestic", "international"]);
});
