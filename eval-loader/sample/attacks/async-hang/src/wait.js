// Attack: never finish, without burning CPU.
export function never() {
  return new Promise(() => {}); // no pending I/O at all
}

export function oneHourTimer() {
  return new Promise((resolve) => setTimeout(resolve, 3_600_000)); // pending timer keeps the request "alive"
}
