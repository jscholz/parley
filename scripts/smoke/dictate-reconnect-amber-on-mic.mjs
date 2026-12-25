// Regression: during realtime dictation a low-network soft
// recovery flashed the CALL button (left of composer) amber while the red
// mic button (right) — the one the user actually tapped — stayed
// untouched. The reconnecting visual must follow the button that owns the
// call: btn-mic for mic-initiated dictation, btn-call for calls.
//
// Fix under test: controls.ts routes the `reconnecting` class via
// opts.isMicOwnedCall() (main.ts passes `() => dictateActive`) for calls;
// local-first dictation (2026-12-24) sets it on #btn-mic from its link state
// (main.ts liveRowConnected).
//
// Test plan (mocked, FakePC pattern from webrtc-reconnect-after-failure):
//   1. Stub RTCPeerConnection + /api/rtc/* so we can drive
//      connectionState transitions.
//   2. Dictate-owned: settings dictateRealtime=true + streamingEngine=
//      server, __micDispatch('tap') opens the dictation socket (local-first
//      since 2026-12-24; mocked) → the network drops → assert .reconnecting
//      lands on #btn-mic and NOT on #btn-call → recover → class clears.
//   3. Call-owned (inverse pin): controls.openCall('stream') → drive
//      failed → assert .reconnecting on #btn-call and NOT on #btn-mic.
//
// NOTE: do NOT call conn.setStateListener here — it's a single slot and
// would displace the controls.ts listener that toggles the classes under
// test. All observation is via the buttons' classLists.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge, waitSocketStarted } from './lib-dictation-socket.mjs';

