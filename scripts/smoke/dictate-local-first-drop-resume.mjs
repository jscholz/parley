// Local-first live dictation (2026-12-24), (b): the socket drops for 4 s
// mid-utterance and comes back. The recording never stops; the new socket
// resumes from the bridge's last acknowledgement (the bridge kept the take),
// so the live words carry on without a repeat, and the final transcript of
// the complete take has every word exactly once.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge, wordsIn, completeRun, FRAMES_PER_WORD } from './lib-dictation-socket.mjs';
import { tapLiveDictation, setLiveDictation, waitRecording, waitDictationOver, composerValue } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-drop-resume';
export const DESCRIPTION = 'Local-first dictation: a 4 s socket drop mid-utterance loses nothing and repeats nothing';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page);
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await setLiveDictation(page, { twoPass: true });

  const t0 = Date.now();
  await tapLiveDictation(page);
  await waitRecording(page, 'b');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 3,
    undefined, { timeout: 6_000, label: 'b: no live words on a good link' });
  await page.waitForTimeout(Math.max(0, 3_000 - (Date.now() - t0)));
  // The network goes: every socket drops and admissions fail for 4 s.
  bridge.admit = 'refuse';
  bridge.dropAll();
  const droppedAt = Date.now();
  const before = wordsIn(await composerValue(page));
  log(`b · dropped at +${droppedAt - t0} ms with ${before.length} live words`);
  await pollUntil(page, () => document.getElementById('btn-mic')?.classList.contains('reconnecting')
    && /still recording/i.test(document.querySelector('.dictation-bar .memo-note')?.textContent ?? ''),
  undefined, { timeout: 6_000, label: 'b: the row never showed the quiet offline state' });
  log('b ✓ offline shown quietly (amber), still recording');
  await page.waitForTimeout(Math.max(0, 4_000 - (Date.now() - droppedAt)));
  bridge.admit = 'ok';
  const startsBefore = bridge.starts.length;
  await pollUntil(page, () => !document.getElementById('btn-mic')?.classList.contains('reconnecting'),
    undefined, { timeout: 8_000, label: 'b: the link never came back' });
  assert(bridge.starts.length > startsBefore, 'b: a new socket must have started');
  const resume = bridge.starts.at(-1).resume;
  log(`b ✓ link back ${Date.now() - droppedAt - 4_000} ms after the network, resume_from=${resume}`);
  // Live words carry on past the gap.
  await pollUntil(page, (n) => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= n + 8,
    before.length, { timeout: 8_000, label: 'b: live words did not resume after the drop' });
  const live = wordsIn(await composerValue(page));
  assert(completeRun(live), `b: live words must run in order with no repeat or hole, got ${JSON.stringify(live)}`);
  log(`b ✓ live words resumed with no repeat: ${live.length} words`);

  await page.waitForTimeout(Math.max(0, 10_000 - (Date.now() - t0)));
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'b');
  const words = wordsIn(await composerValue(page));
  const fin = bridge.finishes.at(-1);
  assert(fin && fin.seq >= 9.5 * 50, `b: the bridge must hold ~10 s, got ${fin?.seq} frames`);
  const expected = Math.ceil(fin.seq / FRAMES_PER_WORD);
  assert(completeRun(words) && words.length === expected, `b: the final must hold w1..w${expected} once each, got ${JSON.stringify(words)}`);
  assert(bridge.protocolErrors.length === 0, `b: protocol errors: ${bridge.protocolErrors}`);
  const take = bridge.sockets.map((s) => s.take).find(Boolean);
  log(`b ✓ final: all ${words.length} words of ${fin.seq} frames; ${take?.dupes ?? 0} unacknowledged frames re-sent and ignored by the bridge`);

  // ── The bridge loses the take (it restarted, or a protocol error ended
  // the take there): the take is replayed and its live words start over —
  // never frozen until the final, never doubled (2026-12-25). ──
  await setLiveDictation(page, { twoPass: true });
  await tapLiveDictation(page);
  await waitRecording(page, 'b2');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 4,
    undefined, { timeout: 8_000, label: 'b2: no live words before the restart' });
  const startsBefore2 = bridge.starts.length;
  bridge.restart();
  for (const t0 = Date.now(); bridge.starts.length === startsBefore2; await page.waitForTimeout(25)) {
    assert(Date.now() - t0 < 6_000, 'b2: no socket after the bridge restart');
  }
  // The replay rebuilds the words from w1, and they keep coming past the restart point.
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 10,
    undefined, { timeout: 10_000, label: 'b2: live words froze after the bridge lost the take' });
  const live2 = wordsIn(await composerValue(page));
  assert(completeRun(live2), `b2: after the replay the live words run w1..wN once each, got ${JSON.stringify(live2)}`);
  log(`b2 ✓ bridge lost the take: replayed, live words rebuilt (${live2.length} words, no repeat)`);
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'b2');
  const words2 = wordsIn(await composerValue(page));
  const fin2 = bridge.finishes.at(-1);
  assert(completeRun(words2) && words2.length === Math.ceil(fin2.seq / FRAMES_PER_WORD), `b2: final complete once, got ${JSON.stringify(words2)}`);
  log(`b2 ✓ final: all ${words2.length} words`);
  await resetServerSettings(page, { dictateRealtime: true });
}
