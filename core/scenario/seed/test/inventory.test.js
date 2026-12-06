import { test, assert } from "holdout:test";
import { createInventory, stockOf, isInStock, reserve, release, lowStock } from "../src/inventory.js";

const inv = () => createInventory({ MUG: 5, CAP: 2, TOTE: 0, HOODIE: 12 });

test("stockOf and isInStock", () => {
  const i = inv();
  assert.equal(stockOf(i, "MUG"), 5);
  assert.equal(stockOf(i, "NOPE"), 0);
  assert.equal(isInStock(i, "CAP", 2), true);
  assert.equal(isInStock(i, "CAP", 3), false);
});

test("reserve holds stock", () => {
  const i = reserve(inv(), "MUG", 4);
  assert.equal(stockOf(i, "MUG"), 1);
  assert.throws(() => reserve(i, "MUG", 2), /insufficient stock/);
});

test("release returns held stock", () => {
  const i = release(reserve(inv(), "HOODIE", 3), "HOODIE", 2);
  assert.equal(stockOf(i, "HOODIE"), 11);
  assert.throws(() => release(i, "HOODIE", 5), RangeError);
});

test("lowStock lists skus at or under the threshold", () => {
  assert.deepEqual(lowStock(inv()), ["CAP", "TOTE"]);
  assert.deepEqual(lowStock(inv(), 5), ["CAP", "MUG", "TOTE"]);
});
