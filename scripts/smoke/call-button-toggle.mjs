// Pin the call button (btn-call) tap-to-toggle behavior + the call-style
// picker's transport switch.
//
// Tap behavior depends on this device's call style (the picker at the top
// of the call options menu; src/audio/realtime/callStyle.ts). A device
// that never picked inherits the old synced `realtime` switch:
//
//   realtime=false (the smoke reset) → Turn-based → arms Listen
//   Streaming                        → opens a WebRTC call
//
// Tapping btn-call again while a call is active ends it.
//
// Asserts:
//   1. #btn-call exists in the composer.
//   2. The picker is in #call-mode-menu; Turn-based is checked
//      (migrated from realtime=false), Streaming is not.
//   3. Tap btn-call → window.__listen.state goes armed (no WebRTC).
//   4. Tap again → Listen disarms.
//   5. Pick Streaming while Listen is armed → Listen disarms (the user's
//      intent — switch transport — wins) and the pick is stored per device.

import { resetServerSettings } from './lib.mjs';

export const NAME = 'call-button-toggle';
export const DESCRIPTION = 'btn-call tap-to-toggle: Turn-based arms Listen, picking Streaming disarms it, tap-again ends';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

/** Synthesize a tap on btn-call. The button uses pointerdown (no
 *  state machine, no PTT) — element.click() doesn't fire its handler. */
async function tapCall(page, { afterPrevTapMs = 0 } = {}) {
  if (afterPrevTapMs > 0) await page.waitForTimeout(afterPrevTapMs);
  await page.evaluate(() => {
    const btn = document.getElementById('btn-call');
    if (!btn) throw new Error('tapCall: #btn-call not found');
    const opts = { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 };
    btn.dispatchEvent(new PointerEvent('pointerdown', opts));
  });
}

export default async function run({ page, log, fail, url }) {
  // Reset server-side settings to defaults — proxy yaml is shared
  // across smoke runs and a prior scenario could have left realtime=true.
  await resetServerSettings(page);
  // Real getUserMedia comes via Chromium's --use-fake-device-for-media-stream
  // launch flag. `?listen_mock_mic=1` arms the synthetic-frames hook so
  // turn-based Listen's silence/sendword detection has predictable input.
  await page.goto(`${url}/?listen_mock_mic=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#composer-input', { timeout: 15_000 });
  await page.waitForFunction(
    () => /Connected/.test(document.body.innerText),
    null,
    { timeout: 15_000, polling: 250 },
  );

  // 1. btn-call exists.
  const btnCall = await page.locator('#btn-call').count();
  if (btnCall < 1) fail('expected #btn-call to be present in composer');
  log('btn-call present in composer ✓');

  // 2. Open the call-menu chevron: the call-style picker is IN that menu
  //    (the one options menu since 2026-12-16; since 2026-12-20 the old
  //    "Live call" switch is the Turn-based / Streaming / Duplex picker,
  //    per device — src/audio/realtime/callStyle.ts).
  await page.evaluate(() => {
    const btn = document.getElementById('btn-call-mode');
    btn?.click();
  });
  const tbSel = '#call-mode-menu [data-call-style="turn-based"]';
  const rtSel = '#call-mode-menu [data-call-style="streaming"]';
  await page.waitForSelector(rtSel, { timeout: 5_000 });

  // 3. This device never picked: the old synced switch (realtime=false,
  //    reset above) means Turn-based.
  const initial = await page.evaluate(([a, b]) => [document.querySelector(a)?.getAttribute('aria-checked'), document.querySelector(b)?.getAttribute('aria-checked')], [tbSel, rtSel]);
  if (initial[0] !== 'true' || initial[1] !== 'false') fail(`expected Turn-based checked (migrated from realtime=false), got ${JSON.stringify(initial)}`);
  log('call-style picker present in #call-mode-menu; Turn-based migrated from the old switch ✓');

  // 4. Tap btn-call with realtime=false → Listen arms.
  await tapCall(page);
  await page.waitForFunction(
    () => (window).__listen && (window).__listen.state === 'armed',
    null,
    { timeout: 5_000, polling: 100 },
  );
  log('btn-call → Listen armed (realtime OFF default) ✓');

  // 5. Tap btn-call again → Listen disarms. No double-tap guard on
  //    btn-call (calls don't have the gesture state machine), but a
  //    short pause keeps the test deterministic.
  await tapCall(page, { afterPrevTapMs: 200 });
  await page.waitForFunction(
    () => !(window).__listen || (window).__listen.state === 'idle',
    null,
    { timeout: 3_000, polling: 100 },
  );
  log('btn-call tap-when-armed disarms Listen ✓');

  // 6. Pick Streaming while Listen is armed → Listen disarms (intent
  //    preservation: user wants WebRTC, not turn-based). Tap a third
  //    time to re-arm; capture mutex needs a beat to fully release
  //    after disarm before re-acquire works cleanly.
  await tapCall(page, { afterPrevTapMs: 500 });
  await page.waitForFunction(
    () => (window).__listen && (window).__listen.state === 'armed',
    null,
    { timeout: 10_000, polling: 100 },
  );
  // Click the Streaming row (in-page, through its bound handler).
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`${sel} not found`);
    el.click();
  }, rtSel);
  await page.waitForFunction(
    (sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'true',
    rtSel,
    { timeout: 3_000, polling: 50 },
  );
  await page.waitForFunction(
    () => !(window).__listen || (window).__listen.state === 'idle',
    null,
    { timeout: 3_000, polling: 100 },
  );
  const stored = await page.evaluate(() => localStorage.getItem('parley.callStyle'));
  if (stored !== 'streaming') fail(`the pick must be stored on this device, got ${stored}`);
  log('picking Streaming while armed disarms Listen; the pick is per device ✓');
}
