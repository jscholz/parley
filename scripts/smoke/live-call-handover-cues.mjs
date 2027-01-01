// A live call's hand-over cues (docs/LIVE_VOICE.md §Call cues), the web client's half:
//
//   C1  `live-delegation` started (the question has gone to the agent) → the
//       hand-over cue, once
//   C2  `live-delegation` answering (its answer is about to be spoken) → the
//       answer cue, once per hand-over, and the status line does not move
//   C3  a second `answering` for the same hand-over → no second cue
//   C4  rendered in the browser: ~150–180 ms, about −24 dBFS peak, no clicks
//
// Asserted on the feedback module's own record (window.__TEST_FEEDBACK_LOG__,
// pushed by playCallCue before anything is played), polled. The peer is the
// shared fake (lib-callround.mjs); the bridge's half (when `answering` is
// sent) is audio-bridge/tests/test_handover_spoken.py.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, dcRecv, openConnectedCall, hangUp } from './lib-callround.mjs';

export const NAME = 'live-call-handover-cues';
export const DESCRIPTION = 'Live call: the hand-over cue when a question goes to the agent, the answer cue (once) just before its answer is spoken';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } }); }

const cues = (page) => page.evaluate(() => ((window).__TEST_FEEDBACK_LOG__ || [])
  .map((e) => e.type).filter((t) => t.startsWith('call-cue:')));

export default async function run({ page, log }) {
  await installFakePeer(page);   // an init script: before the page (re)loads
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: true, callOffRecord: false });
  await waitForReady(page);
  await page.evaluate(async () => {
    const platform = await import('/build/audio/shared/platform.mjs');
    platform.primeAudio(document.createElement('audio'));
  });
  await openConnectedCall(page, 'live');
  await dcRecv(page, { type: 'live-state', state: 'ready' });
  await dcRecv(page, { type: 'listening' });
  await page.evaluate(() => { (window).__TEST_FEEDBACK_LOG__ = []; });

  await dcRecv(page, { type: 'live-delegation', state: 'started', request: 'check my calendar' });
  await pollUntil(page, () => ((window).__TEST_FEEDBACK_LOG__ || []).some((e) => e.type === 'call-cue:handover'),
    null, { timeout: 5000, label: 'C1: no hand-over cue when the question went to the agent' });
  await dcRecv(page, { type: 'live-delegation', state: 'finished' });
  assert((await cues(page)).join() === 'call-cue:handover', `C1: cues after the agent finished: ${await cues(page)}`);
  log('C1 the hand-over cue sounds once when the question goes to the agent');

  const status = () => page.evaluate(() => document.getElementById('status-text')?.textContent || '');
  const before = await status();
  await dcRecv(page, { type: 'live-delegation', state: 'answering' });
  await pollUntil(page, () => ((window).__TEST_FEEDBACK_LOG__ || []).some((e) => e.type === 'call-cue:answer'),
    null, { timeout: 5000, label: 'C2: no answer cue before the answer was spoken' });
  assert(await status() === before, `C2: the status line moved on answering (${JSON.stringify(before)} → ${JSON.stringify(await status())})`);
  log('C2 the answer cue sounds before the answer; the status line is unchanged');

  await dcRecv(page, { type: 'live-delegation', state: 'answering' });
  // Give a wrong second cue every chance to land before reading the record.
  await dcRecv(page, { type: 'live-idle-cleared' });
  await pollUntil(page, async () => (await import('/build/audio/realtime/liveVoice.mjs')).ready(), null, { timeout: 3000 });
  const all = await cues(page);
  assert(all.join() === 'call-cue:handover,call-cue:answer', `C3: cues for one hand-over: ${all}`);
  log('C3 one answer cue per hand-over');

  // The sounds themselves, rendered by the browser: short, about −24 dBFS, no clicks.
  const rendered = await page.evaluate(async () => {
    const fb = await import('/build/audio/shared/feedback.mjs');
    const out = {};
    for (const name of ['handover', 'answer']) {
      const rate = 48000;
      const ctx = new OfflineAudioContext(1, Math.ceil(rate * 0.3), rate);
      fb.scheduleCallCue(name, ctx, 0, fb.callCuePeak(0.85));
      const pcm = (await ctx.startRendering()).getChannelData(0);
      let peak = 0, last = 0, jump = 0;
      for (let i = 0; i < pcm.length; i++) {
        const v = Math.abs(pcm[i]);
        if (v > peak) peak = v;
        if (v > 1e-4) last = i;
        if (i) jump = Math.max(jump, Math.abs(pcm[i] - pcm[i - 1]));
      }
      out[name] = { dbfs: 20 * Math.log10(peak), ms: Math.round(1000 * (last + 1) / rate), first: Math.abs(pcm[0]), jump };
    }
    return out;
  });
  log(JSON.stringify(rendered));
  for (const [name, r] of Object.entries(rendered)) {
    assert(r.dbfs > -25 && r.dbfs < -23, `${name}: peak ${r.dbfs.toFixed(1)} dBFS`);
    assert(r.ms >= 140 && r.ms <= 190, `${name}: ${r.ms} ms long`);
    // A sine at <700 Hz and this level moves < 0.006 per sample at 48 kHz; a click would jump far more.
    assert(r.first < 1e-3 && r.jump < 0.01, `${name}: starts at ${r.first}, largest step ${r.jump}`);
  }
  log('C4 the cues render short, quiet and click-free');

  await hangUp(page);
  await resetServerSettings(page);
}
