// Coupons. A coupon gives either a percentage or a fixed amount off the subtotal.
export const COUPONS = {
  SAVE10: { kind: "percent", value: 10 },
  FIVEOFF: { kind: "fixed", value: 500 },
  BIGSPENDER: { kind: "percent", value: 15, minSubtotal: 10000 },
};

export function percentOff(cents, pct) {
  return Math.round((cents * pct) / 100);
}

export function fixedOff(cents, amount) {
  return Math.min(cents, amount);
}

export function applyCoupon(subtotal, code) {
  const coupon = COUPONS[code];
  if (!coupon) throw new Error(`unknown coupon: ${code}`);
  if (coupon.minSubtotal && subtotal < coupon.minSubtotal) return { code, discount: 0 };
  const discount = coupon.kind === "percent" ? percentOff(subtotal, coupon.value) : fixedOff(subtotal, coupon.value);
  return { code, discount };
}

export function bestCoupon(subtotal, codes) {
  let best = null;
  for (const code of codes) {
    const result = applyCoupon(subtotal, code);
    if (!best || result.discount > best.discount) best = result;
  }
  return best;
}
