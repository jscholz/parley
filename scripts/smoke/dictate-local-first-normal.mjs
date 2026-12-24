// Local-first live dictation (2026-12-24), (d): a normal link. Interims and
// finals stream into the composer while recording; ■ swaps the bridge's
// transcript of the complete take in for the live words (replaced, never
// appended); two-pass off on a link in step stops and sends at once.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge, wordsIn, completeRun } from './lib-dictation-socket.mjs';
import { tapLiveDictation, setLiveDictation, waitRecording, waitDictationOver, composerValue } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-normal';
export const DESCRIPTION = 'Local-first dictation on a good link: interims and finals stream live, the complete-take final replaces them';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page);
  bridge.finalText = (take) => `Complete: ${bridge.words(take)}.`;
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await setLiveDictation(page, { twoPass: true });

  await tapLiveDictation(page);
  await waitRecording(page, 'd');
  // An interim shows (drawn muted) before its final.
  await pollUntil(page, () => {
    const m = document.querySelector('.composer-quote-view:not(.composer-quote-bars) .cq-muted');
    return !!m && /\bw\d+\b/i.test(m.textContent);
  }, undefined, { timeout: 8_000, label: 'd: no interim was shown while speaking' });
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 6,
    undefined, { timeout: 8_000, label: 'd: live finals did not stream' });
  const live = wordsIn(await composerValue(page));
  assert(completeRun(live), `d: live words in order, once each: ${JSON.stringify(live)}`);
  assert(bridge.interims > 0, 'd: the bridge sent interims');
  log(`d ✓ interims and finals streamed live (${live.length} words)`);
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => /Finishing|Catching up/.test(document.querySelector('.dictation-bar .memo-status')?.textContent ?? ''),
    undefined, { timeout: 3_000, label: 'd: ■ must say "Finishing…" while the final is made' });
  await waitDictationOver(page, 'd');
  const value = await composerValue(page);
  const words = wordsIn(value);
  assert(/^Complete:/.test(value.trim()), `d: the complete-take final must replace the live words, got "${value}"`);
  assert(completeRun(words), `d: the final has every word once, got ${JSON.stringify(words)}`);
  assert(bridge.finishes.at(-1)?.twoPass === true, 'd: two-pass asked of the bridge');
  log(`d ✓ final replaced the live words: "${value.slice(0, 60)}…"`);

  // Two-pass off on a link in step: ↑ stops and sends at once.
  await setLiveDictation(page, { twoPass: false });
  const finishes = bridge.finishes.length;
  await tapLiveDictation(page);
  await waitRecording(page, 'd2');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 3,
    undefined, { timeout: 8_000, label: 'd2: no live words' });
  // Two-pass off sends at once only on a link in step (else it finishes first).
  await pollUntil(page, async () => !(await import('/build/audio/realtime/localFirstDictation.mjs')).defaultLocalFirstProvider.needsFinish(),
    undefined, { timeout: 6_000, label: 'd2: the link never caught up' });
  const sentText = (await composerValue(page)).trim();
  await page.evaluate(() => document.querySelector('.memo-bar .memo-send')?.click());
  await pollUntil(page, () => document.querySelectorAll('#transcript .line.s0').length > 0
    && (document.getElementById('composer-input')?.value ?? '') === '', undefined,
  { timeout: 5_000, label: 'd2: ↑ with two-pass off must send straight away' });
  await waitDictationOver(page, 'd2');
  assert(bridge.finishes.length === finishes, 'd2: two-pass off on a link in step must not wait for a finish');
  log(`d2 ✓ two-pass off: ↑ sent the live words at once ("${sentText.slice(0, 40)}")`);
  await resetServerSettings(page, { dictateRealtime: true });
}
