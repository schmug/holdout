// Records the paced demo (`npm run demo`) to a video: 1920x1080 WebM from headless Chromium,
// converted to MP4 (1080p and a smaller 720p copy) when ffmpeg is installed.
//
//   npm run record            (= node scripts/record.mjs)
//
// Output: results/video/holdout-demo-1080p.mp4, results/video/holdout-demo-720p.mp4 (or the raw .webm).
// Everything runs locally; the demo stack is stopped (SIGINT, graceful) when the recording ends.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'results', 'video');
fs.mkdirSync(OUT, { recursive: true });

const require = createRequire(import.meta.url);
let chromium = null;
for (const c of [process.env.PLAYWRIGHT_MODULE, '/opt/npm-tools/node_modules/playwright', '/opt/node-tools/node_modules/playwright', 'playwright'].filter(Boolean)) {
  try { chromium = require(c).chromium; break; } catch { /* try the next one */ }
}
if (!chromium) {
  console.error('playwright is not available; set PLAYWRIGHT_MODULE to its path');
  process.exit(1);
}

const pace = process.env.PACE ?? '4000';
const tailMs = Number(process.env.TAIL_MS ?? 8000); // keep filming the final state for a few seconds
const args = ['scripts/reap.py', 'node', 'scripts/e2e.mjs', '--pace', pace, '--batch-timer', pace, '--keep', '--no-screenshot', '--start-delay', '5000'];
const RUN_DIR = path.join(OUT, 'run'); // the paced run's report/transcript; results/e2e-* stay from the last `npm run e2e`
fs.mkdirSync(RUN_DIR, { recursive: true });
const demo = spawn('python3', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], detached: true, env: { ...process.env, HOLDOUT_RESULTS_DIR: RUN_DIR } });

let buffer = '';
const waiters = [];
demo.stdout.on('data', (d) => {
  process.stdout.write(d);
  buffer += d.toString();
  for (const w of [...waiters]) {
    const m = buffer.match(w.re);
    if (m) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  }
});
const waitFor = (re, timeoutMs) => new Promise((resolve, reject) => {
  const m = buffer.match(re);
  if (m) return resolve(m);
  const t = setTimeout(() => reject(new Error(`timed out waiting for ${re}`)), timeoutMs);
  waiters.push({ re, resolve: (x) => { clearTimeout(t); resolve(x); } });
});
let demoExited = false;
const exited = new Promise((r) => demo.on('exit', (code) => { demoExited = true; r(code); }));

let browser;
let videoPath = null;
try {
  const [, url] = await waitFor(/waiting \d+ ms for a viewer: (\S+)/, 120_000);
  browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    recordVideo: { dir: OUT, size: { width: 1920, height: 1080 } },
  });
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  console.log(`[record] filming ${url}`);
  await waitFor(/--keep: dashboard at/, 15 * 60_000);
  await page.waitForTimeout(tailMs);
  const video = page.video();
  await context.close(); // finalizes the WebM
  videoPath = video ? await video.path() : null;
  console.log(`[record] raw video: ${videoPath}`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (!demoExited) {
    // Signal only the reaper: it forwards one SIGINT to e2e.mjs, whose finally block stops wrangler and
    // the emulator gracefully. Signalling the whole group delivers a second SIGINT that kills e2e.mjs
    // mid-cleanup and orphans wrangler (wrangler runs in its own process group).
    try { process.kill(demo.pid, 'SIGINT'); } catch { /* already gone */ }
    const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('timeout'), 45_000))]);
    if (code === 'timeout') { try { process.kill(-demo.pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}

if (videoPath && fs.existsSync(videoPath)) {
  const raw = path.join(OUT, 'holdout-demo.webm');
  fs.renameSync(videoPath, raw);
  const ff = spawnSync('ffmpeg', ['-version']);
  if (ff.status === 0) {
    const enc = (out, vf, crf) => spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out], { stdio: 'inherit' });
    enc(path.join(OUT, 'holdout-demo-1080p.mp4'), 'fps=30', 24);
    enc(path.join(OUT, 'holdout-demo-720p.mp4'), 'fps=30,scale=1280:-2', 26);
  }
  for (const f of fs.readdirSync(OUT)) console.log(`[record] ${path.join(OUT, f)} ${(fs.statSync(path.join(OUT, f)).size / 1e6).toFixed(1)} MB`);
} else {
  console.error('[record] no video was produced');
  process.exitCode = 1;
}
