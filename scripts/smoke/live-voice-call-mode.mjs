// Live voice (docs/LIVE_VOICE.md): which mode the call button opens.
//
// A call is `live` when this device's call style is Realtime AND the speech
// document (GET /api/parley/speech/effective) says a live server is set up
// (src/audio/realtime/callStyle.ts). A Realtime pick on a box without one
// falls back to turn-based (transcribed live by default → `talk`).
//
// Asserted at the wire: the `mode` in the POST /api/rtc/offer body.
// Then, for a live call, that the bridge's live-voice envelopes reach
// the user (status line) and that none of them makes the client
// dispatch a turn of its own — in live mode the model server owns the
// conversation.
//
// The peer is the shared fake (lib-callround.mjs): no audio bridge, no
// model server and no audio hardware are involved, so this checks the
// client's decision and envelope handling only. The audio path is
// covered in-process by audio-bridge/tests/test_live_voice*.py.

import { waitForReady, resetServerSettings, pollUntil, send, captureNextChatId } from './lib.mjs';
import { installFakePeer, dcRecv, upstream, hangUp, assert } from './lib-callround.mjs';

export const NAME = 'live-voice-call-mode';
export const DESCRIPTION = 'Call button opens mode=live only with Realtime picked and a live server set up; live envelopes reach the status line';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: true } }); }

async function tapCall(page) {
  await page.evaluate(() => {
    const btn = document.getElementById('btn-call');
    if (!btn) throw new Error('#btn-call not found');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 }));
  });
}

