#!/usr/bin/env node
// Local dev stack: the Artifacts emulator on :8820 (webhooks -> the Worker's /events) and
// `wrangler dev --local` for the holdout Worker on :8788 (inspector :8829). Ctrl-C stops both.
//
//   npm run dev            (= python3 scripts/reap.py node scripts/dev.mjs)
//   npm run demo           the whole scenario, paced for a screen recording, then stays up
import path from 'node:path';
import { ROOT, startEmulator, startWorker, stop, sleep, PORTS } from './lib/procs.mjs';

const logs = path.join(ROOT, 'results');

let emu, wk;
async function shutdown(code = 0) {
  console.log('\nstopping…');
  const a = await stop(wk);
  const b = await stop(emu);
  console.log(`wrangler: ${a.graceful ? 'graceful' : 'killed'}; emulator: ${b.graceful ? 'graceful' : 'killed'}`);
  process.exit(code);
}
process.removeAllListeners('SIGINT');
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

try {
  emu = await startEmulator({ logFile: path.join(logs, 'dev-emulator.log') });
  console.log(`emulator  ${emu.baseUrl}  (data ${emu.dataDir}, log results/dev-emulator.log)`);
  wk = await startWorker({ logFile: path.join(logs, 'dev-wrangler.log') });
  console.log(`worker    ${wk.url}  (ready in ${wk.startMs} ms, log results/dev-wrangler.log)`);
  console.log(`dashboard ${wk.url}/`);
  console.log('Ctrl-C to stop.');
  for (;;) await sleep(3600_000);
} catch (e) {
  console.error(e?.stack || e);
  await shutdown(1);
}
