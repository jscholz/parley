// Live dictation in the web composer, the iPhone app's way (2026-12-17):
//   - the composer's bottom row becomes the dictation row (✕ · waveform ·
//     timer · ■ · ↑; "Connecting…" first) while the text box stays where it
//     is and stays editable;
//   - a final dictated mid-sentence is FITTED where it lands (regression case:
//     "Can you add a section| about where we landed" + "At the bottom." →
//     "Can you add a section at the bottom about where we landed");
//   - the join rule drops a pause's full stop between two dictated finals
//     ("I want to." + "Go home." → "I want to go home.");
//   - two-pass (dictationTwoPass on): ■ / ↑ turn the mic off, send
//     `dictation-finish {id}` on the data channel, say "Finishing…", and swap
//     the bridge's `dictation-final {id, text}` in for the words dictated
//     live — unless the user typed meanwhile (then the live text stays);
//   - two-pass off: ↑ sends at once, no dictation-finish;
//   - ✕ drops the phrase in progress.
//
// Mocked at the data-channel level (FakePC pattern from
// dictate-reconnect-amber-on-mic): transcripts arrive as the bridge's
// envelopes, and the fake channel answers dictation-finish like
// audio-bridge/dictation_final.py does. Everything else is the real path:
// __micDispatch('tap') → startDictate → WebRTCSTTProvider → dictate.ts.

import { waitForReady, resetServerSettings, assert, pollUntil, shot } from './lib.mjs';

export const NAME = 'dictate-live-row';
export const DESCRIPTION = 'Live dictation: dictation row with an editable text box, fitted finals, join rule, two-pass replace/keep, two-pass off sends at once, ✕ drops the phrase';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const HIS_BEFORE = 'Can you add a section';
const HIS_AFTER = ' about where we landed';

