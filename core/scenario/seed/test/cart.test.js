import { test, assert } from "holdout:test";
import { findProduct } from "../src/catalog.js";
import { createCart, addItem, removeItem, setQuantity, itemCount, subtotal, cartWeight } from "../src/cart.js";

const mugAndTees = () => addItem(addItem(createCart(), findProduct("MUG"), 1), findProduct("TEE-BLK"), 2);

test("addItem merges lines for the same sku", () => {
  const cart = addItem(mugAndTees(), findProduct("MUG"), 2);
  assert.equal(cart.lines.length, 2);
  assert.equal(cart.lines[0].qty, 3);
});

test("addItem validates quantities", () => {
  assert.throws(() => addItem(createCart(), findProduct("MUG"), 0), RangeError);
  assert.throws(() => addItem(createCart(), findProduct("MUG"), 11), RangeError);
});

test("removeItem", () => assert.deepEqual(removeItem(mugAndTees(), "MUG").lines.map((l) => l.sku), ["TEE-BLK"]));

test("setQuantity changes a line", () => {
  const cart = setQuantity(mugAndTees(), "MUG", 3);
  assert.equal(cart.lines[0].qty, 3);
  assert.throws(() => setQuantity(mugAndTees(), "HOODIE", 1), /not in cart/);
});

test("itemCount, subtotal and weight", () => {
  const cart = mugAndTees();
  assert.equal(itemCount(cart), 3);
  assert.equal(subtotal(cart), 5500);
  assert.equal(cartWeight(cart), 750);
});
