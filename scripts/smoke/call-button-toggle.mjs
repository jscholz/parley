// Pin the call button (btn-call) during a call: ONE way to end a call, the
// call bar's End (owner, box round 1).
//
// Turn-based with Live transcription off (Advanced; the synced
// `dictateRealtime`) arms Listen: the whole turn is recorded and
// transcribed when you stop (src/audio/realtime/callStyle.ts).
//
// Asserts:
//   1. #btn-call exists in the composer.
//   2. Tap btn-call → Listen arms (no WebRTC); the button reads in-call;
//      the call bar shows "Live call · turn-based" with End.
//   3. Tap btn-call again → Listen stays armed; the call options open
//      instead (no toggle-to-end). Esc and the mic leave it armed too.
//   4. The call's recorder bar has no trash (no second way out).
//   5. The call bar's End → Listen disarms; the button reads idle again.

import { resetServerSettings } from './lib.mjs';

export const NAME = 'call-button-toggle';
export const DESCRIPTION = 'btn-call: a tap starts a turn-based call (Listen); a tap during the call opens the options, never ends it; Esc and the mic do not end it; the call bar End does';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

/** Synthesize a tap on btn-call. The button uses pointerdown (no
 *  state machine, no PTT) — element.click() doesn't fire its handler. */
async function tap(page, id, { afterPrevTapMs = 0 } = {}) {
  if (afterPrevTapMs > 0) await page.waitForTimeout(afterPrevTapMs);
  await page.evaluate((i) => {
    const btn = document.getElementById(i);
    if (!btn) throw new Error(`tap: #${i} not found`);
    const opts = { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 };
    btn.dispatchEvent(new PointerEvent('pointerdown', opts));
  }, id);
}

export default async function run({ page, log, fail, url }) {
  // Turn-based, transcribed when you stop: Listen.
  await resetServerSettings(page, { dictateRealtime: false, liveVoice: false });
  // Real getUserMedia comes via Chromium's --use-fake-device-for-media-stream
  // launch flag. `?listen_mock_mic=1` arms the synthetic-frames hook so
  // turn-based Listen's silence/sendword detection has predictable input.
  const load = async () => {
    await page.goto(`${url}/?listen_mock_mic=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#composer-input', { timeout: 15_000 });
    await page.waitForFunction(() => /Connected/.test(document.body.innerText), null, { timeout: 15_000, polling: 250 });
  };
  await load();
  await page.evaluate(() => { localStorage.removeItem('parley.callStyle'); localStorage.setItem('parley.callStyle.v2', 'turn-based'); });
  await load();

  // 1.
  if (await page.locator('#btn-call').count() < 1) fail('expected #btn-call to be present in composer');
  log('btn-call present in composer ✓');

  // 2.
  await tap(page, 'btn-call');
  await page.waitForFunction(() => (window).__listen && (window).__listen.state === 'armed', null, { timeout: 5_000, polling: 100 });
  await page.waitForFunction(() => document.getElementById('btn-call').classList.contains('in-call')
    && !document.getElementById('call-pill').hidden
    && document.getElementById('call-pill-title').textContent === 'Live call · turn-based', null, { timeout: 4_000, polling: 100 });
  log('btn-call → Listen armed; the button reads in-call; the call bar says Live call · turn-based ✓');

  // 3.
  await tap(page, 'btn-call', { afterPrevTapMs: 300 });
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({ state: (window).__listen?.state, menu: !document.getElementById('call-mode-menu').hidden || document.querySelector('.call-mode-wrap')?.dataset.empty === '1' }));
  if (after.state !== 'armed') fail(`a tap during the call must not end it: listen=${after.state}`);
  if (!after.menu) fail('a tap during the call must open the call options (when there are any)');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await tap(page, 'btn-mic', { afterPrevTapMs: 200 });
  await page.waitForTimeout(400);
  const still = await page.evaluate(() => (window).__listen?.state);
  if (still !== 'armed') fail(`Esc or the mic ended the call: listen=${still}`);
  log('a tap on the call button opens the options; Esc and the mic leave the call up ✓');

  // 4.
  const bar = await page.evaluate(() => ({ bar: !!document.querySelector('.composer .memo-bar'), trash: !!document.querySelector('.composer .memo-bar .memo-trash') }));
  if (bar.trash) fail(`the call's recorder bar must have no trash (a second way out): ${JSON.stringify(bar)}`);
  log('the call bar has no trash ✓');

  // 5.
  await page.click('#call-pill-end');
  await page.waitForFunction(() => !(window).__listen || (window).__listen.state === 'idle', null, { timeout: 5_000, polling: 100 });
  await page.waitForFunction(() => !document.getElementById('btn-call').classList.contains('in-call'), null, { timeout: 3_000, polling: 100 });
  log('the call bar End ends the call ✓');

  await page.evaluate(() => localStorage.removeItem('parley.callStyle.v2'));
  await resetServerSettings(page);
}
