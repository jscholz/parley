// Local-first live dictation (2026-12-24), (c): the socket never works.
// Recording runs regardless (the row says so quietly); ■ hands the complete
// local recording to the batch route (memoOutbox, durable) and the words
// land in the composer where the caret was at the tap. ↑ waits for them,
// then sends.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge } from './lib-dictation-socket.mjs';
import { tapLiveDictation, setLiveDictation, waitRecording, waitDictationOver, composerValue } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-never-connects';
export const DESCRIPTION = 'Local-first dictation: with no socket at all the recording goes on, and stop/send deliver it through the batch route';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page, { admit: 'refuse' });
  const posts = [];
  let reply = 'Every word arrives anyway.';
  await page.route(/\/transcribe(\?|$)/, async (route) => {
    const body = route.request().postDataBuffer();
    posts.push({ type: route.request().headers()['content-type'], bytes: body?.length ?? 0 });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, transcript: reply }) });
  });
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await setLiveDictation(page, { twoPass: true });
  await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    ta.value = 'Before after';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // ── ■: the batch route, at the caret of the tap ──
  const t0 = Date.now();
  await tapLiveDictation(page, 'Before'.length);
  await waitRecording(page, 'c');
  await pollUntil(page, () => /still recording/i.test(document.querySelector('.dictation-bar .memo-note')?.textContent ?? ''),
    undefined, { timeout: 8_000, label: 'c: the row never said it is still recording offline' });
  await page.waitForTimeout(Math.max(0, 4_000 - (Date.now() - t0)));
  const recordedMs = Date.now() - t0;
  assert(bridge.admitted === 0 && bridge.sockets.length === 0, 'c: no socket may have opened');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => (document.getElementById('composer-input')?.value ?? '').includes('every word arrives anyway'),
    undefined, { timeout: 15_000, label: 'c: the batch transcript never reached the composer' });
  const value = await composerValue(page);
  assert(/^Before every word arrives anyway after$/.test(value.replace(/\s+/g, ' ').trim()),
    `c: the words must land at the caret of the tap, got "${value}"`);
  assert(posts.length === 1 && /audio\/wav/.test(posts[0].type), `c: one WAV upload, got ${JSON.stringify(posts)}`);
  const seconds = (posts[0].bytes - 44) / 32000;
  assert(seconds >= (recordedMs - 1500) / 1000, `c: the upload must be the complete recording (${seconds.toFixed(1)} s of ${recordedMs} ms)`);
  await waitDictationOver(page, 'c');
  assert(await page.evaluate(async () => (await import('/build/queue.mjs')).pending()) === 0, 'c: the outbox must drain');
  log(`c ✓ ■ with no socket: ${seconds.toFixed(1)} s WAV through the batch route, landed at the tap caret`);

  // ── ↑: the batch transcript, then the send ──
  reply = 'Sent by the batch route.';
  await setLiveDictation(page, { twoPass: true });
  await tapLiveDictation(page, 0);
  await waitRecording(page, 'c2');
  await page.waitForTimeout(1_500);
  await page.evaluate(() => document.querySelector('.memo-bar .memo-send')?.click());
  await pollUntil(page, (t) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === t || el.textContent.includes(t)), 'Sent by the batch route.',
  { timeout: 15_000, label: 'c: ↑ must send the batch transcript once it lands' });
  await pollUntil(page, () => (document.getElementById('composer-input')?.value ?? '') === '' && !document.querySelector('.memo-bar'),
    undefined, { timeout: 6_000, label: 'c: after ↑ the composer is empty and the row gone' });
  log('c ✓ ↑ with no socket: transcribed by the batch route, then sent');

  // ── The link goes for good mid-take: the partial live words make way ──
  reply = 'The whole take, from the batch route.';
  bridge.admit = 'ok';
  await setLiveDictation(page, { twoPass: true });
  await tapLiveDictation(page, 0);
  await waitRecording(page, 'c3');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 3,
    undefined, { timeout: 8_000, label: 'c3: no live words before the drop' });
  bridge.admit = 'refuse';
  bridge.dropAll();
  await pollUntil(page, () => document.getElementById('btn-mic')?.classList.contains('reconnecting'),
    undefined, { timeout: 8_000, label: 'c3: offline never shown' });
  const uploads = posts.length;
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => (document.getElementById('composer-input')?.value ?? '').includes('whole take'),
    undefined, { timeout: 15_000, label: 'c3: the batch transcript never arrived' });
  const c3 = (await composerValue(page)).trim();
  assert(!/\bw\d+\b/i.test(c3), `c3: the partial live words must give way to the complete transcript, got "${c3}"`);
  assert(posts.length === uploads + 1, 'c3: exactly one batch upload');
  log(`c3 ✓ link lost mid-take: partial live words replaced by the batch transcript ("${c3}")`);

  // ── He edits the text, then the link goes: nothing said offline is lost ──
  // (2026-12-25) His edit means the live words stay as he left them; the
  // audio they do not cover goes to the batch route and lands after them.
  reply = 'Said while offline.';
  bridge.admit = 'ok';
  await setLiveDictation(page, { twoPass: true });
  const tap4 = await tapLiveDictation(page, 0);
  await waitRecording(page, 'c4');
  await pollUntil(page, () => ((document.getElementById('composer-input')?.value ?? '').match(/\bw\d+\b/gi) || []).length >= 8,
    undefined, { timeout: 8_000, label: 'c4: no live words' });
  await page.focus('#composer-input');
  await page.keyboard.press('End');
  await page.keyboard.type(' Typed.');
  bridge.admit = 'refuse';
  bridge.dropAll();
  const offlineAt = Date.now();
  await page.waitForTimeout(2_500);
  const recordedMs4 = Date.now() - tap4;
  const uploads4 = posts.length;
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await pollUntil(page, () => (document.getElementById('composer-input')?.value ?? '').includes('Said while offline'),
    undefined, { timeout: 15_000, label: 'c4: the speech after the edit never arrived (dropped)' });
  const c4 = (await composerValue(page)).trim();
  assert(/\bw1\b/i.test(c4) && c4.includes('Typed.'), `c4: the live words and his edit stay, got "${c4}"`);
  assert(c4.indexOf('Typed.') < c4.indexOf('Said while offline'), `c4: the offline speech lands after the live words, got "${c4}"`);
  assert(posts.length === uploads4 + 1, 'c4: one batch upload');
  const tailSec = (posts.at(-1).bytes - 44) / 32000;
  assert(tailSec >= (recordedMs4 - (offlineAt - tap4)) / 1000 - 0.5 && tailSec < recordedMs4 / 1000 - 0.5,
    `c4: the upload is the audio the live words do not cover (+ overlap), ${tailSec.toFixed(1)} s`);
  log(`c4 ✓ edited, then offline: live words + edit kept, ${tailSec.toFixed(1)} s uncovered audio transcribed after them`);

  // ── The browser says it is offline at the tap: still live-first ──
  // (2026-12-25) Not the legacy memo recorder: the live row records locally,
  // and the take goes to the batch route at stop, landing when online.
  reply = 'Recorded while the browser was offline.';
  bridge.admit = 'refuse';
  await setLiveDictation(page, { twoPass: true });
  await page.context().setOffline(true);
  await tapLiveDictation(page, 0);
  await waitRecording(page, 'c5');
  assert(!(await page.evaluate(() => !!document.querySelector('.memo-bar.dictation-bar[data-mode="batch"]'))), 'c5: offline must not divert to the memo recorder');
  await pollUntil(page, () => /still recording/i.test(document.querySelector('.dictation-bar .memo-note')?.textContent ?? ''),
    undefined, { timeout: 8_000, label: 'c5: offline row note missing' });
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'c5');
  await page.context().setOffline(false);
  await pollUntil(page, async () => {
    await (await import('/build/memoOutbox.mjs')).flushOutbox();
    return (document.getElementById('composer-input')?.value ?? '').includes('Recorded while the browser was offline');
  }, undefined, { timeout: 20_000, label: 'c5: the offline take never landed once online' });
  log('c5 ✓ offline at the tap: live row recorded locally; the take landed through the outbox once online');
  await resetServerSettings(page, { dictateRealtime: true });
}
