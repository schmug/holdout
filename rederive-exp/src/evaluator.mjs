// Evaluation API used everywhere: runTests(files), fingerprint(files), evalCalls(files, calls).
//
// The actual work (evaluator-core.mjs) loads each tree's ES modules with
// vm.SourceTextModule. Node never frees SourceTextModule instances (measured here: every
// instance stays reachable even after forced GC, ~10 KB per module), and the sweep creates
// hundreds of thousands of them. So the core runs in a worker thread that is replaced
// after RECYCLE_AFTER evaluations: terminating the thread tears down its V8 isolate and
// reclaims everything, while module semantics stay exactly V8's.

import { Worker } from 'node:worker_threads';

const RECYCLE_AFTER = 250;
const THREAD_URL = new URL('./evaluator-thread.mjs', import.meta.url);

let current = null; // { worker, used, pending: Map }
let seq = 0;

function spawn() {
  const worker = new Worker(THREAD_URL, {
    execArgv: [...new Set([...process.execArgv.filter((a) => !a.startsWith('--max-old-space-size')), '--experimental-vm-modules', '--no-warnings'])],
    resourceLimits: { maxOldGenerationSizeMb: 1024 },
  });
  const slot = { worker, used: 0, pending: new Map(), retired: false };
  worker.on('message', ({ id, ok, result, error }) => {
    const p = slot.pending.get(id);
    if (!p) return;
    slot.pending.delete(id);
    if (ok) p.resolve(result); else p.reject(new Error(error));
    if (slot.pending.size === 0) {
      if (slot.retired) worker.terminate();
      else worker.unref();
    }
  });
  worker.on('error', (e) => {
    for (const p of slot.pending.values()) p.reject(e);
    slot.pending.clear();
    if (current === slot) current = null;
  });
  worker.on('exit', () => {
    for (const p of slot.pending.values()) p.reject(new Error('evaluator thread exited'));
    slot.pending.clear();
    if (current === slot) current = null;
  });
  worker.unref();
  return slot;
}

function call(op, files, calls) {
  if (!current || current.used >= RECYCLE_AFTER) {
    if (current) {
      current.retired = true;
      if (current.pending.size === 0) current.worker.terminate();
    }
    current = spawn();
  }
  const slot = current;
  slot.used++;
  const id = ++seq;
  return new Promise((resolve, reject) => {
    slot.pending.set(id, { resolve, reject });
    slot.worker.ref(); // keep the process alive while a result is outstanding
    slot.worker.postMessage({ id, op, files, calls });
  });
}

export const runTests = (files) => call('runTests', files);
export const fingerprint = (files) => call('fingerprint', files);
export const evalCalls = (files, calls) => call('evalCalls', files, calls);

export async function shutdownEvaluator() {
  if (current) {
    const w = current.worker;
    current = null;
    await w.terminate();
  }
}
