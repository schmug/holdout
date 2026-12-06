// Small text helpers used by the catalog and reports.
export function slugify(text) {
  return String(text)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function titleCase(text) {
  return String(text)
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

export function truncate(text, max, suffix = "...") {
  if (text.length <= max) return text;
  const cut = Math.max(0, max - suffix.length);
  return text.slice(0, cut).trimEnd() + suffix;
}

export function padRight(text, width) {
  const s = String(text);
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

export function padLeft(text, width) {
  const s = String(text);
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

export function pluralize(word, count) {
  return count === 1 ? word : `${word}s`;
}
