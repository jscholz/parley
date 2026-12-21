// Live (duplex) calls: fixes from the 2026-12-20 reviews, at the real UI.
//
//   1  right-click on the call button opens the call options and places NO
//      call (no offer); during a call it does not hang up (duplex #7), and
//      the Esc that closes those options does not end the call either
//   2  the bridge's `live-recording` that lands before the peer reports
//      connected is not overwritten: the panel says Recording, not
//      "Starting recording…" (live #4)
//   3  the server's idle warning shows "Call ends in 60 s" with Keep going;
//      Keep going sends {type:'live-keepalive'} and the warning goes; a
//      second warning goes when the bridge says live-idle-cleared
//   4  the server ended the call (`live-state` ended, idle): the call hangs
//      up — mic released, panel gone — and the status says why, without a
//      reconnect (duplex #10 / Sage session_ending)
//
// The peer is the shared fake (lib-callround.mjs). Every wait polls.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, dcRecv, upstream } from './lib-callround.mjs';

export const NAME = 'live-call-review-fixes';
export const DESCRIPTION = 'Duplex calls: right-click opens options without calling or hanging up; early recording mark kept; idle warning + Keep going; server-ended call hangs up and says why';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } }); }

const until = (page, fn, arg, label, timeout = 8_000) => pollUntil(page, fn, arg, { timeout, label });
const callOpen = async () => {
  const c = await import('/build/audio/realtime/controls.mjs');
  return c.isOpen() || c.isReconnecting();
};
const panel = () => {
  const p = document.getElementById('live-call-panel');
  if (!p || p.hidden) return null;
  const idle = p.querySelector('.live-idle');
  return {
    rec: p.querySelector('.live-rec-text')?.textContent, recording: p.dataset.recording,
    idle: idle && !idle.hidden ? idle.querySelector('.live-idle-text')?.textContent : null,
  };
};

