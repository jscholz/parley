// The call-style picker (owner, 2026-12-20): one popover on the call button
// — Turn-based / Streaming / Duplex, plus Camera for a duplex video call —
// remembered per device; a tap starts the selected style. Only styles the
// box can do are shown, from the speech document alone
// (GET /api/parley/speech/effective; src/audio/realtime/callStyle.ts).
//
//   1  a Deepgram box: Turn-based + Streaming offered, no Duplex, no Camera;
//      the old synced switch (realtime on) means Streaming until the user picks
//   2  a live server set up: Duplex appears; picking it stores the choice on
//      this device and shows the Camera switch; Camera on turns the call
//      button into a video call (icon + label), off turns it back
//   3  a duplex-only box (no speech-to-text) with the OLD defaults (Live call
//      on, Live voice off): only Duplex is offered, and a tap starts a call
//      in mode=live — the bug where WebRTC needed streaming speech-to-text
//   4  a long press (touch) opens the options without starting a call, and
//      the click that follows the release does not close them
//
// The peer is the shared fake (lib-callround.mjs); asserted at the wire:
// the `mode` of POST /api/rtc/offer.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, hangUp } from './lib-callround.mjs';

export const NAME = 'call-style-picker';
export const DESCRIPTION = 'Call options: styles shown per box capability, per-device pick, Camera → video icon, duplex-only box starts mode=live, long press opens';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: true, save_needs_restart: false } }); }

