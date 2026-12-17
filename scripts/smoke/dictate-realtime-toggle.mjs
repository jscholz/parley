// Pins the dictateRealtime toggle (#112): a mic-button TAP must route to
// batch-memo transcription when realtime dictation is OFF, and to live
// streaming dictation when it's ON.
//
// Why: per-pause streaming finals over-punctuate long-form speech. The
// fix lets the user flip dictation to "record the whole utterance, batch
// one /transcribe on stop, drop the clean transcript into the composer
// WITHOUT auto-send". That OFF path reuses the memo/outbox pipeline via
// startDictate → startMemo(false) (the fork lives in main.ts startDictate).
//
// The streaming-ON injection path is covered by dictate-cursor-injection
// and the memo→composer half by memo-outbox-flow; THIS test pins the new
// contract — that startDictate consults settings.dictateRealtime and
// forks accordingly. Observable: the batch dictation row (a MediaRecorder
// recording, `.dictation-bar[data-mode=batch]`) appears ONLY on the OFF
// path; on the OFF path ■ lands the transcript in the composer and does
// NOT submit, ↑ lands it and sends. ON shows the live row instead.
//
// 2026-12-17: both paths draw the dictation row (✕ · waveform · timer ·
// ■ · ↑), the iPhone app's; the relocated ✓ send button is gone.
//
// Driven via window.__micDispatch (a test hook mirroring window.__listen)
// so we exercise the real startMicMode('tap') dispatch without
// synthesizing pointer-gesture timing. /transcribe is stubbed; the shared
// browser's fake media device satisfies getUserMedia + MediaRecorder.

import { waitForReady, resetServerSettings, assert, pollUntil, shot } from './lib.mjs';

export const NAME = 'dictate-realtime-toggle';
export const DESCRIPTION = 'Mic tap forks on settings.dictateRealtime: OFF → batch memo into composer (no auto-send), ON → live streaming dictation (no memo bar)';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const setDictateRealtime = (page, value) =>
  page.evaluate(async (v) => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', v);
    return settings.get().dictateRealtime;
  }, value);

const composerValue = (page) =>
  page.evaluate(() => document.getElementById('composer-input')?.value ?? '');

const memoBarPresent = (page) =>
  page.evaluate(() => !!document.querySelector('.memo-bar'));

const batchRowPresent = (page) =>
  page.evaluate(() => !!document.querySelector('.memo-bar.dictation-bar[data-mode="batch"]'));

const voiceMemoCardCount = (page) =>
  page.evaluate(() => document.querySelectorAll('#transcript .memo-card').length);

const userBubbleCount = (page, text) =>
  page.evaluate((t) =>
    Array.from(document.querySelectorAll('#transcript .line.s0'))
      .filter((el) => el.dataset?.text === t || el.textContent.includes(t)).length,
    text);

