// Local-first live dictation (2026-12-24), (a): the socket connects 5 s late.
//
// The field report: on a weak link, live dictation "is dropping lots of
// words … and taking a long time to connect". Here the bridge's admission
// is held for 5 s of an 8 s utterance. Recording runs from the tap; once the
// socket opens, the 5 s recorded meanwhile drains in order and the live words
// appear (only then); ■ brings the bridge's transcript of the COMPLETE take,
// every word exactly once.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge, wordsIn, completeRun, FRAMES_PER_WORD } from './lib-dictation-socket.mjs';
import { tapLiveDictation, setLiveDictation, waitRecording, waitDictationOver, composerValue } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-late-connect';
export const DESCRIPTION = 'Local-first dictation: a socket 5 s late loses nothing — backlog drains, live words after connect, final has every word once';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page, { admit: 'hang' });
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await setLiveDictation(page, { twoPass: true });

  const t0 = Date.now();
  await tapLiveDictation(page);
  await waitRecording(page, 'a');
  // Nothing live while the link is down.
  await page.waitForTimeout(Math.max(0, 5_000 - (Date.now() - t0)));
  assert(wordsIn(await composerValue(page)).length === 0, 'a: no live words can exist before the socket opens');
  bridge.admit = 'ok';
  bridge.releaseHeld();
  const connectedAt = Date.now();
  log(`a · admission answered ${connectedAt - t0} ms after the tap`);
  // The backlog drains: the live words for the first 5 s arrive at once.
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 8,
    undefined, { timeout: 6_000, label: 'a: the 5 s recorded before the connect did not show as live words' });
  const live = await composerValue(page);
  const liveWords = wordsIn(live);
  assert(completeRun(liveWords), `a: live words must run w1..wN in order once, got ${JSON.stringify(liveWords)}`);
  log(`a ✓ live words appeared only after the connect, backlog first (${liveWords.length} words by +${Date.now() - connectedAt} ms)`);

  await page.waitForTimeout(Math.max(0, 8_000 - (Date.now() - t0)));
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'a');
  const finalText = await composerValue(page);
  const words = wordsIn(finalText);
  const fin = bridge.finishes.at(-1);
  assert(fin, 'a: the take must have been finished over the socket');
  const expected = Math.ceil(fin.seq / FRAMES_PER_WORD);
  assert(fin.seq >= 7.5 * 50, `a: the bridge must hold ~8 s of audio, got ${fin.seq} frames`);
  assert(completeRun(words) && words.length === expected,
    `a: the final must hold w1..w${expected} each once, got ${JSON.stringify(words)} in "${finalText}"`);
  assert(bridge.protocolErrors.length === 0, `a: protocol errors: ${bridge.protocolErrors}`);
  const take = [...bridge.sockets].map((s) => s.take).find(Boolean);
  assert(take && take.nonSilent > 0, 'a: the frames must carry the microphone\'s audio');
  log(`a ✓ final: all ${words.length} words of ${fin.seq} frames (${(fin.seq / 50).toFixed(1)} s), none twice, two_pass=${fin.twoPass}`);
  await resetServerSettings(page, { dictateRealtime: true });
}
