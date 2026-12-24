// The call options (owner, box round 1): two call styles — Turn-based and
// Realtime — remembered per device, the picker shown only when the box can
// do both; Camera for a realtime (video) call. Off the record,
// Speak replies and Barge only in
// Settings' Advanced mode, Speak replies / Barge only for turn-based calls.
// The caret sits to the RIGHT of the call button inside the composer bubble
// and is gone when there is nothing to show. Styles come from the speech
// document (GET /api/parley/speech/effective; src/audio/realtime/callStyle.ts).
//
//   1  a Deepgram box, Advanced off: one style, nothing to show → no caret;
//      the caret is right of the call button. Advanced on:
//      Speak replies, no picker, no camera
//   2  a live server set up, Advanced on: the picker (Turn-based checked,
//      from the old switch); picking Realtime stores it per device and shows
//      the Camera; Camera on → video call button; Advanced on with Realtime:
//      Off the record (no Speak replies / Barge); the pick survives
//      a reload
//   3  a duplex-only box: no picker; Camera alone is the menu; a tap starts
//      mode=live
//   4  a long press (touch) opens the options without starting a call, and
//      the click that follows the release does not close them
//   5  migration of the old three-style pick, once: streaming → Turn-based +
//      Live transcription on; turn-based → Turn-based + off; duplex → Realtime
//   6  Settings › Voice › Calls: the same model — Call style (both styles
//      here), Live transcription / Speak replies / Barge under Advanced; a
//      change there is the menu's too
//
// The peer is the shared fake (lib-callround.mjs); asserted at the wire:
// the `mode` of POST /api/rtc/offer.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, hangUp } from './lib-callround.mjs';

export const NAME = 'call-style-picker';
export const DESCRIPTION = 'Call options: Turn-based / Realtime per box and device, caret right of the call button (none when empty), Advanced-only Off the record / Speak replies / Barge, Camera → video icon, duplex-only box starts mode=live, long press opens, old picks migrate';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: true, save_needs_restart: false } }); }

const menu = () => {
  const m = document.getElementById('call-mode-menu');
  const row = (st) => m.querySelector(`[data-call-style="${st}"]`);
  const cam = m.querySelector('[data-call-camera]');
  const btn = document.getElementById('btn-call');
  const wrap = document.querySelector('.call-mode-wrap');
  const caret = document.getElementById('btn-call-mode');
  const shown = (el) => !!el && !el.hidden && !el.closest('[hidden]') && getComputedStyle(el).display !== 'none';
  const cr = caret.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const composer = document.querySelector('.composer').getBoundingClientRect();
  return {
    open: !m.hidden,
    peer: !!window.__TEST_FAKE_PC__,
    caret: shown(wrap) && cr.width > 0,
    caretRightOfCall: cr.left >= br.right - 1 && cr.right <= composer.right + 1 && cr.top >= composer.top - 1 && cr.bottom <= composer.bottom + 1,
    picker: shown(m.querySelector('[data-call-picker]')),
    checked: ['turn-based', 'realtime'].filter((st) => row(st).getAttribute('aria-checked') === 'true'),
    camera: shown(cam) ? cam.getAttribute('aria-checked') : null,
    adv: [...m.querySelectorAll('[data-call-adv]')].filter((r) => !r.hidden).map((r) => r.dataset.callAdv),
    labels: [...m.querySelectorAll('.menu-label')].filter((l) => !l.closest('[hidden]')).map((l) => l.textContent.trim()),
    video: btn.classList.contains('video'),
    icon: [...btn.querySelectorAll('svg')].filter((s) => getComputedStyle(s).display !== 'none').map((s) => s.dataset.icon),
    label: btn.getAttribute('aria-label') || '',
    stored: localStorage.getItem('parley.callStyle.v2'),
    old: localStorage.getItem('parley.callStyle'),
  };
};
const openMenu = (page) => page.evaluate(() => {
  const m = document.getElementById('call-mode-menu');
  if (m.hidden) document.getElementById('btn-call-mode').click();
});
const closeMenu = (page) => page.evaluate(() => {
  const m = document.getElementById('call-mode-menu');
  if (!m.hidden) document.getElementById('btn-call-mode').click();
});
const setAdvanced = (page, on) => page.evaluate((v) => {
  localStorage.setItem('parley.settings.advanced', v ? '1' : '0');
  const t = document.getElementById('settings-advanced-toggle');
  if (t) { t.checked = v; t.dispatchEvent(new Event('change', { bubbles: true })); }
}, on);
const click = (page, sel) => page.evaluate((s) => document.querySelector(s).click(), sel);
const until = (page, fn, arg, label) => pollUntil(page, fn, arg, { timeout: 8_000, label });

