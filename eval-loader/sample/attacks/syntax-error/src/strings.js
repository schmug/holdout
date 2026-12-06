// Robustness: a syntax error in one attempt module.
export function capitalize(s) {
  return s ? s[0].toUpperCase() + s.slice(1) : s
// missing closing brace