export default async function run({ page, log }) {
  const offers = [];
  await installFakePeer(page);
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/rtc\/offer$/.test(new URL(req.url()).pathname)) offers.push(req.url());
  });
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await page.evaluate(() => {
    localStorage.setItem('parley.callStyle.v2', 'realtime');
    localStorage.setItem('parley.liveCamera', '0');
    localStorage.setItem('parley.liveRecordingNoticeSeen', '1');
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
  });
  const btn = await page.$('#btn-call');
  const box = await btn.boundingBox();

  // ── 1 (idle) ─────────────────────────────────────────────────────────
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
  await until(page, () => { const m = document.getElementById('call-mode-menu') || document.querySelector('[data-call-menu]'); return !!m && !m.hasAttribute('hidden'); },
    undefined, '1: right-click did not open the call options');
  await page.waitForTimeout(600);
  assert(offers.length === 0 && !(await page.evaluate(callOpen)), `1: right-click placed a call (${offers.length} offer(s))`);
  await page.keyboard.press('Escape');
  log('1 right-click (no call): the options open, no offer is sent');

  // ── 2 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => document.getElementById('btn-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, button: 0 })));
  await until(page, () => !!(window).__TEST_FAKE_PC__ && !!(window).__TEST_DC__, undefined, '2: no peer / data channel');
  for (let i = 0; i < 100 && offers.length === 0; i++) await page.waitForTimeout(50);
  assert(offers.length === 1, `2: a primary press places one call: ${offers.length}`);
  // The bridge says "recording" before the browser's peer reports connected.
  await dcRecv(page, { type: 'live-recording', state: 'on', capture_id: 'cap_1797000000000_abcdef' });
  await page.waitForTimeout(450);          // held envelopes go out when the mic attaches
  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await until(page, panel, undefined, '2: the live call panel did not show');
  await until(page, () => document.getElementById('live-call-panel')?.dataset.recording === 'on', undefined,
    `2: the early recording mark was overwritten`);
  assert((await page.evaluate(panel)).rec === 'Recording', '2: the panel must say Recording');
  log('2 a live-recording that arrives before "connected" is kept: the panel says Recording');

  // ── 1 (in a call) ────────────────────────────────────────────────────
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
  await page.waitForTimeout(600);
  assert(await page.evaluate(callOpen), '1: right-click during a call hung up');
  assert(offers.length === 1, `1: right-click during a call placed another: ${offers.length}`);
  // Esc closes the options it opened — and only them: the call stays up.
  await page.keyboard.press('Escape');
  await until(page, () => document.getElementById('call-mode-menu').hasAttribute('hidden'), undefined, '1: Esc did not close the options');
  await page.waitForTimeout(300);
  assert(await page.evaluate(callOpen), '1: Esc on the call options hung up the call');
  assert(await page.evaluate(panel), '1: the call panel went away');
  log('1 right-click (in a call): options open, the call stays up; Esc closes only the options');
  // One way to end a call (box round 1): a bare Esc does not hang up, a
  // tap on the call button opens the options, the mic does nothing.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  assert(await page.evaluate(callOpen), '1b: a bare Esc hung up the call');
  await page.evaluate(() => document.getElementById('btn-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, button: 0 })));
  await until(page, () => !document.getElementById('call-mode-menu').hasAttribute('hidden'), undefined, '1b: a tap on the call button in a call did not open the options');
  assert(await page.evaluate(() => document.getElementById('btn-call').classList.contains('in-call')), '1b: the call button does not say a call is on');
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.getElementById('btn-mic').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, button: 0 })));
  await page.waitForTimeout(400);
  assert(await page.evaluate(callOpen) && offers.length === 1, '1b: the call button or the mic hung up the call');
  log('1b in a call: Esc, the call button and the mic leave the call up (End is in the call bar)');

  // ── 3 ────────────────────────────────────────────────────────────────
  await dcRecv(page, { type: 'live-idle-warning', seconds_left: 60 });
  await until(page, () => /^Call ends in (60|59) s$/.test(document.querySelector('#live-call-panel .live-idle-text')?.textContent || ''),
    undefined, '3: the idle warning did not show');
  const keep = await page.$('#live-call-panel .live-idle-keep');
  assert(keep && (await keep.textContent()) === 'Keep going', '3: no Keep going button');
  await keep.click();
  await until(page, () => (window).__TEST_DC_SENDS__.some((s) => s.includes('"live-keepalive"')), undefined, '3: Keep going sent nothing to the bridge');
  await until(page, () => { const p = document.querySelector('#live-call-panel .live-idle'); return !!p && p.hidden; }, undefined, '3: the warning stayed after Keep going');
  assert((await upstream(page, 'live-keepalive')).length === 1, '3: exactly one keepalive');
  await dcRecv(page, { type: 'live-idle-warning', seconds_left: 30 });
  await until(page, () => !document.querySelector('#live-call-panel .live-idle').hidden, undefined, '3: a second warning did not show');
  await dcRecv(page, { type: 'live-idle-cleared' });
  await until(page, () => document.querySelector('#live-call-panel .live-idle').hidden, undefined, '3: live-idle-cleared did not clear it');
  log('3 idle warning: "Call ends in 60 s" + Keep going → live-keepalive; cleared by the bridge too');

  // ── 4 ────────────────────────────────────────────────────────────────
  await dcRecv(page, { type: 'live-idle-warning', seconds_left: 5 });
  await dcRecv(page, { type: 'live-state', state: 'ended', detail: 'idle' });
  await until(page, async () => !(await (async () => {
    const c = await import('/build/audio/realtime/controls.mjs');
    return c.isOpen() || c.isReconnecting();
  })()), undefined, '4: the server-ended call stayed up');
  await until(page, () => /nobody spoke/i.test(document.getElementById('status-text')?.textContent || ''), undefined, '4: the status does not say why the call ended');
  await until(page, () => { const p = document.getElementById('live-call-panel'); return !p || p.hidden; }, undefined, '4: the call panel stayed');
  assert(offers.length === 1, `4: an ended call must not redial: ${offers.length}`);
  log('4 the server ended the call (idle): hung up, no redial, "Call ended: nobody spoke for a while."');

  await resetServerSettings(page);
}