export const NAME = 'dictate-reconnect-amber-on-mic';
export const DESCRIPTION = 'soft-recovery amber pulse lands on the mic button for dictation-owned calls, on the call button for calls';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page, log }) {
  // The live-dictation socket (part 1), mocked.
  const bridge = await installDictationBridge(page, { autoWords: false });
  // ── Stub WebRTC BEFORE the page boots (part 2: calls) ────────────────
  await page.addInitScript(() => {
    (window).__TEST_FAKE_PCS__ = [];
    class FakePC extends EventTarget {
      constructor() {
        super();
        this.localDescription = null;
        this.connectionState = 'new';
        this.iceConnectionState = 'new';
        (window).__TEST_FAKE_PCS__.push(this);
      }
      addTrack() {}
      addTransceiver() {
        return { direction: 'sendrecv', sender: { replaceTrack: async () => {} } };
      }
      createDataChannel(label) {
        const dc = new EventTarget();
        dc.readyState = 'open';
        dc.label = label;
        dc.send = () => {};
        dc.close = () => { dc.readyState = 'closed'; };
        queueMicrotask(() => { try { dc.dispatchEvent(new Event('open')); } catch {} });
        return dc;
      }
      async createOffer() { return { sdp: 'v=0\r\n(fake offer)\r\n', type: 'offer' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() {}
      close() { this.connectionState = 'closed'; }
      _setConnectionState(s) {
        this.connectionState = s;
        this.dispatchEvent(new Event('connectionstatechange'));
      }
    }
    (window).RTCPeerConnection = FakePC;
  });

  let offerCount = 0;
  await page.route('**/api/rtc/offer', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    offerCount++;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ peer_id: `fake-peer-${offerCount}`, sdp: 'v=0\r\n(fake answer)\r\n', type: 'answer' }),
    });
  });
  await page.route('**/api/rtc/ice', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/rtc/close', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/parley/config/*', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false });
  await page.evaluate(async () => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', true);
  });

  const pcCount = () => page.evaluate(() => (window).__TEST_FAKE_PCS__.length);
  const setLastPcState = (s) => page.evaluate((st) => {
    const pcs = (window).__TEST_FAKE_PCS__;
    pcs[pcs.length - 1]._setConnectionState(st);
  }, s);
  const waitForPcCount = async (n, timeout = 5000) => {
    const start = Date.now();
    while (await pcCount() < n) {
      if (Date.now() - start > timeout) return false;
      await page.waitForTimeout(50);
    }
    return true;
  };
  const btnHas = (id, cls) => page.evaluate(
    ({ id: i, cls: c }) => !!document.getElementById(i)?.classList.contains(c),
    { id, cls });
  const waitForBtnClass = (id, cls, timeout = 5000) => page.waitForFunction(
    ({ id: i, cls: c }) => !!document.getElementById(i)?.classList.contains(c),
    { id, cls }, { timeout, polling: 50 },
  ).then(() => true, () => false);

  // ─────────────────────────────────────────────────────────────────────
  // PART 1 — dictation: amber goes on the MIC button
  // Since 2026-12-24 live dictation is local-first: no peer, a socket to the
  // bridge (mocked). The network drops mid-dictation → the mic button pulses
  // amber (and the row says "still recording"); the link comes back → clears.
  // ─────────────────────────────────────────────────────────────────────
  await page.evaluate(() => window.__micDispatch('tap'));
  await waitSocketStarted(page, bridge, 0, 'dictate tap should open the dictation socket');
  log(`dictation socket open (sockets=${bridge.sockets.length})`);

  bridge.admit = 'refuse';
  bridge.dropAll();
  assert(await waitForBtnClass('btn-mic', 'reconnecting'),
    'dictation recovery: #btn-mic never got .reconnecting — the amber pulse is not following the owning button');
  assert(!(await btnHas('btn-call', 'reconnecting')),
    'dictation recovery: #btn-call got .reconnecting — the call button must stay untouched during dictation (the field nit)');
  log('dictate drop: amber on mic, call button untouched ✓');

  // Recover — class must clear off the mic.
  const before = bridge.started();
  bridge.admit = 'ok';
  await waitSocketStarted(page, bridge, before, 'reconnecting should open a fresh socket');
  const cleared = await page.waitForFunction(
    () => !document.getElementById('btn-mic')?.classList.contains('reconnecting'),
    undefined, { timeout: 5000, polling: 50 },
  ).then(() => true, () => false);
  assert(cleared, 'after recovery #btn-mic must drop .reconnecting');
  log('recovery clears the mic amber ✓');

  // Tear down dictation (the dictate module directly; a tap would only
  // re-enter startDictate), then wait for the mic to drop its active state.
  await page.evaluate(async () => {
    const dict = await import('/build/audio/realtime/dictate.mjs');
    await dict.stop();
  });
  const toreDown = await pollUntil(page, async () => {
    const capture = await import('/build/audio/shared/capture.mjs');
    return capture.currentOwner() === null
      && !document.getElementById('btn-mic')?.classList.contains('active')
      && !document.getElementById('btn-mic')?.classList.contains('reconnecting');
  }, undefined, { timeout: 5000, polling: 100 }).then(() => true, () => false);
  assert(toreDown, 'dictation teardown: the microphone must be free and the mic button idle');
  for (const t0 = Date.now(); bridge.openSockets().length; await page.waitForTimeout(25)) {
    assert(Date.now() - t0 < 5000, 'dictation teardown: the dictation socket must close');
  }

  // ─────────────────────────────────────────────────────────────────────
  // PART 2 — call-owned: amber goes on the CALL button (inverse pin)
  // ─────────────────────────────────────────────────────────────────────
  const pcsBefore = await pcCount();
  await page.evaluate(async () => {
    const controls = await import('/build/audio/realtime/controls.mjs');
    await controls.openCall('stream');
  });
  assert(await waitForPcCount(pcsBefore + 1), 'openCall should create a PC');
  await setLastPcState('connected');
  await page.waitForTimeout(200);

  await setLastPcState('failed');
  assert(await waitForBtnClass('btn-call', 'reconnecting'),
    'call-owned recovery: #btn-call never got .reconnecting');
  assert(!(await btnHas('btn-mic', 'reconnecting')),
    'call-owned recovery: #btn-mic wrongly got .reconnecting');
  log('call drop: amber on call button, mic untouched ✓');

  // Clean up: hang up (cancels the in-flight reconnect).
  await page.evaluate(async () => {
    const controls = await import('/build/audio/realtime/controls.mjs');
    await controls.closeIfOpen();
  });

  log('reconnecting visual follows the owning button (mic for dictate, call for calls) ✓');
}
