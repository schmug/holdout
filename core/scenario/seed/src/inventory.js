// Stock levels per sku, with reservations for open checkouts.
import { LOW_STOCK_THRESHOLD } from "./config.js";

export function createInventory(entries) {
  return { stock: { ...entries }, reserved: {} };
}

export function stockOf(inv, sku) {
  return (inv.stock[sku] ?? 0) - (inv.reserved[sku] ?? 0);
}

export function isInStock(inv, sku, qty = 1) {
  return stockOf(inv, sku) >= qty;
}

export function reserve(inv, sku, qty) {
  if (!isInStock(inv, sku, qty)) throw new Error(`insufficient stock for ${sku}`);
  inv.reserved[sku] = (inv.reserved[sku] ?? 0) + qty;
  return inv;
}

export function release(inv, sku, qty) {
  const held = inv.reserved[sku] ?? 0;
  if (qty > held) throw new RangeError(`only ${held} reserved for ${sku}`);
  inv.reserved[sku] = held - qty;
  return inv;
}

export function lowStock(inv, threshold = LOW_STOCK_THRESHOLD) {
  return Object.keys(inv.stock)
    .filter((sku) => stockOf(inv, sku) <= threshold)
    .sort();
}
