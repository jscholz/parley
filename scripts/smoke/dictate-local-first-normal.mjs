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
  await pollUntil(page, () => document.getElementById('btn-mic')?.classList.contains('listening'), undefined,
    { timeout: 3_000, label: 'd: the mic button must show it is listening while recording' });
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
  // Two-pass off sends at once only on a link in step (else it finishes first):
  // wait until the bridge sees frames at the pace of speech (host side).
  for (const t0 = Date.now(); !bridge.inStep(); await page.waitForTimeout(25)) {
    if (Date.now() - t0 > 6_000) throw new Error('d2: the link never got in step');
  }
  const sentText = (await composerValue(page)).trim();
  await page.evaluate(() => document.querySelector('.memo-bar .memo-send')?.click());
  await pollUntil(page, () => document.querySelectorAll('#transcript .line.s0').length > 0
    && (document.getElementById('composer-input')?.value ?? '') === '', undefined,
  { timeout: 5_000, label: 'd2: ↑ with two-pass off must send straight away' });
  await waitDictationOver(page, 'd2');
  assert(bridge.finishes.length === finishes, 'd2: two-pass off on a link in step must not wait for a finish');
  log(`d2 ✓ two-pass off: ↑ sent the live words at once ("${sentText.slice(0, 40)}")`);

  // ── ✕ while "Finishing…", then a new take at once: the cancelled take's
  // late finish must not stop or discard the new one (2026-12-25). ──
  await setLiveDictation(page, { twoPass: true });
  bridge.finalDelayMs = 3_000;
  await tapLiveDictation(page);
  await waitRecording(page, 'd3');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 2,
    undefined, { timeout: 8_000, label: 'd3: no live words' });
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => /Finishing|Catching up/.test(document.querySelector('.dictation-bar .memo-status')?.textContent ?? ''),
    undefined, { timeout: 3_000, label: 'd3: never Finishing' });
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'd3');
  bridge.finalDelayMs = 150;
  await tapLiveDictation(page);
  await waitRecording(page, 'd3b');
  await page.waitForTimeout(3_500);   // past when take 1's bridge would have answered
  const still = await page.evaluate(async () => ({
    active: (await import('/build/audio/realtime/dictate.mjs')).isActive(),
    owner: (await import('/build/audio/shared/capture.mjs')).currentOwner(),
  }));
  assert(still.active && still.owner === 'dictation', `d3: the new take must still be recording, got ${JSON.stringify(still)}`);
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'd3b');
  assert(await page.evaluate(async () => (await import('/build/audio/shared/capture.mjs')).currentOwner()) === null, 'd3: microphone freed');
  log('d3 ✓ ✕ while finishing, then a new take: the new take is untouched; the microphone is freed after each');

  // ── Esc, then Esc again while finishing, on a link in step: stop at once
  // with the live words (they cover the take) — no batch upload (2026-12-25). ──
  let uploads = 0;
  await page.route(/\/transcribe(\?|$)/, (route) => { uploads++; return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true,"transcript":"x"}' }); });
  await setLiveDictation(page, { twoPass: true });
  bridge.finalDelayMs = 8_000;
  await tapLiveDictation(page);
  await waitRecording(page, 'd4');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 3,
    undefined, { timeout: 8_000, label: 'd4: no live words' });
  for (const t0 = Date.now(); !bridge.inStep(); await page.waitForTimeout(25)) {
    if (Date.now() - t0 > 6_000) throw new Error('d4: the link never got in step');
  }
  const liveD4 = (await composerValue(page)).trim();
  await page.keyboard.press('Escape');
  await pollUntil(page, () => /Finishing|Catching up/.test(document.querySelector('.dictation-bar .memo-status')?.textContent ?? ''),
    undefined, { timeout: 3_000, label: 'd4: Esc must finish' });
  const t4 = Date.now();
  await page.keyboard.press('Escape');
  await waitDictationOver(page, 'd4', 3_000);
  assert(Date.now() - t4 < 2_000, `d4: the second Esc must stop at once (took ${Date.now() - t4} ms)`);
  await page.waitForTimeout(500);
  const afterD4 = (await composerValue(page)).trim();
  assert(wordsIn(afterD4).length >= wordsIn(liveD4).length && completeRun(wordsIn(afterD4)), `d4: the live words stay, got "${afterD4}"`);
  assert(uploads === 0 && !(await page.evaluate(() => !!document.querySelector('.memo-bar'))), 'd4: no batch upload, no Transcribing row');
  bridge.finalDelayMs = 150;
  log('d4 ✓ second Esc while finishing: stopped at once, live words kept, nothing uploaded');
  await resetServerSettings(page, { dictateRealtime: true });
}
