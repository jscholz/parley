// Live dictation in the web composer, the iPhone app's way (2026-12-17):
//   - the composer's bottom row becomes the dictation row (✕ · waveform ·
//     timer · ■ · ↑; "Starting…" until the mic delivers) while the text box stays where it
//     is and stays editable;
//   - a final dictated mid-sentence is FITTED where it lands (regression case:
//     "Can you add a section| about where we landed" + "At the bottom." →
//     "Can you add a section at the bottom about where we landed");
//   - the join rule drops a pause's full stop between two dictated finals
//     ("I want to." + "Go home." → "I want to go home.");
//   - two-pass (dictationTwoPass on): ■ / ↑ turn the mic off, send
//     `finish` on the dictation socket, say "Finishing…", and swap
//     the bridge's `dictation-final {id, text}` in for the words dictated
//     live — unless the user typed meanwhile (then the live text stays);
//   - two-pass off: ↑ sends at once, no dictation-finish;
//   - ✕ drops the phrase in progress.
//
// Mocked at the dictation socket (lib-dictation-socket.mjs; until 2026-12-24
// a WebRTC data-channel fake): transcripts arrive as the bridge's envelopes,
// and the mock answers finish with the page's __DF_REPLY__ as the bridge's
// one-pass transcript. Everything else is the real path: __micDispatch('tap')
// → startDictate → the local-first provider (capture, buffer, link) → dictate.ts.

import { installDictationBridgeCompat, waitSocketStarted } from './lib-dictation-socket.mjs';
import { waitForReady, resetServerSettings, assert, pollUntil, shot } from './lib.mjs';

export const NAME = 'dictate-live-row';
export const DESCRIPTION = 'Live dictation: dictation row with an editable text box, fitted finals, join rule, two-pass replace/keep, two-pass off sends at once, ✕ drops the phrase';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const HIS_BEFORE = 'Can you add a section';
const HIS_AFTER = ' about where we landed';

