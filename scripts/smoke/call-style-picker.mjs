// The call options (owner, box round 1): two call styles — Turn-based and
// Realtime — remembered per device, the picker shown only when the box can
// do both; Camera for a realtime (video) call; Live transcription (one
// switch for the mic and turn-based calls), Speak replies and Barge only in
// Settings' Advanced mode, Speak replies / Barge only for turn-based calls.
// The caret sits to the RIGHT of the call button inside the composer bubble
// and is gone when there is nothing to show. Styles come from the speech
// document (GET /api/parley/speech/effective; src/audio/realtime/callStyle.ts).
//
//   1  a Deepgram box, Advanced off: one style, nothing to show → no caret;
//      the caret is right of the call button. Advanced on: Live
//      transcription + Speak replies, no picker, no camera
//   2  a live server set up, Advanced off: the picker (Turn-based checked,
//      from the old switch); picking Realtime stores it per device and shows
//      the Camera; Camera on → video call button; Advanced on with Realtime:
//      Live transcription only (no Speak replies / Barge); the pick survives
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
export const DESCRIPTION = 'Call options: Turn-based / Realtime per box and device, caret right of the call button (none when empty), Advanced-only Live transcription / Speak replies / Barge, Camera → video icon, duplex-only box starts mode=live, long press opens, old picks migrate';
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
    caret: shown(wrap) && cr.width > 0,
    caretRightOfCall: cr.left >= br.right - 1 && cr.right <= composer.right + 1 && cr.top >= composer.top - 1 && cr.bottom <= composer.bottom + 1,
    picker: shown(m.querySelector('.call-style-group')),
    styles: ['turn-based', 'realtime'].filter((st) => shown(row(st))),
    checked: ['turn-based', 'realtime'].filter((st) => row(st).getAttribute('aria-checked') === 'true'),
    camera: shown(cam) ? cam.getAttribute('aria-checked') : null,
    styleSep: shown(m.querySelector('.call-style-sep')),
    adv: [...m.querySelectorAll('[data-call-adv]')].filter((r) => !r.hidden).map((r) => r.dataset.callAdv),
    labels: [...m.querySelectorAll('.mic-toggle-label')].filter((l) => !l.closest('[hidden]')).map((l) => l.textContent.trim()),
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
  let m = await page.evaluate(menu);
  assert(!m.caret && m.stored === null, `1: a Deepgram box, Advanced off: no caret: ${JSON.stringify(m)}`);
  await setAdvanced(page, true);
  await until(page, () => document.querySelector('.call-mode-wrap')?.dataset.empty === '0', undefined, '1: Advanced on did not bring the caret');
  await openMenu(page);
  m = await page.evaluate(menu);
  assert(m.caret && m.caretRightOfCall, `1: the caret is right of the call button, in the composer: ${JSON.stringify(m)}`);
  assert(!m.picker && m.camera === null && m.adv.includes('live') && m.adv.includes('speak')
    && m.labels.includes('Live transcription') && m.labels.includes('Speak replies') && !m.labels.includes('Live dictation'),
  `1: Advanced on: Live transcription + Speak replies, no picker / camera: ${JSON.stringify(m)}`);
  await closeMenu(page);
  await setAdvanced(page, false);
  log('1 one style: no caret in basic mode; Advanced adds Live transcription + Speak replies; caret right of the call button');

  // ── 2 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  await waitForReady(page);
  await openMenu(page);
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-style="realtime"]').hidden, undefined, '2: Realtime never appeared');
  m = await page.evaluate(menu);
  assert(m.picker && m.styles.join() === 'turn-based,realtime' && m.checked.join() === 'turn-based' && m.adv.length === 0 && m.camera === null && !m.styleSep,
    `2: both offered, Turn-based picked, nothing advanced: ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-style="realtime"]');
  await until(page, () => document.querySelector('#call-mode-menu [data-call-style="realtime"]').getAttribute('aria-checked') === 'true', undefined, '2: Realtime was not picked');
  m = await page.evaluate(menu);
  assert(m.open && m.stored === 'realtime' && m.camera === 'false' && !m.video && m.styleSep, `2: Realtime picked and stored; Camera offered, off: ${JSON.stringify(m)}`);
  const widths = await page.evaluate(() => [...document.querySelectorAll('#call-mode-menu .call-style-row')]
    .map(b => b.getBoundingClientRect().width));
  assert(widths[0] > 0 && widths.every(w => w === widths[0]), 'Save and Call style widths ' + JSON.stringify(widths));
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera on did not make a video call button');
  m = await page.evaluate(menu);
  assert(m.camera === 'true' && m.icon.join() === 'video-call' && /video call/i.test(m.label), `2: video icon + label: ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-camera]');
  await until(page, () => !document.getElementById('btn-call').classList.contains('video'), undefined, '2: Camera off did not restore the audio icon');
  await setAdvanced(page, true);
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-adv="live"]').hidden, undefined, '2: Advanced did not show Live transcription');
  m = await page.evaluate(menu);
  assert(m.adv.join() === 'live', `2: Realtime + Advanced: Live transcription only (no Speak replies / Barge): ${JSON.stringify(m)}`);
  await click(page, '#call-mode-menu [data-call-style="turn-based"]');
  await until(page, () => !document.querySelector('#call-mode-menu [data-call-adv="speak"]').hidden, undefined, '2: Turn-based + Advanced did not show Speak replies');
  await click(page, '#call-mode-menu [data-call-style="realtime"]');
  await setAdvanced(page, false);
  // The pick survives a reload (per device).
  await waitForReady(page);
  m = await page.evaluate(menu);
  assert(m.stored === 'realtime' && m.checked.join() === 'realtime', `2: the pick survives a reload: ${JSON.stringify(m)}`);
  log('2 live server: Turn-based / Realtime; the pick is stored per device; Camera → video call; Advanced rows follow the style');

  // ── 3 ────────────────────────────────────────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { live: true } } });
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await page.evaluate(() => { localStorage.removeItem('parley.callStyle.v2'); window.dispatchEvent(new CustomEvent('parley:settings-changed')); });
  await openMenu(page);
  await until(page, () => !document.getElementById('call-mode-menu').hidden && !document.querySelector('#call-mode-menu [data-call-camera]').hidden,
    undefined, '3: a duplex-only box must offer the Camera');
  m = await page.evaluate(menu);
  assert(!m.picker && m.checked.join() === 'realtime' && m.camera === 'false' && !m.styleSep, `3: no picker; Realtime is what a tap starts; Camera is the menu: ${JSON.stringify(m)}`);
  await closeMenu(page);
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
  await page.waitForTimeout(300);
  m = await page.evaluate(menu);
  const opened = await page.evaluate(() => !!(window).__TEST_FAKE_PC__);
  assert(m.open && !opened && offers.length === offersBefore, `4: a long press opens the options and starts no call: ${JSON.stringify({ open: m.open, opened, offers: offers.length - offersBefore })}`);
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
  const calls = () => page.evaluate(() => {
    const g = document.querySelector('.settings-group[data-section="voice-calls"]');
    const vis = (el) => !!el && !el.hidden && getComputedStyle(el).display !== 'none' && !el.closest('.adv-hidden');
    return {
      style: vis(document.getElementById('row-call-style')) ? document.getElementById('set-call-style').value : null,
      rows: [...g.querySelectorAll('.row')].filter((r) => vis(r) && getComputedStyle(r).display !== 'none'
        && (document.body.classList.contains('settings-advanced') || !r.hasAttribute('data-advanced'))).map((r) => r.querySelector('label')?.textContent.trim()),
    };
  });
  let c = await calls();
  assert(c.style === 'realtime' && c.rows.join() === 'Call style', `6: basic mode: Call style only, on Realtime: ${JSON.stringify(c)}`);
  await setAdvanced(page, true);
  await until(page, () => document.body.classList.contains('settings-advanced'), undefined, '6: Advanced did not turn on');
  c = await calls();
  assert(c.rows.join() === 'Call style,Live transcription,Speak replies,Barge sensitivity', `6: Advanced: the call switches: ${JSON.stringify(c)}`);
  await page.selectOption('#set-call-style', 'turn-based');
  await until(page, () => localStorage.getItem('parley.callStyle.v2') === 'turn-based'
    && document.querySelector('#call-mode-menu [data-call-style="turn-based"]').getAttribute('aria-checked') === 'true', undefined, '6: the Settings pick did not reach the menu');
  await page.evaluate(() => document.getElementById('set-live-transcription').click());
  await until(page, async () => (await import('/build/settings.mjs')).get().dictateRealtime === false
    && document.querySelector('#call-mode-menu [data-toggle="dictateRealtime"]').getAttribute('aria-checked') === 'false', undefined, '6: Live transcription did not reach the menu');
  await page.evaluate(() => document.getElementById('set-live-transcription').click());
  await setAdvanced(page, false);
  log('6 Settings › Voice › Calls: Call style; Live transcription / Speak replies / Barge in Advanced; same keys as the menu');

  await page.evaluate(() => { localStorage.removeItem('parley.callStyle.v2'); localStorage.setItem('parley.settings.advanced', '0'); });
  await resetServerSettings(page);
}
