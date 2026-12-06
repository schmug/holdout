#!/usr/bin/env node
// Screenshot the dashboard at 1920x1080 with a locally installed Playwright + Chromium (dev aid
// for checking legibility in a screen recording). Optional: does nothing if Playwright is absent.
//
//   node scripts/screenshot.mjs http://127.0.0.1:8788/?project=demo results/dashboard.png [waitMs]
import { createRequire } from 'node:module';
import fs from 'node:fs';

const [url = 'http://127.0.0.1:8788/', out = 'results/dashboard.png', waitMs = '1500'] = process.argv.slice(2);
const candidates = [process.env.PLAYWRIGHT_MODULE, '/opt/node-tools/node_modules/playwright', 'playwright'].filter(Boolean);
let chromium = null;
for (const c of candidates) {
  try {
    chromium = createRequire(import.meta.url)(c).chromium;
    break;
  } catch {}
}
if (!chromium) {
  console.log('playwright not available; skipping screenshot');
  process.exit(0);
}
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync('/opt/pw-browsers')) process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/pw-browsers';
const browser = await chromium.launch({ args: ['--no-proxy-server'] });
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(Number(waitMs));
  await page.screenshot({ path: out });
  console.log(`saved ${out}${errors.length ? `; page errors: ${errors.join(' | ')}` : ''}`);
} finally {
  await browser.close();
}