export default async function run({ page, log }) {
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false });

  const TRANSCRIPT = 'this is a long form dictation that should not auto send';
  await page.route(/\/transcribe(\?|$)/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, transcript: TRANSCRIPT }),
    }),
  );

  // ── OFF: tap routes to memo (batch) — recording bar appears ──────────
  const offVal = await setDictateRealtime(page, false);
  assert(offVal === false, `expected dictateRealtime=false in-memory, got ${offVal}`);

  await page.evaluate(() => window.__micDispatch('tap'));
  await page.waitForSelector('.memo-bar', { timeout: 8_000 });
  assert(await memoBarPresent(page),
    'OFF: a mic tap with dictateRealtime=false must enter memo (batch) mode — the .memo-bar recording UI never appeared, so startDictate did not fork to startMemo.');
  log('OFF ✓ tap entered memo recording mode (.memo-bar present)');

  // 2026-12-17: from an EMPTY (one-row) composer the bar landed in the first
  // grid cell — squeezed top-left, waveform invisible. It must span the
  // composer's bottom row, with room for the waveform.
  await pollUntil(page, () => {
    const box = document.querySelector('.composer');
    const bar = document.querySelector('.memo-bar');
    const wave = bar?.querySelector('canvas');
    if (!box || !bar || !wave) return false;
    const b = box.getBoundingClientRect(), r = bar.getBoundingClientRect();
    return !box.classList.contains('compact') && r.width >= b.width * 0.8 && wave.getBoundingClientRect().width >= 80;
  }, undefined, { timeout: 4_000, label: 'OFF: the memo bar must span the composer (not compact) with a visible waveform' });
  await shot(page, 'memo-bar');
  log('OFF ✓ memo bar spans the composer, waveform visible');

  // The dictation row: ✕ · waveform · timer · ■ · ↑, in that order, and the
  // text box above it still there and editable.
  const layout = await page.evaluate(() => {
    const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="batch"]');
    const ta = document.getElementById('composer-input');
    const order = bar ? Array.from(bar.children).filter((el) => !el.hidden).map((el) => el.className.split(' ').find((c) => c.startsWith('memo-') && c !== 'memo-btn') || el.tagName) : [];
    const r = ta?.getBoundingClientRect();
    return { order, taVisible: !!r && r.height > 20 && r.width > 100, taEditable: !!ta && !ta.disabled && !ta.readOnly };
  });
  assert(JSON.stringify(layout.order) === JSON.stringify(['memo-trash', 'memo-wave', 'memo-timer', 'memo-stop', 'memo-send']),
    `OFF: the batch row must read ✕ · waveform · timer · ■ · ↑, got ${JSON.stringify(layout.order)}`);
  assert(layout.taVisible && layout.taEditable, 'OFF: the text box must stay in place and editable while recording');
  log('OFF ✓ batch row is ✕ · waveform · timer · ■ · ↑ under an editable text box');

  // Let MediaRecorder capture a few hundred ms of (silent fake-device)
  // audio before stopping — an instant stop yields a null/empty blob and
  // handleMemoResult would have nothing to transcribe.
  await page.waitForTimeout(600);

  // Stop the recording the way the user does — ■ (keep the words). The
  // transcript should land in the composer and NOT be submitted.
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await page.waitForFunction(
    (t) => (document.getElementById('composer-input')?.value ?? '').includes(t),
    TRANSCRIPT, { timeout: 8_000 },
  );
  assert((await composerValue(page)).includes(TRANSCRIPT),
    'OFF: stopped batch recording should drop the transcript into the composer');
  assert((await userBubbleCount(page, TRANSCRIPT)) === 0,
    'OFF: batch dictation must NOT auto-send — no user bubble should appear');
  // Dictation is ephemeral INPUT, not a message: the batch path must route
  // through transcribeToComposer, which renders NO voice-memo card. A card
  // here means startMemo wrongly fell back to handleMemoResult (the bug).
  assert((await voiceMemoCardCount(page)) === 0,
    'OFF: batch dictation must NOT render a voice-memo card in the transcript — it should be ephemeral composer input, not a message.');
  assert(!(await memoBarPresent(page)),
    'OFF: the memo bar should be torn down after the recording is sent');
  log('OFF ✓ transcript landed in composer, no card, not submitted');

  // ↑ in batch: stop, land the words at the caret, then send them.
  await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  await page.evaluate(() => window.__micDispatch('tap'));
  await page.waitForSelector('.memo-bar.dictation-bar[data-mode="batch"]', { timeout: 8_000 });
  await page.waitForTimeout(600);
  await page.evaluate(() => document.querySelector('.memo-bar .memo-send')?.click());
  await pollUntil(page, (t) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === t || el.textContent.includes(t)), TRANSCRIPT,
  { timeout: 10_000, label: 'OFF: ↑ must send the batch transcript once it lands' });
  await pollUntil(page, () => !document.querySelector('.memo-bar')
    && (document.getElementById('composer-input')?.value ?? '') === '', undefined,
  { timeout: 4_000, label: 'OFF: after ↑ the row is gone and the composer is empty' });
  log('OFF ✓ ↑ transcribed, landed and sent');
  // ── ON: tap routes to live streaming dictation — no memo bar ─────────
  // Clear the composer so a stray match can't pass the ON assertion.
  await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); }
  });
  const onVal = await setDictateRealtime(page, true);
  assert(onVal === true, `expected dictateRealtime=true in-memory, got ${onVal}`);

  // Watch for a batch recording row for the whole first second: the
  // streaming path shows the LIVE row (it may fail to connect here — no
  // audio bridge in the sandbox — and take itself down), never the batch one.
  await page.evaluate(() => {
    window.__sawBatchRow = false;
    window.__sawLiveRow = false;
    const mo = new MutationObserver(() => {
      if (document.querySelector('.memo-bar.dictation-bar[data-mode="batch"]')) window.__sawBatchRow = true;
      if (document.querySelector('.memo-bar.dictation-bar[data-mode="live"]')) window.__sawLiveRow = true;
    });
    mo.observe(document.body, { childList: true, subtree: true });
    window.__rowWatch = mo;
  });
  await page.evaluate(() => window.__micDispatch('tap'));
  await page.waitForTimeout(1_000);
  const seen = await page.evaluate(() => { window.__rowWatch.disconnect(); return { batch: window.__sawBatchRow, live: window.__sawLiveRow }; });
  assert(!seen.batch && !(await batchRowPresent(page)),
    'ON: a mic tap with dictateRealtime=true must use live streaming dictation, NOT a batch recording — the batch row appeared, so the fork ignored the toggle.');
  assert(seen.live, 'ON: live dictation must show the live dictation row (Connecting… then the waveform)');
  await page.evaluate(async () => { const d = await import('/build/audio/realtime/dictate.mjs'); await d.stop(); });
  log('ON ✓ tap did NOT enter batch mode (live row, streaming dictation path)');

  log('PASS: dictateRealtime gates the mic-tap dispatch (OFF=batch-memo→composer, ON=streaming)');
}
