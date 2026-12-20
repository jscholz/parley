// Composer "Camera" on a desktop browser (src/photoCapture.ts): the + menu
// shows Camera, it opens a dialog with a live preview (Chromium's fake
// camera), the shutter + "Use photo" add an image chip like a picked file,
// and every way of closing the dialog stops every track.
//
// SHOT_DIR=<dir> also writes the review screenshots (deviceScaleFactor 2,
// light + dark).

import { mkdirSync } from 'node:fs';
import { waitForReady, pollUntil, assert } from './lib.mjs';

export const NAME = 'composer-camera-photo';
export const DESCRIPTION = 'Desktop composer Camera: + menu item → camera dialog (fake device) → capture → Use photo adds an image chip; close/Esc/denied/hidden stop all tracks';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const SHOT_DIR = process.env.SHOT_DIR || '';

// Record every stream getUserMedia hands out, so "all tracks stopped" is
// checkable from the page.
async function trackStreams(page) {
  await page.evaluate(() => {
    if (window.__camStreams) return;
    window.__camStreams = [];
    const md = navigator.mediaDevices;
    const orig = md.getUserMedia.bind(md);
    md.getUserMedia = async (c) => { const s = await orig(c); window.__camStreams.push(s); return s; };
  });
}
const liveTracks = (page) => page.evaluate(() =>
  (window.__camStreams || []).flatMap((s) => s.getTracks()).filter((t) => t.readyState === 'live').length);
const streamCount = (page) => page.evaluate(() => (window.__camStreams || []).length);
const dialogOpen = (page) => page.evaluate(() => !!document.querySelector('.photo-cap'));

async function openDialog(page) {
  await page.click('#btn-plus');
  await pollUntil(page, () => !document.getElementById('plus-menu').hidden, null, { label: '+ menu did not open' });
  // The vision gate re-disables the item after attachments change; it is not under test here.
  await page.evaluate(() => { document.getElementById('btn-camera').disabled = false; });
  await page.click('#btn-camera');
  await pollUntil(page, () => !!document.querySelector('.photo-cap'), null, { label: 'camera dialog did not open' });
}
const previewLive = (page) => pollUntil(page, () => {
  const v = document.querySelector('.photo-cap-video');
  return !!v && v.videoWidth > 0 && !document.querySelector('.photo-cap-shutter').disabled;
}, null, { timeout: 10_000, label: 'preview never produced a frame' });

