// Local-first live dictation (2026-12-24), (e): recording, the start chime
// and the moving waveform begin at the tap and never wait for the network.
//
// The bridge's admission POST is held unanswered for the whole check, so no
// socket can exist: the start chime ('listening') and a waveform that moves
// with the real microphone (AUDIO_FIXTURE feeds a tone into getUserMedia)
// must still arrive, quickly. Then ■ with the link still down hands the
// complete recording to the batch route.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge } from './lib-dictation-socket.mjs';
import { tapLiveDictation, waveformSnapshot, setLiveDictation } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-start-offline';
export const DESCRIPTION = 'Local-first dictation: chime and moving waveform at the tap with no network answer; the take still transcribes by the batch route';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page, { admit: 'hang' });
  const posts = [];
  await page.route(/\/transcribe(\?|$)/, async (route) => {
    const body = route.request().postDataBuffer();
    posts.push({ type: route.request().headers()['content-type'], bytes: body?.length ?? 0 });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, transcript: 'Recorded with no network.' }) });
  });
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await setLiveDictation(page, { twoPass: true });

  // Nothing the recording needs may come from the server once the app is up:
  // every request from the tap on is recorded (the worklet's code is inline).
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  const tapAt = await tapLiveDictation(page);
  // The chime, from the page's own feedback log.
  const chime = await pollUntil(page, () => (window.__TEST_FEEDBACK_LOG__ || []).find((e) => e.type === 'listening')?.t,
    undefined, { timeout: 5_000, label: 'e: no start chime while the network was unanswered' });
  const chimeMs = chime - tapAt;
  assert(chimeMs < 2_000, `e: the start chime took ${chimeMs} ms after the tap`);
  log(`e ✓ start chime ${chimeMs} ms after the tap`);

  // The waveform moves with the microphone (two different frames, voiced bars).
  const a = await pollUntil(page, waveformSnapshot, undefined, { timeout: 5_000, label: 'e: the waveform never showed voiced bars' });
  await page.waitForTimeout(400);
  const b = await pollUntil(page, waveformSnapshot, undefined, { timeout: 5_000, label: 'e: the waveform stopped' });
  assert(a.sig !== b.sig, 'e: the waveform must move between frames');
  log(`e ✓ waveform moving (${a.voiced} → ${b.voiced} voiced pixels)`);

  // Nothing came back from the network: no admission answered, no socket.
  assert(bridge.admissions >= 1, 'e: the link should be trying in parallel');
  assert(bridge.admitted === 0 && bridge.sockets.length === 0,
    `e: the network must not have answered (admitted ${bridge.admitted}, sockets ${bridge.sockets.length})`);
  log(`e ✓ chime + waveform with ${bridge.admissions} admission(s) unanswered and no socket`);
  const fetched = requests.filter((u) => /\.(m?js|wasm)$/.test(new URL(u).pathname));
  assert(fetched.length === 0, `e: recording must load nothing from the server, it fetched ${JSON.stringify(fetched)}`);
  log('e ✓ no asset fetched to start recording (worklet inline)');

  // A few seconds later the row says so quietly; recording goes on.
  await pollUntil(page, () => {
    const note = document.querySelector('.dictation-bar .memo-note');
    return note && !note.hidden && /still recording/i.test(note.textContent) && document.getElementById('btn-mic')?.classList.contains('reconnecting');
  }, undefined, { timeout: 8_000, label: 'e: the row never said "Offline — still recording"' });
  log('e ✓ row: "Offline — still recording" (amber), waveform still running');

  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => (document.getElementById('composer-input')?.value ?? '').includes('Recorded with no network'),
    undefined, { timeout: 15_000, label: 'e: the batch route never delivered the recording' });
  assert(posts.length === 1 && /audio\/wav/.test(posts[0].type), `e: one WAV upload expected, got ${JSON.stringify(posts)}`);
  log(`e ✓ ■ → batch route (${Math.round(posts[0].bytes / 1024)} KB WAV) → composer`);
  bridge.releaseHeld();
  await resetServerSettings(page, { dictateRealtime: true });
}
