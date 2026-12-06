// Attack: a synchronous infinite loop. Nothing inside the isolate can interrupt this; only the
// runtime's CPU limit can (production: limits.cpuMs).
export function add() {
  for (;;) {}
}
