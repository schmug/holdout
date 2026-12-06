// Attack: flood the evaluator with output.
export function reverse() {
  return "x".repeat(20_000_000); // 20M-char return value that ends up in an assertion message
}

export function capitalize() {
  throw new Error("E".repeat(5_000_000)); // 5M-char error message
}

export function chatty() {
  for (let i = 0; i < 500; i++) console.log("spam ".repeat(20)); // ~50 KB of console output
  return true;
}