async function shot(page, name) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png` });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await trackStreams(page);
  if (SHOT_DIR) {   // review screenshots: 2x, chosen theme
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, process.env.SHOT_THEME || 'light');
  }
  // The model gate (vision) is not what this scenario tests.
  await page.evaluate(() => { for (const id of ['btn-attach', 'btn-camera']) document.getElementById(id).disabled = false; });

  // 0. The vision gate's disabled state wins: a disabled Camera opens nothing.
  await page.evaluate(() => { document.getElementById('btn-camera').disabled = true; });
  await page.click('#btn-plus');
  await page.evaluate(() => document.getElementById('btn-camera').click());
  assert(!(await dialogOpen(page)) && (await streamCount(page)) === 0, 'a disabled Camera item must not open the dialog or the camera');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { document.getElementById('btn-camera').disabled = false; });

  // 1. Desktop: Camera is in the menu (visible, not touch-only).
  await page.click('#btn-plus');
  const visible = await page.evaluate(() => { const b = document.getElementById('btn-camera'); return b.offsetParent !== null; });
  assert(visible, 'Camera item must be visible in the + menu on desktop');
  log('Camera shows in the + menu on desktop ✓');
  await page.click('#btn-plus');   // close

  // 2. Open → preview → capture → review → Use photo → chip.
  await page.click('#btn-plus');
  await shot(page, 'menu-desktop--' + (process.env.SHOT_THEME || 'light'));
  await page.keyboard.press('Escape');
  await openDialog(page);
  await previewLive(page);
  assert(await liveTracks(page) === 1, 'one live video track while the dialog is open');
  const hasAudio = await page.evaluate(() => window.__camStreams.some((s) => s.getAudioTracks().length > 0));
  assert(!hasAudio, 'the camera dialog must not ask for audio');
  await shot(page, 'dialog-live--' + (process.env.SHOT_THEME || 'light'));
  await page.click('.photo-cap-shutter');
  await pollUntil(page, () => !document.querySelector('.photo-cap-shot')?.hidden && !!document.querySelector('.photo-cap-shot')?.src, null, { label: 'no review image after capture' });
  assert(await liveTracks(page) === 0, 'the camera is released while reviewing');
  await shot(page, 'dialog-captured--' + (process.env.SHOT_THEME || 'light'));
  // Retake brings the camera back; capture again.
  await page.click('.photo-cap-retake');
  await previewLive(page);
  assert(await liveTracks(page) === 1, 'Retake restarts exactly one camera');
  await page.click('.photo-cap-shutter');
  await pollUntil(page, () => !document.querySelector('.photo-cap-use').hidden, null, { label: 'Use photo not offered' });
  await page.click('.photo-cap-use');
  await pollUntil(page, () => !document.querySelector('.photo-cap'), null, { label: 'dialog did not close on Use photo' });
  await pollUntil(page, () => document.querySelectorAll('#composer-attachments .attachment-chip img').length === 1, null, { label: 'no image chip in the composer after Use photo' });
  const meta = await page.evaluate(async () => {
    const mod = await import('/build/attachments.mjs');
    const a = mod.getPending()[0];
    return { type: a.mimeType, name: a.fileName };
  });
  assert(meta.type === 'image/jpeg' && /^photo-\d{8}-\d{6}\.jpg$/.test(meta.name), `attachment is a JPEG photo (got ${JSON.stringify(meta)})`);
  assert(await liveTracks(page) === 0, 'all tracks stopped after Use photo');
  log(`capture → retake → Use photo → image chip (${meta.name}); tracks 0 ✓`);

  // 3. Esc, ✕ and a hidden page all stop the camera.
  await openDialog(page); await previewLive(page);
  await page.keyboard.press('Escape');
  await pollUntil(page, () => !document.querySelector('.photo-cap'), null, { label: 'Esc did not close the dialog' });
  assert(await liveTracks(page) === 0, 'Esc stops all tracks');
  await openDialog(page); await previewLive(page);
  await page.click('.photo-cap-close');
  await pollUntil(page, () => !document.querySelector('.photo-cap'), null, { label: '✕ did not close the dialog' });
  assert(await liveTracks(page) === 0, '✕ stops all tracks');
  await openDialog(page); await previewLive(page);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await pollUntil(page, () => !document.querySelector('.photo-cap'), null, { label: 'a hidden page did not close the dialog' });
  assert(await liveTracks(page) === 0, 'a hidden page stops all tracks');
  await page.evaluate(() => { delete document.hidden; });
  log('Esc, ✕ and page-hidden each close the dialog and stop every track ✓');

  // 4. Close during an in-flight getUserMedia: the late stream is released.
  await page.evaluate(() => {
    const md = navigator.mediaDevices;
    const orig = md.getUserMedia.bind(md);
    window.__origGum = orig;
    md.getUserMedia = async (c) => { await new Promise((r) => setTimeout(r, 600)); const s = await orig(c); window.__camStreams.push(s); return s; };
  });
  const before = await streamCount(page);
  await openDialog(page);
  await page.keyboard.press('Escape');
  await pollUntil(page, (n) => document.querySelector('.photo-cap') === null && window.__camStreams.length > n, before, { label: 'the slow getUserMedia never resolved' });
  assert(await liveTracks(page) === 0, 'a stream that arrives after close must be stopped (race)');
  log('close during a pending getUserMedia leaves no live track ✓');

  // 5. Permission denied → inline message + "Choose a file instead".
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { const e = new Error('denied'); e.name = 'NotAllowedError'; throw e; };
  });
  await openDialog(page);
  await pollUntil(page, () => { const m = document.querySelector('.photo-cap-msg'); return m && !m.hidden; }, null, { label: 'no inline message when permission is denied' });
  const text = await page.evaluate(() => document.querySelector('.photo-cap-msg-text').textContent);
  assert(/blocked/i.test(text), `denied message (got ${text})`);
  await shot(page, 'dialog-denied--' + (process.env.SHOT_THEME || 'light'));
  const picker = page.waitForEvent('filechooser', { timeout: 5000 });
  await page.click('.photo-cap-fallback');
  await picker;
  assert(!(await dialogOpen(page)), 'the dialog closes on "Choose a file instead"');
  log('permission denied → inline message; fallback opens the file picker ✓');
}
