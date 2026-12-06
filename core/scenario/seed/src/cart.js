// Shopping cart: a list of lines { sku, name, price, weight, qty }.
import { MAX_QTY_PER_LINE } from "./config.js";

export function createCart() {
  return { lines: [] };
}

export function addItem(cart, product, qty = 1) {
  if (!Number.isInteger(qty) || qty < 1) throw new RangeError("qty must be a positive integer");
  const line = cart.lines.find((l) => l.sku === product.sku);
  const next = (line ? line.qty : 0) + qty;
  if (next > MAX_QTY_PER_LINE) throw new RangeError(`at most ${MAX_QTY_PER_LINE} of one item`);
  if (line) line.qty = next;
  else cart.lines.push({ sku: product.sku, name: product.name, price: product.price, weight: product.weight, qty });
  return cart;
}

export function removeItem(cart, sku) {
  cart.lines = cart.lines.filter((l) => l.sku !== sku);
  return cart;
}

export function setQuantity(cart, sku, qty) {
  const line = cart.lines.find((l) => l.sku === sku);
  if (!line) throw new Error(`not in cart: ${sku}`);
  line.qty = qty;
  return cart;
}

export function itemCount(cart) {
  return cart.lines.reduce((n, l) => n + l.qty, 0);
}

export function subtotal(cart) {
  return cart.lines.reduce((acc, l) => acc + l.price * l.qty, 0);
}

export function cartWeight(cart) {
  return cart.lines.reduce((g, l) => g + l.weight * l.qty, 0);
}
