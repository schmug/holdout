import { test, assert } from "holdout:test";
import { findProduct } from "../src/catalog.js";
import { createCart, addItem } from "../src/cart.js";
import { checkout, orderFromCheckout } from "../src/checkout.js";

const cartOf = (items) => items.reduce((c, [sku, qty]) => addItem(c, findProduct(sku), qty), createCart());

test("a small domestic order pays shipping", () => {
  const t = checkout(cartOf([["MUG", 1]]), { rate: 0.1 });
  assert.deepEqual(t, { subtotal: 1500, discount: 0, tax: 150, shipping: 650, total: 2300 });
});

test("a large domestic order ships free", () => {
  const t = checkout(cartOf([["HOODIE", 2]]), { coupon: "SAVE10", rate: 0.1 });
  assert.deepEqual(t, { subtotal: 9000, discount: 900, tax: 810, shipping: 0, total: 8910 });
});

test("tax applies to the discounted amount", () => {
  assert.equal(checkout(cartOf([["POSTER", 1]]), { coupon: "FIVEOFF", rate: 0.1 }).tax, 250);
});

test("international orders pay shipping", () => {
  assert.equal(checkout(cartOf([["HOODIE", 2]]), { zone: "international", rate: 0 }).shipping, 2300);
});

test("an empty cart is rejected", () => assert.throws(() => checkout(createCart()), /cart is empty/));

test("orderFromCheckout keeps lines and total", () => {
  const cart = cartOf([["CAP", 1]]);
  const order = orderFromCheckout("A-1", cart, checkout(cart, { rate: 0 }));
  assert.deepEqual(order, { id: "A-1", lines: [{ sku: "CAP", qty: 1, price: 2200 }], total: 2850 });
});
