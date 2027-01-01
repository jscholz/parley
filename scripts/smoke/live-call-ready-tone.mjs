// A live call's ready tone (docs/LIVE_VOICE.md §Call cues), the web client's half:
//
//   R1  the call's first `listening` (the call is ready to listen) → the ready
//       call cue, once, on the call's own output — not the `listening` WAV
//       chime (a separate element); the offer tells the bridge this page plays
//       its own cues (`callCues: output`)
//   R2  a reconnect to the voice server (reconnecting → ready → listening)
//       → no second tone
//
// (Meetings: capture-meeting-live asserts no call cue. The bridge's half — it
// no longer speaks a greeting, and renders cues only for clients that ask —
// is audio-bridge/tests/test_live_cues.py and test_greeting.py.)
//
// Asserted on the feedback module's own record (window.__TEST_FEEDBACK_LOG__,
// pushed by playCallCue / playFeedback before anything is played), polled.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, dcRecv, openConnectedCall, hangUp } from './lib-callround.mjs';

export const NAME = 'live-call-ready-tone';
export const DESCRIPTION = 'Live call: one ready tone on the call output when the call is ready to listen, none on a reconnect';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } }); }

const record = (page) => page.evaluate(() => ((window).__TEST_FEEDBACK_LOG__ || []).map((e) => e.type));

export default async function run({ page, log }) {
  await installFakePeer(page);   // an init script: before the page (re)loads
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: true, callOffRecord: false });
  await waitForReady(page);
  let offer = null;
  page.on('request', (req) => {
    if (req.url().endsWith('/api/rtc/offer') && req.method() === 'POST') {
      try { offer = req.postDataJSON(); } catch { /* not JSON */ }
    }
  });
  await page.evaluate(async () => {
    const platform = await import('/build/audio/shared/platform.mjs');
    platform.primeAudio(document.createElement('audio'));
    (window).__TEST_FEEDBACK_LOG__ = [];
  });
  await openConnectedCall(page, 'live');
  assert(offer && offer.mode === 'live' && offer.callCues === 'output', `R1: offer callCues ${JSON.stringify(offer?.callCues)}`);

  await dcRecv(page, { type: 'live-state', state: 'ready' });
  await dcRecv(page, { type: 'listening' });
  await pollUntil(page, () => ((window).__TEST_FEEDBACK_LOG__ || []).some((e) => e.type === 'call-cue:ready'),
    null, { timeout: 5000, label: 'R1: no ready tone when the call became ready' });
  let heard = await record(page);
  assert(!heard.includes('listening'), `R1: the listening WAV chime played in a live call: ${heard}`);
  assert(heard.filter((t) => t === 'call-cue:ready').length === 1, `R1: ready tones: ${heard}`);
  log('R1 one ready tone on the call output, no separate listening chime');

  await dcRecv(page, { type: 'live-state', state: 'reconnecting' });
  await pollUntil(page, async () => !(await import('/build/audio/realtime/liveVoice.mjs')).ready(), null,
    { timeout: 3000, label: 'R2: the call never showed reconnecting' });
  await dcRecv(page, { type: 'live-state', state: 'ready' });
  await dcRecv(page, { type: 'listening' });
  // Give a wrong second tone every chance to land: later events handled, call ready again.
  await dcRecv(page, { type: 'live-idle-cleared' });
  await pollUntil(page, async () => (await import('/build/audio/realtime/liveVoice.mjs')).ready(), null,
    { timeout: 3000, label: 'R2: the call never became ready again' });
  heard = await record(page);
  assert(heard.filter((t) => t === 'call-cue:ready').length === 1, `R2: ready tones after a reconnect: ${heard}`);
  assert(!heard.includes('listening'), `R2: the listening WAV chime played after a reconnect: ${heard}`);
  log('R2 no second tone after a reconnect');

  await hangUp(page);
  await resetServerSettings(page);
}