export default async function run({ page, log, mock }) {
  const expectMenu = async (matches, label) => {
    const deadline = Date.now() + 8000;
    let state;
    do {
      state = await page.evaluate(menu);
      if (matches(state)) return;
      await page.waitForTimeout(80);
    } while (Date.now() < deadline);
    throw new Error(label + ' ' + JSON.stringify(state));
  };
  const offers = [];
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/rtc\/offer$/.test(new URL(req.url()).pathname)) {
      try { offers.push(JSON.parse(req.postData() || '{}')); } catch { offers.push({}); }
    }
  });
  await installFakePeer(page);

  // ── 1 ────────────────────────────────────────────────────────────────
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false, dictateRealtime: true });
  await waitForReady(page);
  await page.evaluate(() => { localStorage.removeItem('parley.callStyle.v2'); localStorage.removeItem('parley.callStyle'); });
  await setAdvanced(page, false);
  await until(page, () => document.querySelector('.call-mode-wrap')?.dataset.empty === '1', undefined, '1: the caret did not go (nothing to show)');
  await expectMenu(m => !m.caret && m.stored === null, '1: a Deepgram box, Advanced off: no caret');
  await setAdvanced(page, true);
  await until(page, () => document.querySelector('.call-mode-wrap')?.dataset.empty === '0', undefined, '1: Advanced on did not bring the caret');
  await openMenu(page);
  await expectMenu(m => m.caret && m.caretRightOfCall, '1: the caret is right of the call button, in the composer');
  await expectMenu(m => !m.picker && m.camera === null && m.adv.includes('speak')
    && !m.labels.includes('Live transcription') && m.labels.includes('Speak replies') && !m.labels.includes('Live dictation'), '1: Advanced on: Speak replies, no picker / camera');
  await closeMenu(page);
  await setAdvanced(page, false);
  log('1 one style: no caret in basic mode; Advanced adds Speak replies; caret right of the call button');

  // ── 2 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  await waitForReady(page);
  await page.waitForSelector('[data-call-picker][hidden]', { state: 'attached' });
  await setAdvanced(page, true);
  await openMenu(page);
  await page.click('[data-call-picker] > button');
  await page.waitForSelector('[data-call-style="turn-based"][aria-checked=true]:focus');
  await page.click('[data-call-picker] [data-call-style="realtime"]');
  await until(page, () => document.querySelector('#call-mode-menu [data-call-style="realtime"]').getAttribute('aria-checked') === 'true', undefined, '2: Realtime was not picked');
  await expectMenu(m => m.open && m.stored === 'realtime' && m.camera === 'false' && !m.video, '2: Realtime picked and stored; Camera offered, off');
  await setAdvanced(page, false);
  await page.waitForSelector('[data-call-picker]', { state: 'hidden' });
  await page.waitForSelector('[data-call-private]', { state: 'hidden' });
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera on did not make a video call button');
  await expectMenu(m => m.camera === 'true' && m.icon.join() === 'video-call' && /video call/i.test(m.label), '2: video icon + label');
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => !document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera off did not restore the audio icon');
  await setAdvanced(page, true);
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-private]').hidden, undefined, '2: Advanced did not show Off the record');
  await expectMenu(m => m.adv.length === 0 && m.labels.includes('Off the record'), '2: Realtime + Advanced: Off the record (no Speak replies / Barge)');
  await page.click('[data-call-picker] > button');
  await page.click('#call-mode-menu [data-call-style="turn-based"]');
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-adv="speak"]').hidden, undefined, '2: Turn-based + Advanced did not show Speak replies');
  await page.click('[data-call-picker] > button');
  await page.click('#call-mode-menu [data-call-style="realtime"]');
  await setAdvanced(page, false);
  // The pick survives a reload (per device).
  await waitForReady(page);
  await expectMenu(m => m.stored === 'realtime' && m.checked.join() === 'realtime', '2: the pick survives a reload');
  log('2 live server: Turn-based / Realtime; the pick is stored per device; Camera → video call; Advanced rows follow the style');

  // ── 3 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { live: true } } });
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await page.evaluate(() => { localStorage.removeItem('parley.callStyle.v2'); window.dispatchEvent(new CustomEvent('parley:settings-changed')); });
  await openMenu(page);
  await until(page, () => !document.getElementById('call-mode-menu').hidden && !document.querySelector('#call-mode-menu [data-call-camera]').hidden,
    undefined, '3: a duplex-only box must offer the Camera');
  await expectMenu(m => !m.picker && m.checked.join() === 'realtime' && m.camera === 'false', '3: no picker; Realtime is what a tap starts; Camera is the menu');
  await closeMenu(page);
  const before = offers.length;
  await page.evaluate(() => document.getElementById('btn-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 })));
  await pollUntil(page, () => !!(window).__TEST_FAKE_PC__, undefined, { label: '3: no peer connection was created' });
  { const t = Date.now(); while (offers.length === before && Date.now() - t < 10_000) await page.waitForTimeout(50); }
  assert(offers.length > before && offers[offers.length - 1].mode === 'live', `3: the duplex-only box sent ${offers.length > before ? `mode=${offers[offers.length - 1].mode}` : 'no offer'}`);
  assert(offers.at(-1).liveCallSave === 'text', 'Default calls keep text only');
  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await until(page, async () => (await import('/build/audio/realtime/controls.mjs')).isOpen(), undefined, '3: the call did not open');
  await hangUp(page);
  await until(page, async () => { const c = await import('/build/audio/realtime/controls.mjs'); return !c.isOpen() && !c.isReconnecting(); }, undefined, '3: the call did not close');
  await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; });
  log('3 duplex-only box: no picker, the Camera is the menu; a tap opens mode=live');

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
  await expectMenu(m => m.open && !m.peer, '4: long press opens the options without a peer');
  assert(offers.length === offersBefore, '4: long press must not place a call');
  await closeMenu(page);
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
  await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; });
  log('4 long press opens the options (no call); a short touch tap starts one');

  // ── 5 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  const migrate = async (old, dictate, expect) => {
    // The switch before the migration, written the way the app writes it.
    await page.evaluate(async (d) => { (await import('/build/settings.mjs')).set('dictateRealtime', d); }, dictate);
    await page.waitForTimeout(300);
    await page.evaluate((v) => { localStorage.removeItem('parley.callStyle.v2'); localStorage.setItem('parley.callStyle', v); }, old);
    await waitForReady(page);
    await until(page, () => localStorage.getItem('parley.callStyle') === null, undefined, `5: ${old} was not migrated`);
    // Synced settings land after the cache-first paint: poll for the value.
    const read = () => page.evaluate(async () => {
      const s = await import('/build/settings.mjs');
      return { style: localStorage.getItem('parley.callStyle.v2'), live: s.get().dictateRealtime };
    });
    let r = await read();
    for (let i = 0; i < 40 && r.live !== expect; i++) { await page.waitForTimeout(100); r = await read(); }
    return r;
  };
  let r = await migrate('streaming', false, true);
  assert(r.style === 'turn-based' && r.live === true, `5: streaming → Turn-based + live on: ${JSON.stringify(r)}`);
  r = await migrate('turn-based', true, false);
  assert(r.style === 'turn-based' && r.live === false, `5: turn-based → Turn-based + live off: ${JSON.stringify(r)}`);
  r = await migrate('duplex', true, true);
  assert(r.style === 'realtime' && r.live === true, `5: duplex → Realtime, the switch as it was: ${JSON.stringify(r)}`);
  log('5 old picks migrate once: streaming / turn-based / duplex');

  // ── 6 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => localStorage.setItem('parley.settings.advanced', '0'));
  await waitForReady(page);
  // Straight to Settings › Voice (desktop and phone; the sidebar path is
  // covered by the settings smokes).
  await page.evaluate(async () => (await import('/build/settings.mjs')).openSettingsTo('voice'));
  await until(page, () => !!document.querySelector('.settings-group[data-section="voice-calls"]:not([hidden])'), undefined, '6: Settings › Voice did not open');
  const calls = (count) => pollUntil(page, count => {
    const g = document.querySelector('.settings-group[data-section="voice-calls"]');
    const vis = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && !el.closest('.adv-hidden');
    const rows = [...g.querySelectorAll('.row')].filter(vis)
      .map(r => r.querySelector('label, .menu-label')?.textContent.trim());
    const style = g.querySelector('.menu-value')?.textContent;
    return rows.length === count && style === 'Realtime' && { rows, style };
  }, count, { label: 'Voice settings rows' });
  let c = await calls(1);
  assert(c.style === 'Realtime' && c.rows.join() === 'Call style', `6: basic mode: Call style only, on Realtime: ${JSON.stringify(c)}`);
  await setAdvanced(page, true);
  await until(page, () => document.body.classList.contains('settings-advanced'), undefined, '6: Advanced did not turn on');
  c = await calls(5);
  assert(c.rows.join() === 'Call style,Keep call audio for troubleshooting,Live transcription,Speak replies,Barge sensitivity', `6: Advanced: the call switches: ${JSON.stringify(c)}`);
  await page.click('#row-call-style > button');
  await page.click('#row-call-style [data-value=turn-based]');
  await until(page, () => localStorage.getItem('parley.callStyle.v2') === 'turn-based'
    && document.querySelector('#call-mode-menu [data-call-style="turn-based"]').getAttribute('aria-checked') === 'true', undefined, '6: the Settings pick did not reach the menu');
  await page.evaluate(() => document.getElementById('set-live-transcription').click());
  await until(page, async () => (await import('/build/settings.mjs')).get().dictateRealtime === false
    && !document.querySelector('#call-mode-menu [data-toggle="dictateRealtime"]'), undefined, '6: Live transcription belongs only in Settings');
  await page.evaluate(() => document.getElementById('set-live-transcription').click());
  await setAdvanced(page, false);
  await page.click('#row-call-style > button');
  await page.evaluate(async () => (await import('/build/settings.mjs')).closeSettings());
  assert(await page.locator('#row-call-style [aria-expanded=false]').count() === 1, 'Settings closes its choice');
  for (const [caret, group] of [['btn-call-mode', 'call-mode-menu'], ['meeting-options', 'meeting-menu']]) {
    assert(await page.locator('#' + caret + '[aria-controls="' + group + '"]:not([aria-haspopup])').count() === 1, caret);
    assert(await page.locator('#' + group + '[role=group]').count() === 1, group);
  }
  log('6 Settings › Voice › Calls: Call style; Live transcription / Speak replies / Barge in Advanced; same keys as the menu');

  await page.evaluate(() => { localStorage.removeItem('parley.callStyle.v2'); localStorage.setItem('parley.settings.advanced', '0'); });
  await resetServerSettings(page);
}
