// Page-side helpers shared by the local-first dictation smokes.
import { pollUntil } from './lib.mjs';

/** Live dictation on (the server engine), two-pass as asked. */
export async function setLiveDictation(page, { twoPass = true } = {}) {
  await page.evaluate(async (tp) => {
    const settings = await import('/build/settings.mjs');
    settings.set('streamingEngine', 'server');
    settings.set('dictateRealtime', true);
    settings.set('dictationTwoPass', tp);
    const ta = document.getElementById('composer-input');
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, twoPass);
}

/** Tap the mic (live dictation) with the chime log armed; the page's clock at the tap. */
export async function tapLiveDictation(page, cursor = 0) {
  return page.evaluate((c) => {
    window.__TEST_FEEDBACK_LOG__ = [];
    const at = Date.now();
    void window.__micDispatch('tap', c);
    return at;
  }, cursor);
}

/** In-page: the live waveform canvas, or null until it draws voiced bars.
 *  `sig` changes as the bars scroll; `voiced` counts tall-bar pixels. */
export function waveformSnapshot() {
  const c = document.querySelector('.memo-bar.dictation-bar[data-mode="live"] canvas.memo-wave');
  if (!c || c.hidden || !c.width || !c.height) return null;
  const ctx = c.getContext('2d');
  const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
  let voiced = 0;
  let sig = 0;
  // Rows in the outer quarters are only painted by a voiced (tall) bar.
  for (let y = 0; y < height; y++) {
    if (y > height * 0.25 && y < height * 0.75) continue;
    for (let x = 0; x < width; x++) {
      const a = data[(y * width + x) * 4 + 3];
      if (a > 128) { voiced++; sig = (sig * 31 + x * 7 + y) >>> 0; }
    }
  }
  return voiced > 0 ? { voiced, sig } : null;
}

export const composerValue = (page) => page.evaluate(() => document.getElementById('composer-input')?.value ?? '');

/** Wait until live dictation is recording (the row's waveform is up). */
export async function waitRecording(page, label) {
  await pollUntil(page, async () => {
    const d = await import('/build/audio/realtime/dictate.mjs');
    const st = document.querySelector('.memo-bar.dictation-bar[data-mode="live"] .memo-status');
    return d.isActive() && st && st.hidden;
  }, undefined, { timeout: 8_000, label: `${label}: live dictation never started recording` });
}

/** Wait until the dictation is over and its row is gone. */
export async function waitDictationOver(page, label, timeout = 20_000) {
  await pollUntil(page, async () => {
    const d = await import('/build/audio/realtime/dictate.mjs');
    return !d.isActive() && !document.querySelector('.memo-bar');
  }, undefined, { timeout, label: `${label}: the dictation should be over and its row gone` });
}