export default async function run({ page, log, mock }) {
  const offers = [];
  await installFakePeer(page);
  page.on('request', (req) => {
    if (req.method() === 'POST' && /\/api\/rtc\/offer$/.test(new URL(req.url()).pathname)) {
      try { offers.push(JSON.parse(req.postData() || '{}')); } catch { offers.push({}); }
    }
  });

  const openAndReadMode = async (label) => {
    const before = offers.length;
    await tapCall(page);
    await pollUntil(page, () => !!(window).__TEST_FAKE_PC__, undefined, { label: `${label}: no peer connection was created` });
    const start = Date.now();
    while (offers.length === before && Date.now() - start < 10_000) await page.waitForTimeout(50);
    assert(offers.length > before, `${label}: the call button sent no offer`);
    return offers[offers.length - 1].mode;
  };
  const closeCall = async () => {
    await hangUp(page);
    await pollUntil(page, async () => {
      const controls = await import('/build/audio/realtime/controls.mjs');
      return !controls.isOpen() && !controls.isReconnecting();
    }, undefined, { label: 'the call did not close' });
    await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; });
  };
  const pickRealtime = () => page.evaluate(() => {
    localStorage.setItem('parley.callStyle.v2', 'realtime');
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
  });

  // ── 1. The default (turn-based, transcribed live): an ordinary call ──
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false, dictateRealtime: true });
  await waitForReady(page);
  let mode = await openAndReadMode('turn-based');
  assert(mode === 'talk', `Turn-based with live transcription must open as before (talk), got ${mode}`);
  await closeCall();
  log('Turn-based, live transcription → mode=talk');

  // ── 2. Realtime picked, but the box has no live server → turn-based
  await pickRealtime();
  mode = await openAndReadMode('realtime picked, not configured');
  assert(mode === 'talk', `Realtime without a live server must fall back to turn-based (talk), got ${mode}`);
  await closeCall();
  log('Realtime picked, no live server → mode=talk');

  // ── 3. Realtime and a live server → live ───────────────────────────────
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  await waitForReady(page);
  await page.evaluate(async () => (await import('/build/settings.mjs')).openSettingsTo('voice'));
  await page.click('#row-call-style > button');
  await page.click('#row-call-style [data-value=realtime]');
  await pollUntil(page, () => document.querySelector('#row-call-style .menu-value')?.textContent === 'Realtime');
  await page.keyboard.press('Escape');
  await pollUntil(page, () => !document.getElementById('settings').classList.contains('on'));
  // A chat to delegate into (a call opened before any chat exists has none).
  const chatIdP = captureNextChatId(page);
  await send(page, 'seed the chat');
  await chatIdP;
  mode = await openAndReadMode('realtime, configured');
  assert(mode === 'live', `Realtime with a live server must open mode=live, got ${mode}`);
  assert(typeof offers[offers.length - 1].chat_id === 'string' && offers[offers.length - 1].chat_id,
    'a live call must carry the chat id (delegation posts into that chat)');
  log('Realtime + live server → mode=live, with chat_id');

  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await pollUntil(page, () => !!(window).__TEST_DC__, undefined, { label: 'no data channel' });
  await page.waitForTimeout(400);   // mic attach releases held envelopes (realtime.ts)
  assert(await page.getAttribute('#agent-presence', 'data-state') === 'connecting', 'transport alone must not show listening');
  const statusText = () => page.evaluate(() => document.getElementById('status-text')?.textContent || '');
  const waitStatus = async (re, label) => {
    const start = Date.now();
    let last = '';
    while (Date.now() - start < 8000) {
      last = await statusText();
      if (re.test(last)) return;
      await page.waitForTimeout(50);
    }
    assert(false, `${label} — status line reads ${JSON.stringify(last)}`);
  };

  await dcRecv(page, { type: 'live-state', state: 'ready' });
  await dcRecv(page, { type: 'listening' });
  await waitStatus(/on call · realtime/i, 'a ready live call does not say it is one');
  await dcRecv(page, { type: 'live-delegation', state: 'started', request: 'check my calendar' });
  await waitStatus(/asking the agent/i, 'delegation to the agent is not shown');
  await dcRecv(page, { type: 'live-delegation', state: 'finished' });
  await waitStatus(/on call · realtime/i, 'the status did not return after the agent answered');
  await dcRecv(page, { type: 'live-delegation', state: 'failed', detail: 'the agent could not be reached (HTTP 503)' });
  await waitStatus(/did not answer.*could not be reached/i, 'a failed delegation does not say why');
  await dcRecv(page, { type: 'live-state', state: 'reconnecting', detail: 'retrying in 0.5s' });
  await pollUntil(page, () => document.querySelector('#agent-presence')?.dataset.state === 'reconnecting');
  await waitStatus(/reconnecting to the agent/i, 'a reconnecting live session is not shown');
  log('live-state / live-delegation envelopes reach the status line');

  // Spoken words arrive as live-transcript, never as `transcript`: the
  // client must not turn them into a turn of its own.
  await dcRecv(page, { type: 'live-transcript', role: 'user', text: 'what is on my calendar over', is_final: true, item_id: 'i1' });
  await dcRecv(page, { type: 'live-transcript', role: 'assistant', text: 'Let me check.', is_final: true, item_id: 'i2' });
  await page.waitForTimeout(800);
  const dispatched = await upstream(page, 'dispatch');
  assert(dispatched.length === 0,
    `a live call dispatched ${dispatched.length} turn(s) from the client — the model server owns the conversation`);
  log('live transcripts do not become client dispatches');

  // The bridge gave up for good: the call hangs up (mic and camera stop
  // with it — review duplex #10) and the reason stays on the status line.
  await dcRecv(page, { type: 'live-state', state: 'failed', detail: 'the live voice server is not reachable' });
  await pollUntil(page, async () => {
    const controls = await import('/build/audio/realtime/controls.mjs');
    return !controls.isOpen() && !controls.isReconnecting();
  }, undefined, { label: 'a failed live session left the call up' });
  await pollUntil(page, () => document.querySelector('#agent-presence')?.hidden);
  await waitStatus(/not reachable/i, 'a failed live session does not say why');
  log('a failed live session hangs up and says why');

  await closeCall();
  const failure = await page.evaluate(async () => {
    const controls = await import('/build/audio/realtime/controls.mjs');
    const devices = navigator.mediaDevices;
    const original = devices.getUserMedia;
    devices.getUserMedia = async () => { throw new DOMException('mic denied', 'NotAllowedError'); };
    try { await controls.openCall('live'); }
    catch { return document.querySelector('#status-text').textContent; }
    finally { devices.getUserMedia = original; }
  });
  assert(failure === 'Call error: mic denied', 'denied microphone must surface in call controls');
  await resetServerSettings(page);
}
