// Live voice (docs/LIVE_VOICE.md): which mode the call button opens.
//
// A call is `live` only when BOTH hold: the user turned Live voice on in
// the call menu, and the server's provider catalogue
// (GET /api/parley/speech/providers) reports a configured live provider.
// Either one missing → the call is what it always was (`talk` here).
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
export const DESCRIPTION = 'Call button opens mode=live only with Live voice ON and a configured live provider; live envelopes reach the status line';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const catalogue = (configured) => ({
  slots: [
    { id: 'stt', label: 'Speech to text', current: { provider: 'deepgram', configured: true }, options: [] },
    { id: 'tts', label: 'Text to speech', current: { provider: 'deepgram_aura', configured: true }, options: [] },
    { id: 'live', label: 'Live voice', current: configured ? { provider: 'realtime', configured: true } : null, options: [] },
  ],
});

async function tapCall(page) {
  await page.evaluate(() => {
    const btn = document.getElementById('btn-call');
    if (!btn) throw new Error('#btn-call not found');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 }));
  });
}

export default async function run({ page, log }) {
  let liveConfigured = false;
  let catalogueRequests = 0;
  const offers = [];
  await installFakePeer(page);
  await page.route('**/api/parley/speech/providers', async (route) => {
    catalogueRequests += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogue(liveConfigured)) });
  });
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

  const row = '#call-mode-menu button.mic-toggle-row[data-toggle="liveVoice"]';
  /** Make sure Live voice is on, through the menu row if it is not. */
  const turnLiveVoiceOn = async () => {
    const on = await page.evaluate(async () => {
      const st = await import('/build/settings.mjs');
      await st.reload();                       // the synced values, not the boot-time cache
      return st.get().liveVoice === true;
    });
    if (!on) await page.evaluate((sel) => document.querySelector(sel).click(), row);
    await pollUntil(page, (sel) => document.querySelector(sel)?.getAttribute('aria-checked') === 'true', row,
      { label: 'the Live voice row did not switch on' });
  };

  // ── 1. Live voice OFF: the catalogue is not even asked ──────────────
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  liveConfigured = true;
  await waitForReady(page);
  assert(await page.locator(row).count() === 1, 'the call menu has no Live voice row');
  assert(await page.locator(row).getAttribute('aria-checked') === 'false', 'Live voice must be OFF by default');
  let mode = await openAndReadMode('live voice off');
  assert(mode === 'talk', `with Live voice OFF the call must open as before (talk), got ${mode}`);
  assert(catalogueRequests === 0, 'the provider catalogue was fetched although Live voice is off');
  await closeCall();
  log('Live voice OFF → mode=talk, catalogue untouched');

  // ── 2. ON, but the server has no live provider → still an ordinary call
  // Turned on the way a user does it: the row in the call menu. (The
  // synced store, not the deployment yaml, owns the value once it exists.)
  liveConfigured = false;
  await turnLiveVoiceOn();
  mode = await openAndReadMode('live voice on, not configured');
  assert(mode === 'talk', `Live voice ON without a configured provider must fall back to talk, got ${mode}`);
  assert(catalogueRequests >= 1, 'Live voice is ON but the client never asked the server whether it is configured');
  await closeCall();
  log('Live voice ON, no provider → mode=talk');

  // ── 3. ON and configured → live ─────────────────────────────────────
  liveConfigured = true;
  await waitForReady(page);   // a fresh page: the one-minute answer cache starts empty
  await turnLiveVoiceOn();
  // A chat to delegate into (a call opened before any chat exists has none).
  const chatIdP = captureNextChatId(page);
  await send(page, 'seed the chat');
  await chatIdP;
  mode = await openAndReadMode('live voice on, configured');
  assert(mode === 'live', `Live voice ON with a configured provider must open mode=live, got ${mode}`);
  assert(typeof offers[offers.length - 1].chat_id === 'string' && offers[offers.length - 1].chat_id,
    'a live call must carry the chat id (delegation posts into that chat)');
  log('Live voice ON + configured → mode=live, with chat_id');

  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await pollUntil(page, () => !!(window).__TEST_DC__, undefined, { label: 'no data channel' });
  await page.waitForTimeout(400);   // mic attach releases held envelopes (realtime.ts)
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
  await waitStatus(/live voice/i, 'a ready live call does not say it is one');
  await dcRecv(page, { type: 'live-delegation', state: 'started', request: 'check my calendar' });
  await waitStatus(/asking your agent/i, 'delegation to the agent is not shown');
  await dcRecv(page, { type: 'live-delegation', state: 'finished' });
  await waitStatus(/live voice/i, 'the status did not return after the agent answered');
  await dcRecv(page, { type: 'live-delegation', state: 'failed', detail: 'the agent could not be reached (HTTP 503)' });
  await waitStatus(/did not answer.*could not be reached/i, 'a failed delegation does not say why');
  await dcRecv(page, { type: 'live-state', state: 'reconnecting', detail: 'retrying in 0.5s' });
  await waitStatus(/reconnecting/i, 'a reconnecting live session is not shown');
  await dcRecv(page, { type: 'live-state', state: 'failed', detail: 'the live voice server is not reachable' });
  await waitStatus(/not reachable/i, 'a failed live session does not say why');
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

  await closeCall();
  await resetServerSettings(page);
}