const menu = () => {
  const m = document.getElementById('call-mode-menu');
  const row = (st) => m.querySelector(`[data-call-style="${st}"]`);
  const cam = m.querySelector('[data-call-camera]');
  const btn = document.getElementById('btn-call');
  const shown = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none';
  return {
    open: !m.hidden,
    styles: ['turn-based', 'streaming', 'duplex'].filter((st) => shown(row(st))),
    checked: ['turn-based', 'streaming', 'duplex'].filter((st) => row(st).getAttribute('aria-checked') === 'true'),
    camera: shown(cam) ? cam.getAttribute('aria-checked') : null,
    video: btn.classList.contains('video'),
    icon: [...btn.querySelectorAll('svg')].filter((s) => getComputedStyle(s).display !== 'none').map((s) => s.dataset.icon),
    label: btn.getAttribute('aria-label') || '',
    stored: localStorage.getItem('parley.callStyle'),
  };
};
const openMenu = (page) => page.evaluate(() => {
  const m = document.getElementById('call-mode-menu');
  if (m.hidden) document.getElementById('btn-call-mode').click();
});
const click = (page, sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
const until = (page, fn, arg, label) => pollUntil(page, fn, arg, { timeout: 8_000, label });

export default async function run({ page, log, mock }) {
  const offers = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/rtc\/offer$/.test(new URL(req.url()).pathname)) {
      try { offers.push(JSON.parse(req.postData() || '{}')); } catch { offers.push({}); }
    }
  });
  await installFakePeer(page);

  // ── 1 ────────────────────────────────────────────────────────────────
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await openMenu(page);
  await until(page, () => {
    const m = document.getElementById('call-mode-menu');
    return !m.hidden && m.querySelector('[data-call-style="streaming"]').getAttribute('aria-checked') === 'true';
  }, undefined, '1: the menu did not open on Streaming');
  let m = await page.evaluate(menu);
  assert(JSON.stringify(m.styles) === '["turn-based","streaming"]' && m.camera === null && !m.video && m.icon.join() === 'audio-call',
    `1: a Deepgram box offers Turn-based + Streaming only: ${JSON.stringify(m)}`);
  assert(m.stored === null, '1: nothing is stored until the user picks');
  log('1 Deepgram box: Turn-based + Streaming, Streaming from the old switch, no Duplex/Camera');

  // ── 2 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  await waitForReady(page);
  await openMenu(page);
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-style="duplex"]').hidden, undefined, '2: Duplex never appeared');
  m = await page.evaluate(menu);
  assert(m.styles.length === 3 && m.checked.join() === 'streaming', `2: all three offered, Streaming still picked: ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-style="duplex"]');
  await until(page, () => document.querySelector('#call-mode-menu [data-call-style="duplex"]').getAttribute('aria-checked') === 'true', undefined, '2: Duplex was not picked');
  m = await page.evaluate(menu);
  assert(m.open && m.stored === 'duplex' && m.camera === 'false' && !m.video, `2: Duplex picked and stored; Camera offered, off: ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera on did not make a video call button');
  m = await page.evaluate(menu);
  assert(m.camera === 'true' && m.icon.join() === 'video-call' && /video call/i.test(m.label), `2: video icon + label: ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => !document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera off did not restore the audio icon');
  m = await page.evaluate(menu);
  assert(m.icon.join() === 'audio-call' && !/video/i.test(m.label), `2: back to the audio icon: ${JSON.stringify(m)}`);
  // The pick survives a reload (per device).
  await waitForReady(page);
  m = await page.evaluate(menu);
  assert(m.stored === 'duplex' && m.checked.join() === 'duplex', `2: the pick survives a reload: ${JSON.stringify(m)}`);
  log('2 live server: Duplex appears; the pick is stored per device; Camera swaps the call button to a video call and back');

  // ── 3 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { live: true } } });
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await page.evaluate(() => { localStorage.removeItem('parley.callStyle'); window.dispatchEvent(new CustomEvent('parley:settings-changed')); });
  await openMenu(page);
  await until(page, () => {
    const rows = [...document.querySelectorAll('#call-mode-menu [data-call-style]')].filter((r) => !r.hidden).map((r) => r.dataset.callStyle);
    return rows.join() === 'duplex';
  }, undefined, '3: a duplex-only box must offer Duplex only');
  m = await page.evaluate(menu);
  assert(m.checked.join() === 'duplex', `3: Duplex is what a tap starts: ${JSON.stringify(m)}`);
  await page.evaluate(() => document.getElementById('btn-call-mode').click());   // close
  const before = offers.length;
  await page.evaluate(() => document.getElementById('btn-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 })));
  await pollUntil(page, () => !!(window).__TEST_FAKE_PC__, undefined, { label: '3: no peer connection was created' });
  { const t = Date.now(); while (offers.length === before && Date.now() - t < 10_000) await page.waitForTimeout(50); }
  assert(offers.length > before && offers[offers.length - 1].mode === 'live', `3: the duplex-only box sent ${offers.length > before ? `mode=${offers[offers.length - 1].mode}` : 'no offer'}`);
  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await until(page, async () => (await import('/build/audio/realtime/controls.mjs')).isOpen(), undefined, '3: the call did not open');
  await hangUp(page);
  await until(page, async () => { const c = await import('/build/audio/realtime/controls.mjs'); return !c.isOpen() && !c.isReconnecting(); }, undefined, '3: the call did not close');
  await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; });
  log('3 duplex-only box (old defaults): only Duplex offered; a tap opens mode=live');

  // ── 4 ────────────────────────────────────────────────────────────────
  const offersBefore = offers.length;
  await page.evaluate(() => {
    const b = document.getElementById('btn-call');
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 7, pointerType: 'touch' }));
  });
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    const b = document.getElementById('btn-call');
    b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 7, pointerType: 'touch' }));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(300);
  m = await page.evaluate(menu);
  const opened = await page.evaluate(() => !!(window).__TEST_FAKE_PC__);
  assert(m.open && !opened && offers.length === offersBefore, `4: a long press opens the options and starts no call: ${JSON.stringify({ open: m.open, opened, offers: offers.length - offersBefore })}`);
  // A short touch tap starts the call (on release).
  await page.evaluate(() => document.getElementById('btn-call-mode').click());
  await page.evaluate(() => {
    const b = document.getElementById('btn-call');
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 8, pointerType: 'touch' }));
    b.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 8, pointerType: 'touch' }));
  });
  await pollUntil(page, () => !!(window).__TEST_FAKE_PC__, undefined, { label: '4: a short touch tap did not start the call' });
  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await until(page, async () => (await import('/build/audio/realtime/controls.mjs')).isOpen(), undefined, '4: the tapped call did not open');
  await hangUp(page);
  await until(page, async () => { const c = await import('/build/audio/realtime/controls.mjs'); return !c.isOpen() && !c.isReconnecting(); }, undefined, '4: the call did not close');
  log('4 long press opens the options (no call); a short touch tap starts one');

  await resetServerSettings(page);
}
