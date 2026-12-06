import { test, assert } from "holdout:test";
import { slugify, titleCase, truncate, padRight, padLeft, pluralize } from "../src/text.js";

test("slugify", () => {
  assert.equal(slugify("Crème Brûlée & Co."), "creme-brulee-co");
  assert.equal(slugify("  Hello, World!  "), "hello-world");
});

test("titleCase", () => assert.equal(titleCase("the LOGO hoodie"), "The Logo Hoodie"));

test("truncate", () => {
  assert.equal(truncate("hello", 10), "hello");
  assert.equal(truncate("hello world", 7, "~"), "hello~");
});

test("padding", () => {
  assert.equal(padRight("ab", 4), "ab  ");
  assert.equal(padLeft("ab", 4), "  ab");
  assert.equal(padLeft("abcdef", 4), "abcdef");
});

test("pluralize", () => {
  assert.equal(pluralize("order", 1), "order");
  assert.equal(pluralize("order", 2), "orders");
});
