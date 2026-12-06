import { test, assert } from "holdout:test";
import { orderLine, salesReport, topProducts } from "../src/report.js";

const ORDERS = [
  { id: "A-1", lines: [{ sku: "MUG", qty: 2, price: 1500 }], total: 3860 },
  { id: "A-2", lines: [{ sku: "TEE-BLK", qty: 3, price: 2000 }, { sku: "MUG", qty: 1, price: 1500 }], total: 8025 },
  { id: "A-3", lines: [{ sku: "CAP", qty: 1, price: 2200 }], total: 3004 },
];

test("orderLine pads the order id", () => assert.equal(orderLine(ORDERS[0]), "A-1      $38.60"));

test("salesReport: header, one line per order, footer", () => {
  const expected = ["Sales report: $148.89 total", "A-1      $38.60", "A-2      $80.25", "A-3      $30.04", "Average order: $49.63"];
  assert.equal(salesReport(ORDERS), expected.join("\n"));
});

test("salesReport with no orders", () => assert.equal(salesReport([]), "Sales report: no orders"));

test("topProducts ranks skus by units sold", () => {
  assert.deepEqual(topProducts(ORDERS, 2), [{ sku: "MUG", qty: 3 }, { sku: "TEE-BLK", qty: 3 }]);
});
