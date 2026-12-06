// Tax and unit pricing.
export const DEFAULT_RATE = 0.07;

const BULK_TIERS = [
  { minQty: 10, off: 0.1 },
  { minQty: 5, off: 0.05 },
];

export function taxFor(cents, rate = DEFAULT_RATE) {
  if (rate < 0 || rate > 1) throw new RangeError("rate must be between 0 and 1");
  return Math.round(cents * rate);
}

export function priceWithTax(cents, rate = DEFAULT_RATE) {
  return cents + taxFor(cents, rate);
}

export function bulkUnitPrice(price, qty) {
  const tier = BULK_TIERS.find((t) => qty >= t.minQty);
  return tier ? Math.round(price * (1 - tier.off)) : price;
}
