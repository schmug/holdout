// Shipping cost by weight and zone. Domestic orders over the threshold ship free.
import { FREE_SHIPPING_THRESHOLD } from "./config.js";

export const ZONES = {
  domestic: { base: 500, perKg: 150, freeAboveThreshold: true },
  international: { base: 1500, perKg: 400, freeAboveThreshold: false },
};

export function billableKg(weightGrams) {
  return Math.max(1, Math.ceil(weightGrams / 1000));
}

export function shippingCost(weightGrams, zone = "domestic", orderValue = 0) {
  const z = ZONES[zone];
  if (!z) throw new Error(`unknown zone: ${zone}`);
  if (z.freeAboveThreshold && orderValue >= FREE_SHIPPING_THRESHOLD) return 0;
  return z.base + z.perKg * billableKg(weightGrams);
}
