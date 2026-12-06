// The product catalog. Prices in cents, weights in grams.
import { slugify } from "./text.js";

export const PRODUCTS = [
  { sku: "TEE-BLK", name: "Black Tee", price: 2000, weight: 200, tags: ["apparel"] },
  { sku: "TEE-WHT", name: "White Tee", price: 2000, weight: 200, tags: ["apparel"] },
  { sku: "HOODIE", name: "Logo Hoodie", price: 4500, weight: 600, tags: ["apparel"] },
  { sku: "CAP", name: "Dad Cap", price: 2200, weight: 150, tags: ["apparel", "accessories"] },
  { sku: "MUG", name: "Enamel Mug", price: 1500, weight: 350, tags: ["kitchen"] },
  { sku: "BOTTLE", name: "Steel Bottle", price: 2600, weight: 400, tags: ["kitchen"] },
  { sku: "TOTE", name: "Canvas Tote", price: 1800, weight: 250, tags: ["accessories"] },
  { sku: "STICKERS", name: "Sticker Pack", price: 500, weight: 50, tags: ["accessories"] },
  { sku: "NOTEBOOK", name: "Dot Notebook", price: 1200, weight: 300, tags: ["stationery"] },
  { sku: "POSTER", name: "Launch Poster", price: 3000, weight: 200, tags: ["prints"] },
];

export function findProduct(sku) {
  const p = PRODUCTS.find((x) => x.sku === sku);
  if (!p) throw new Error(`unknown sku: ${sku}`);
  return p;
}

export function productsByTag(tag) {
  return PRODUCTS.filter((p) => p.tags.includes(tag)).map((p) => p.sku);
}

export function searchProducts(query) {
  const q = slugify(query);
  if (!q) return [];
  return PRODUCTS.filter((p) => slugify(p.name).includes(q) || p.tags.includes(q)).map((p) => p.sku);
}
