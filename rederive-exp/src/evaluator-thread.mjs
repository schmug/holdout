// Worker-thread entry for the evaluator (see evaluator.mjs).
import { parentPort } from 'node:worker_threads';
import { runTests, fingerprint, evalCalls } from './evaluator-core.mjs';

const OPS = { runTests, fingerprint, evalCalls };

parentPort.on('message', async ({ id, op, files, calls }) => {
  try {
    const result = await OPS[op](files, calls);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.stack || e) });
  }
});