export default async function run({ page, log }) {
  // The live-dictation socket, mocked (lib-dictation-socket.mjs): the same
  // window.__bridge / window.__DF_REPLY__ surface the data-channel fake had.
  const bridge = await installDictationBridgeCompat(page);

  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  const setTwoPass = (v) => page.evaluate(async (on) => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', true);
    settings.set('dictationTwoPass', on);
  }, v);

  const value = () => page.evaluate(() => document.getElementById('composer-input')?.value ?? '');
  const setComposer = (text, caret = text.length) => page.evaluate(({ t, c }) => {
    const ta = document.getElementById('composer-input');
    ta.focus();
    ta.value = t;
    ta.setSelectionRange(c, c);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }, { t: text, c: caret });
  const user = (text, isFinal) => page.evaluate(({ t, f }) =>
    window.__bridge({ type: 'transcript', role: 'user', text: t, is_final: f }), { t: text, f: isFinal });
  const rowState = () => page.evaluate(() => {
    const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
    if (!bar) return null;
    const st = bar.querySelector('.memo-status');
    return {
      status: st && !st.hidden ? st.textContent.trim() : null,
      order: Array.from(bar.children).filter((el) => !el.hidden)
        .map((el) => el.className.split(' ').find((c) => c.startsWith('memo-') && c !== 'memo-btn') || el.tagName),
    };
  });
  const finishSent = async () => bridge.finishes.length;
  const sentBubble = (t) => page.evaluate((x) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === x || el.textContent.includes(x)), t);

  /** Tap the mic with the caret where it is, wait for the row, connect the peer. */
  async function startLive(label) {
    const before = bridge.started();
    await page.evaluate(() => {
      const ta = document.getElementById('composer-input');
      window.__micDispatch('tap', ta.selectionStart);
    });
    await waitSocketStarted(page, bridge, before, label);
    await pollUntil(page, async () => {
      const d = await import('/build/audio/realtime/dictate.mjs');
      const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
      return d.isActive() && bar && bar.querySelector('.memo-status')?.hidden;
    }, undefined, { timeout: 6_000, label: `${label}: the live row never left "Starting…"` });
  }
  const waitRowGone = (label) => pollUntil(page, async () => {
    const d = await import('/build/audio/realtime/dictate.mjs');
    return !d.isActive() && !document.querySelector('.memo-bar');
  }, undefined, { timeout: 6_000, label: `${label}: dictation should be over and its row gone` });
  const click = (sel) => page.evaluate((s) => document.querySelector(s)?.click(), sel);

  // ── 1. The row, an editable text box, a mid-sentence example, two-pass replace ──
  await setTwoPass(true);
  await setComposer(HIS_BEFORE + HIS_AFTER, HIS_BEFORE.length);
  // Local-first (2026-12-24): the row records without the network. The
  // bridge's admission is held unanswered until the row is recording.
  bridge.admit = 'hang';
  const socketsBefore = bridge.started();
  // The microphone takes 700 ms to open this once, so "Starting…" is seen.
  await page.evaluate(() => {
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      navigator.mediaDevices.getUserMedia = gum;
      await new Promise((r) => setTimeout(r, 700));
      return gum(c);
    };
  });
  // Not awaited in the page: the dispatch resolves only once recording.
  await page.evaluate((c) => { void window.__micDispatch('tap', c); }, HIS_BEFORE.length);
  // The row is up at once: "Starting…" while the microphone opens, then the waveform.
  const early = await pollUntil(page, () => {
    const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
    const st = bar?.querySelector('.memo-status');
    return bar ? { status: st && !st.hidden ? st.textContent.trim() : null} : null;
  }, undefined, { timeout: 4_000, label: '1: the live dictation row never appeared' });
  assert(early.status === 'Starting…', `1: the row must say "Starting…" until the microphone delivers, got ${JSON.stringify(early.status)}`);
  await pollUntil(page, () => document.querySelector('.memo-bar.dictation-bar[data-mode="live"] .memo-status')?.hidden === true,
    undefined, { timeout: 6_000, label: '1: the row never swapped Starting… for the waveform' });
  assert(bridge.admitted === 0, '1: the row must record before the network answers');
  log('1 ✓ row up at once, recording (waveform) with the network still unanswered');
  bridge.admit = 'ok';
  bridge.releaseHeld();
  await waitSocketStarted(page, bridge, socketsBefore, '1');
  const r1 = await rowState();
  assert(JSON.stringify(r1.order) === JSON.stringify(['memo-trash', 'memo-wave', 'memo-timer', 'memo-stop', 'memo-send']),
    `1: the live row must read ✕ · waveform · timer · ■ · ↑, got ${JSON.stringify(r1.order)}`);
  const layout = await page.evaluate(() => {
    const box = document.querySelector('.composer');
    const ta = document.getElementById('composer-input');
    const bar = document.querySelector('.memo-bar');
    const t = ta.getBoundingClientRect(), b = bar.getBoundingClientRect(), c = box.getBoundingClientRect();
    return {
      compact: box.classList.contains('compact'),
      taAbove: t.bottom <= b.top + 1, taVisible: t.height > 20 && t.width > 100,
      editable: !ta.disabled && !ta.readOnly && getComputedStyle(ta).pointerEvents !== 'none',
      barWide: b.width >= c.width * 0.8,
      actionsHidden: getComputedStyle(box.querySelector('.composer-actions')).display === 'none',
    };
  });
  assert(!layout.compact && layout.taAbove && layout.taVisible && layout.barWide && layout.actionsHidden,
    `1: the text box must stay above the row, the row must take the bottom row: ${JSON.stringify(layout)}`);
  assert(layout.editable, '1: the text box must stay editable while dictating');
  log('1 ✓ row ✕ · waveform · timer · ■ · ↑ under the text box, which stays editable');
  await shot(page, 'dictation-row-live');

  await user('At the', false);
  await user('At the bottom.', true);
  const fitted = HIS_BEFORE + ' at the bottom' + HIS_AFTER;
  await pollUntil(page, (want) => document.getElementById('composer-input').value === want, fitted,
    { timeout: 4_000, label: `1: the final must be fitted mid-sentence → "${fitted}"` });
  log(`1 ✓ fitted: "${await value()}"`);

  // ■ with two-pass: Finishing…, dictation-finish sent, one-pass words swapped in.
  await page.evaluate(() => { window.__DF_REPLY__ = { text: 'At the very bottom.', delayMs: 700 }; });
  await click('.memo-bar .memo-stop');
  await pollUntil(page, () => {
    const st = document.querySelector('.memo-bar.dictation-bar .memo-status');
    return st && !st.hidden && /Finishing|Catching up/.test(st.textContent);
  }, undefined, { timeout: 2_000, label: '1: ■ with two-pass must show "Finishing…" (or "Catching up…") while it waits' });
  await shot(page, 'dictation-row-finishing');
  // The socket sends finish once the buffer has drained: poll for it (host side).
  for (const t0 = Date.now(); await finishSent() < 1 && Date.now() - t0 < 8_000;) await page.waitForTimeout(25);
  await waitRowGone('1');
  assert(await finishSent() === 1, '1: ■ with two-pass must send exactly one finish');
  const replaced = HIS_BEFORE + ' at the very bottom' + HIS_AFTER;
  assert(await value() === replaced, `1: two-pass must swap the one-pass words in, fitted: want "${replaced}", got "${await value()}"`);
  log('1 ✓ two-pass replaced the live words with the one-pass transcript, fitted');

  // ── 2. Join rule + two-pass OFF: ↑ sends at once ─────────────────────
  await setTwoPass(false);
  await setComposer('');
  await startLive('2');
  await user('I want to.', true);
  await user('', true);                       // UtteranceEnd: the pause
  await user('Go', false);
  await user('Go home.', true);
  await pollUntil(page, () => document.getElementById('composer-input').value.trim() === 'I want to go home.', undefined,
    { timeout: 4_000, label: `2: join rule — "I want to." + "Go home." must read "I want to go home."` });
  log('2 ✓ join rule: the pause full stop after "to" dropped, next phrase lowercase');
  // Two-pass off sends at once only on a link in step (else it finishes first):
  // wait until the bridge sees frames at the pace of speech (host side).
  for (const t0 = Date.now(); !bridge.inStep(); await page.waitForTimeout(25)) {
    if (Date.now() - t0 > 6_000) throw new Error('2: the link never got in step');
  }
  const sentBefore = await finishSent();
  await click('.memo-bar .memo-send');
  await pollUntil(page, (t) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === t || el.textContent.includes(t)), 'I want to go home.',
  { timeout: 5_000, label: '2: ↑ with two-pass off must send straight away' });
  await waitRowGone('2');
  assert(await finishSent() === sentBefore, '2: two-pass off must not ask the bridge for a one-pass transcript');
  assert((await value()) === '', `2: the composer must be empty after the send, got "${await value()}"`);
  log('2 ✓ two-pass off: ↑ sent immediately, no dictation-finish');

  // ── 3. Two-pass keeps the live text when the user typed during it ────
  await setTwoPass(true);
  await setComposer('');
  await startLive('3');
  await user('Hello there.', true);
  await user('', true);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('Hello there.'), undefined,
    { timeout: 4_000, label: '3: the live words never arrived' });
  await page.focus('#composer-input');
  await page.keyboard.press('End');
  await page.keyboard.type('Typed.');
  await page.evaluate(() => { window.__DF_REPLY__ = { text: 'Hello there, friend.', delayMs: 200 }; });
  await click('.memo-bar .memo-stop');
  await waitRowGone('3');
  const kept = await value();
  assert(kept.includes('Hello there.') && kept.includes('Typed.') && !kept.includes('friend'),
    `3: the user typed during the dictation — the live text must stay, got "${kept}"`);
  log(`3 ✓ edits win: live text kept ("${kept}")`);

  // ── 4. ↑ with two-pass: wait for the one-pass words, then send them ──
  await setComposer('');
  await startLive('4');
  await user('Ship it.', true);
  await user('', true);
  await user('Today', false);
  await page.evaluate(() => { window.__DF_REPLY__ = { text: 'Ship it today.', delayMs: 400 }; });
  await click('.memo-bar .memo-send');
  await pollUntil(page, (t) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === t || el.textContent.includes(t)), 'Ship it today.',
  { timeout: 6_000, label: '4: ↑ with two-pass must send the one-pass transcript' });
  await waitRowGone('4');
  assert(!(await sentBubble('Ship it. Today')), '4: the live text must not have been sent');
  log('4 ✓ ↑ waited for the one-pass words and sent them');

  // ── 5. ✕ drops the phrase in progress, keeps the finished ones ───────
  await setComposer('');
  await startLive('5');
  await user('Keep this.', true);
  await user('drop this part', false);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('drop this part'), undefined,
    { timeout: 4_000, label: '5: the interim must be showing before ✕' });
  // The phrase in progress is drawn muted (composerQuotes.ts); the finished one is not.
  await pollUntil(page, () => {
    const m = document.querySelector('.composer-quote-view:not(.composer-quote-bars) .cq-muted');
    return !!m && m.textContent.includes('drop this part') && !m.textContent.includes('Keep this');
  }, undefined, { timeout: 3_000, label: '5: the phrase in progress must be drawn muted' });
  await shot(page, 'dictation-interim-muted');
  log('5 ✓ the phrase in progress is drawn muted');
  const sent5 = await finishSent();
  await click('.memo-bar .memo-trash');
  await waitRowGone('5');
  assert((await value()).trim() === 'Keep this.', `5: ✕ must drop the phrase in progress only, got "${await value()}"`);
  assert(await finishSent() === sent5, '5: ✕ must not ask for a one-pass transcript');
  await pollUntil(page, async () => (await import('/build/audio/shared/capture.mjs')).currentOwner() === null, undefined,
    { timeout: 3_000, label: '5: ✕ must free the microphone' });
  await pollUntil(page, () => !document.querySelector('.composer-quote-view .cq-muted'), undefined,
    { timeout: 3_000, label: '5: nothing may stay muted after the dictation ends' });
  log('5 ✓ ✕ dropped the unfinished phrase, kept the finished one');

  await resetServerSettings(page, { dictateRealtime: true });
  log('PASS: live dictation row, fitting, join rule and two-pass behave as on the iPhone');
}