export default async function run({ page, log }) {
  await page.addInitScript(() => {
    window.__TEST_FAKE_PCS__ = [];
    window.__DC_SENT__ = [];
    // How the fake bridge answers dictation-finish: { text, delayMs } or null (never).
    window.__DF_REPLY__ = null;
    class FakePC extends EventTarget {
      constructor() {
        super();
        this.localDescription = null;
        this.connectionState = 'new';
        this.iceConnectionState = 'new';
        this.dc = null;
        window.__TEST_FAKE_PCS__.push(this);
      }
      addTrack() {}
      addTransceiver() { return { direction: 'sendrecv', sender: { replaceTrack: async () => {} } }; }
      createDataChannel(label) {
        const dc = new EventTarget();
        dc.readyState = 'open';
        dc.label = label;
        dc.send = (data) => {
          let msg = null;
          try { msg = JSON.parse(data); } catch { /* not JSON */ }
          window.__DC_SENT__.push(msg);
          if (msg?.type === 'dictation-finish' && window.__DF_REPLY__) {
            const { text, delayMs = 300 } = window.__DF_REPLY__;
            setTimeout(() => dc.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'dictation-final', id: msg.id, text }),
            })), delayMs);
          }
        };
        dc.close = () => { dc.readyState = 'closed'; };
        queueMicrotask(() => { try { dc.dispatchEvent(new Event('open')); } catch {} });
        this.dc = dc;
        return dc;
      }
      async createOffer() { return { sdp: 'v=0\r\n(fake offer)\r\n', type: 'offer' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() {}
      async addIceCandidate() {}
      async getStats() { return new Map(); }
      close() { this.connectionState = 'closed'; }
      _setConnectionState(s) {
        this.connectionState = s;
        this.dispatchEvent(new Event('connectionstatechange'));
      }
    }
    window.RTCPeerConnection = FakePC;
    /** The bridge speaking on the newest peer's data channel. */
    window.__bridge = (env) => {
      const pcs = window.__TEST_FAKE_PCS__;
      pcs[pcs.length - 1]?.dc?.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(env) }));
    };
  });

  let offers = 0;
  await page.route('**/api/rtc/offer', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    offers++;
    // The first dictation answers slowly, so its row is seen saying Connecting….
    if (offers === 1) await new Promise((r) => setTimeout(r, 800));
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ peer_id: `fake-peer-${offers}`, sdp: 'v=0\r\n(fake answer)\r\n', type: 'answer' }) });
  });
  await page.route('**/api/rtc/ice', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/rtc/close', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));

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
  const finishSent = () => page.evaluate(() => window.__DC_SENT__.filter((m) => m?.type === 'dictation-finish').length);
  const sentBubble = (t) => page.evaluate((x) => Array.from(document.querySelectorAll('#transcript .line.s0'))
    .some((el) => el.dataset?.text === x || el.textContent.includes(x)), t);

  /** Tap the mic with the caret where it is, wait for the row, connect the peer. */
  async function startLive(label) {
    const before = await page.evaluate(() => window.__TEST_FAKE_PCS__.length);
    await page.evaluate(() => {
      const ta = document.getElementById('composer-input');
      window.__micDispatch('tap', ta.selectionStart);
    });
    await pollUntil(page, (n) => window.__TEST_FAKE_PCS__.length > n, before, { timeout: 5_000, label: `${label}: no peer opened` });
    await page.evaluate(() => { const p = window.__TEST_FAKE_PCS__; p[p.length - 1]._setConnectionState('connected'); });
    await pollUntil(page, async () => {
      const d = await import('/build/audio/realtime/dictate.mjs');
      const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
      return d.isActive() && bar && bar.querySelector('.memo-status')?.hidden;
    }, undefined, { timeout: 6_000, label: `${label}: the live row never left "Connecting…"` });
  }
  const waitRowGone = (label) => pollUntil(page, async () => {
    const d = await import('/build/audio/realtime/dictate.mjs');
    return !d.isActive() && !document.querySelector('.memo-bar');
  }, undefined, { timeout: 6_000, label: `${label}: dictation should be over and its row gone` });
  const click = (sel) => page.evaluate((s) => document.querySelector(s)?.click(), sel);

  // ── 1. The row, an editable text box, a mid-sentence example, two-pass replace ──
  await setTwoPass(true);
  await setComposer(HIS_BEFORE + HIS_AFTER, HIS_BEFORE.length);
  const pcsBefore = await page.evaluate(() => window.__TEST_FAKE_PCS__.length);
  // Not awaited in the page: the dispatch resolves only once connected.
  await page.evaluate((c) => { void window.__micDispatch('tap', c); }, HIS_BEFORE.length);
  // The row is up at once, saying Connecting… while the peer is signalled.
  const early = await pollUntil(page, () => {
    const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
    const st = bar?.querySelector('.memo-status');
    return bar ? { status: st && !st.hidden ? st.textContent.trim() : null} : null;
  }, undefined, { timeout: 4_000, label: '1: the live dictation row never appeared' });
  assert(early.status === 'Connecting…', `1: the row must say "Connecting…" until the stream is up, got ${JSON.stringify(early.status)}`);
  log('1 ✓ row up at once, saying Connecting…');
  await pollUntil(page, (n) => window.__TEST_FAKE_PCS__.length > n, pcsBefore, { timeout: 5_000, label: '1: no peer opened' });
  await page.evaluate(() => { const p = window.__TEST_FAKE_PCS__; p[p.length - 1]._setConnectionState('connected'); });
  await pollUntil(page, () => document.querySelector('.memo-bar.dictation-bar[data-mode="live"] .memo-status')?.hidden === true,
    undefined, { timeout: 6_000, label: '1: the row never swapped Connecting… for the waveform' });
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
    return st && !st.hidden && /Finishing/.test(st.textContent);
  }, undefined, { timeout: 2_000, label: '1: ■ with two-pass must show "Finishing…" while it waits' });
  await shot(page, 'dictation-row-finishing');
  assert(await finishSent() === 1, '1: ■ with two-pass must send exactly one dictation-finish');
  await waitRowGone('1');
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
  assert((await value()).includes('drop this part'), '5: the interim must be showing before ✕');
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
  await pollUntil(page, () => !document.querySelector('.composer-quote-view .cq-muted'), undefined,
    { timeout: 3_000, label: '5: nothing may stay muted after the dictation ends' });
  log('5 ✓ ✕ dropped the unfinished phrase, kept the finished one');

  await resetServerSettings(page, { dictateRealtime: true });
  log('PASS: live dictation row, fitting, join rule and two-pass behave as on the iPhone');
}
