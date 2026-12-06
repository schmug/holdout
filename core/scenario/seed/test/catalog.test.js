import { test, assert } from "holdout:test";
import { PRODUCTS, findProduct, productsByTag, searchProducts } from "../src/catalog.js";

test("findProduct", () => {
  assert.equal(findProduct("MUG").price, 1500);
  assert.throws(() => findProduct("NOPE"), /unknown sku/);
});

test("skus are unique", () => assert.equal(new Set(PRODUCTS.map((p) => p.sku)).size, PRODUCTS.length));

test("productsByTag", () => assert.deepEqual(productsByTag("kitchen"), ["MUG", "BOTTLE"]));

test("searchProducts matches names and tags", () => {
  assert.deepEqual(searchProducts("Black Tee"), ["TEE-BLK"]);
  assert.deepEqual(searchProducts("Accessories"), ["CAP", "TOTE", "STICKERS"]);
  assert.deepEqual(searchProducts("  "), []);
});
