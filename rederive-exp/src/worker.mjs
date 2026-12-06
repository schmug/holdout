// Worker process: runs experiment jobs sent by run.mjs over IPC.
import { runJob } from './integrate.mjs';

process.on('message', async (msg) => {
  if (msg?.type === 'exit') process.exit(0);
  if (msg?.type !== 'job') return;
  try {
    const res = await runJob(msg.job);
    process.send({ type: 'result', id: msg.job.id, ok: true, res });
  } catch (e) {
    process.send({ type: 'result', id: msg.job.id, ok: false, error: String(e?.stack || e) });
  }
});
process.on('disconnect', () => process.exit(0));
process.send({ type: 'ready' });
