import { test, assert } from "holdout:test";
import { toCents, fromCents, formatCurrency, parseCurrency, sumCents, splitEvenly } from "../src/money.js";

test("toCents rounds to whole cents", () => {
  assert.equal(toCents(12.34), 1234);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.throws(() => toCents("12"), TypeError);
});

test("fromCents", () => assert.equal(fromCents(1999), 19.99));

test("formatCurrency: symbol, grouping and sign", () => {
  assert.equal(formatCurrency(1234), "$12.34");
  assert.equal(formatCurrency(5), "$0.05");
  assert.equal(formatCurrency(123456789), "$1,234,567.89");
  assert.equal(formatCurrency(-250), "-$2.50");
});

test("formatCurrency: other currencies", () => {
  assert.equal(formatCurrency(1000, "EUR"), "€10.00");
  assert.equal(formatCurrency(1000, "CAD"), "CAD 10.00");
  assert.throws(() => formatCurrency(1.5), TypeError);
});

test("parseCurrency reads plain dollar amounts", () => {
  assert.equal(parseCurrency("$12.34"), 1234);
  assert.equal(parseCurrency("$7"), 700);
  assert.throws(() => parseCurrency("12.34"), SyntaxError);
});

test("sumCents and splitEvenly", () => {
  assert.equal(sumCents([100, 250, 5]), 355);
  assert.deepEqual(splitEvenly(1000, 3), [334, 333, 333]);
  assert.throws(() => splitEvenly(100, 0), RangeError);
});
