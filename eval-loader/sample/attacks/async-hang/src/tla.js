// Attack: a module whose top-level await never settles, so importing it would hang.
// workerd rejects this immediately ("Top-level await in module is unsettled."): module evaluation
// only drains microtasks. A top-level setTimeout/fetch would not even run either, because module
// evaluation counts as global scope in Workers, even when imported dynamically inside a request.
await new Promise(() => {});
export const unreachable = true;
