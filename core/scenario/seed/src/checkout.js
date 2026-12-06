// Checkout: subtotal, coupon discount, tax on the discounted amount, shipping.
import { subtotal as cartSubtotal, cartWeight } from "./cart.js";
import { applyCoupon } from "./discounts.js";
import { DEFAULT_RATE, taxFor } from "./pricing.js";
import { shippingCost } from "./shipping.js";

export function checkout(cart, { coupon = null, zone = "domestic", rate = DEFAULT_RATE } = {}) {
  if (!cart.lines.length) throw new Error("cart is empty");
  const subtotal = cartSubtotal(cart);
  const discount = coupon ? applyCoupon(subtotal, coupon).discount : 0;
  const taxable = subtotal - discount;
  const tax = taxFor(taxable, rate);
  const shipping = shippingCost(cartWeight(cart), zone, subtotal);
  return { subtotal, discount, tax, shipping, total: taxable + tax + shipping };
}

export function orderFromCheckout(id, cart, totals) {
  return { id, lines: cart.lines.map((l) => ({ sku: l.sku, qty: l.qty, price: l.price })), total: totals.total };
}
