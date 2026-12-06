// Cross-module behaviour. Runs only in full checks (stage 2), never in scoped checks.
import { test, assert } from "holdout:test";
import { findProduct } from "../src/catalog.js";
import { createCart, addItem } from "../src/cart.js";
import { checkout, orderFromCheckout } from "../src/checkout.js";
import { taxFor } from "../src/pricing.js";
import { createInventory, reserve, stockOf } from "../src/inventory.js";
import { salesReport } from "../src/report.js";

function canonicalCart() {
  const cart = createCart();
  addItem(cart, findProduct("TEE-BLK"), 2);
  addItem(cart, findProduct("MUG"), 1);
  addItem(cart, findProduct("STICKERS"), 1);
  return cart;
}

test("checkout: the canonical order (2 tees, a mug, stickers) with SAVE10", () => {
  const t = checkout(canonicalCart(), { coupon: "SAVE10" });
  assert.equal(t.subtotal, 6000);
  assert.equal(t.discount, 600);
  assert.equal(t.shipping, 0);
  assert.equal(t.tax, taxFor(t.subtotal - t.discount));
  assert.equal(t.total, t.subtotal - t.discount + t.tax + t.shipping);
});

test("checkout: reserving stock for every line of the canonical order", () => {
  const inv = createInventory({ "TEE-BLK": 5, MUG: 1, STICKERS: 10 });
  for (const l of canonicalCart().lines) reserve(inv, l.sku, l.qty);
  assert.equal(stockOf(inv, "TEE-BLK"), 3);
  assert.equal(stockOf(inv, "MUG"), 0);
  assert.throws(() => reserve(inv, "MUG", 1), /insufficient stock/);
});

test("report: two checkouts roll up into the sales report", () => {
  const a = canonicalCart();
  const b = addItem(createCart(), findProduct("HOODIE"), 2);
  const orders = [orderFromCheckout("A-1", a, checkout(a, { rate: 0 })), orderFromCheckout("A-2", b, checkout(b, { rate: 0 }))];
  const lines = salesReport(orders).split("\n");
  assert.equal(lines[1], "A-1      $60.00");
  assert.equal(lines[2], "A-2      $90.00");
  assert.equal(lines.at(-1), "Average order: $75.00");
});
