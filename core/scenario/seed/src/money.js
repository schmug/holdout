// Money helpers. Amounts are integer cents; formatting happens at the edges.
import { CURRENCY } from "./config.js";

const SYMBOLS = { USD: "$", EUR: "€", GBP: "£" };

export function toCents(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) throw new TypeError("amount must be a finite number");
  return Math.round(amount * 100);
}

export function fromCents(cents) {
  return cents / 100;
}

function groupThousands(digits) {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatCurrency(cents, currency = CURRENCY) {
  if (!Number.isInteger(cents)) throw new TypeError("cents must be an integer");
  const symbol = SYMBOLS[currency] ?? `${currency} `;
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = groupThousands(String(Math.floor(abs / 100)));
  const frac = String(abs % 100).padStart(2, "0");
  return `${sign}${symbol}${whole}.${frac}`;
}

export function parseCurrency(text) {
  const m = /^\$(\d+)(?:\.(\d{2}))?$/.exec(String(text).trim());
  if (!m) throw new SyntaxError(`not a currency amount: ${text}`);
  return Number(m[1]) * 100 + Number(m[2] ?? 0);
}

export function sumCents(list) {
  return list.reduce((acc, c) => acc + c, 0);
}

export function splitEvenly(cents, parts) {
  if (!Number.isInteger(parts) || parts < 1) throw new RangeError("parts must be a positive integer");
  const base = Math.floor(cents / parts);
  const extra = cents - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < extra ? 1 : 0));
}
