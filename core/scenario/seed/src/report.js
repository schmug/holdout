// Sales reports over completed orders { id, lines: [{ sku, qty, price }], total }.
import { formatCurrency } from "./money.js";
import { mean, sum } from "./stats.js";
import { padRight } from "./text.js";

export function orderLine(order) {
  return `${padRight(order.id, 8)} ${formatCurrency(order.total)}`;
}

export function salesReport(orders) {
  if (!orders.length) return "Sales report: no orders";
  const totals = orders.map((o) => o.total);
  const header = `Sales report: ${formatCurrency(sum(totals))} total`;
  const lines = orders.map(orderLine);
  const footer = `Average order: ${formatCurrency(Math.round(mean(totals)))}`;
  return [header, ...lines, footer].join("\n");
}

export function topProducts(orders, n = 3) {
  const units = {};
  for (const o of orders) for (const l of o.lines) units[l.sku] = (units[l.sku] ?? 0) + l.qty;
  return Object.entries(units)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([sku, qty]) => ({ sku, qty }));
}
