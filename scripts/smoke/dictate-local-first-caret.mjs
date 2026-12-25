// Local-first live dictation, word placement (2026-12-25): every word lands
// where the caret was WHEN IT WAS SPOKEN. He moves the caret (or types) before
// the words of what he just said have appeared, and keeps talking.
//
// Real page, real capture buffer, real socket (to the mock bridge of
// lib-dictation-socket.mjs). The mock speaks scripted words with times on the
// take's clock, chosen around the page's own stamps: the take clock is read
// just before and just after each caret move, so "spoken before the move" is
// a time < the first and "after" a time > the second — no guessing at
// latencies. Each case checks the composer's text and that no phrase is left
// selected.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';
import { installDictationBridge } from './lib-dictation-socket.mjs';
import { setLiveDictation, tapLiveDictation, waitRecording, waitDictationOver, composerValue } from './lib-dictation-flow.mjs';

export const NAME = 'dictate-local-first-caret';
export const DESCRIPTION = 'Local-first dictation places each word at the caret where it was spoken: moves before the words arrive, typing between, moves into the phrase, window returns, a dropped link, two-pass per segment';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

export default async function run({ page, log }) {
  const bridge = await installDictationBridge(page, { autoWords: false });
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });

  const clock = () => page.evaluate(async () =>
    (await import('/build/audio/realtime/localFirstDictation.mjs')).defaultLocalFirstProvider.takeTime());
  const waitClock = async (t) => {
    for (const t0 = Date.now(); (await clock()) < t; await page.waitForTimeout(20)) {
      if (Date.now() - t0 > 8_000) throw Error(`the take clock never reached ${t}`);
    }
  };
  const say = (words, final = false) => {
    assert(bridge.say({ type: 'transcript', role: 'user', is_final: final, text: words.map((w) => w[0]).join(' '), words }),
      'no open dictation socket to speak on');
  };
  /** A caret move done by `act`; the take clock just before and after it. */
  const move = async (act) => {
    const before = await clock();
    await act();
    await page.waitForTimeout(60);   // the selectionchange is delivered
    return { before, after: await clock() };
  };
  const key = (k) => () => page.keyboard.press(k);
  const caretAt = (i) => () => page.evaluate((n) => document.getElementById('composer-input').setSelectionRange(n, n), i);
  const expect = async (label, value) => {
    await pollUntil(page, (v) => {
      const t = document.getElementById('composer-input');
      return t.value === v && t.selectionStart === t.selectionEnd;
    }, value, { timeout: 4_000, label: `${label}: expected "${value}" (no selection)` }).catch(async (e) => {
      const got = await page.evaluate(() => { const t = document.getElementById('composer-input'); return [t.value, t.selectionStart, t.selectionEnd]; });
      throw Error(`${e.message}; got ${JSON.stringify(got)}`);
    });
  };
  const order = (value, words, label) => {
    const at = words.map((w) => value.indexOf(w));
    assert(at.every((i) => i >= 0) && at.every((i, n) => n === 0 || at[n - 1] < i), `${label}: expected ${words.join(' < ')} in "${value}"`);
  };
  /** Start a take on `text` with the caret at `caret`; focus the composer (a tap). */
  const begin = async (label, text, caret) => {
    bridge.finalText = null;
    bridge.finalWords = null;
    await setLiveDictation(page, { twoPass: true });
    await page.evaluate(([t, c]) => {
      const ta = document.getElementById('composer-input');
      ta.value = t;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.setSelectionRange(c, c);
    }, [text, caret]);
    await tapLiveDictation(page, caret);
    await waitRecording(page, label);
    await page.evaluate((c) => { const ta = document.getElementById('composer-input'); ta.focus(); ta.setSelectionRange(c, c); }, caret);
    await page.waitForTimeout(60);
  };

  // ── a: A spoken, the caret moved BEFORE any of A's text arrived, B spoken
  // without a pause → A at the old place, B at the new. ──
  await begin('a', 'alpha  omega', 6);
  await waitClock(1.0);
  let m = await move(key('Home'));
  say([['red', m.before - 0.8, m.before - 0.5], ['fox', m.before - 0.45, m.before - 0.1]]);
  await expect('a', 'alpha red fox omega');
  say([['red', m.before - 0.8, m.before - 0.5], ['fox', m.before - 0.45, m.before - 0.1], ['blue', m.after + 0.1, m.after + 0.4]]);
  await expect('a', 'blue alpha red fox omega');
  say([['Red', m.before - 0.8, m.before - 0.5], ['fox.', m.before - 0.45, m.before - 0.1], ['Blue', m.after + 0.1, m.after + 0.4], ['sky.', m.after + 0.45, m.after + 0.7]], true);
  await expect('a', 'Blue sky alpha red fox omega');
  bridge.finalText = () => 'Red fox. Blue sky.';
  bridge.finalWords = () => [['Red', m.before - 0.8, m.before - 0.5], ['fox.', m.before - 0.45, m.before - 0.1], ['Blue', m.after + 0.1, m.after + 0.4], ['sky.', m.after + 0.45, m.after + 0.7]];
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'a');
  await expect('a', 'Blue sky alpha red fox omega');
  log('a ✓ moved before A appeared: A at the old caret, B at the new; the final kept each where it was spoken');

  // ── b: a move mid-phrase, late words of the phrase after it ──
  await begin('b', 'alpha  omega', 6);
  await waitClock(0.8);
  say([['red', 0.1, 0.4]]);
  await expect('b', 'alpha red omega');
  m = await move(key('End'));
  say([['red', 0.1, 0.4], ['fox', m.before - 0.2, m.before - 0.05], ['jumps', m.after + 0.1, m.after + 0.3]]);
  await expect('b', 'alpha red fox omega jumps');
  say([['red', 0.1, 0.4], ['fox', m.before - 0.2, m.before - 0.05], ['jumps', m.after + 0.1, m.after + 0.3]], true);
  await expect('b', 'alpha red fox omega jumps');
  bridge.finalText = () => 'Red fox jumps.';
  bridge.finalWords = () => [['Red', 0.1, 0.4], ['fox', m.before - 0.2, m.before - 0.05], ['jumps.', m.after + 0.1, m.after + 0.3]];
  await page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click());
  await waitDictationOver(page, 'b');
  await expect('b', 'alpha red fox omega jumps.');
  log('b ✓ moved mid-phrase: its late word stayed with it; two-pass replaced each segment in place');

  // ── c: move, type "x", keep talking ──
  await begin('c', 'alpha  omega', 6);
  await waitClock(0.8);
  const m1 = await move(key('Home'));
  await page.waitForTimeout(500);
  const m2 = await move(() => page.keyboard.type('x'));
  say([['early', m1.before - 0.4, m1.before - 0.1], ['mid', m1.after + 0.05, m1.after + 0.25], ['late', m2.after + 0.1, m2.after + 0.3]], true);
  await pollUntil(page, () => /late/.test(document.getElementById('composer-input').value), undefined, { timeout: 4_000, label: 'c: words never landed' });
  order(await composerValue(page), ['mid', 'x', 'late', 'alpha', 'early', 'omega'], 'c');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'c');
  log('c ✓ move, type, keep talking: before the typing → before it, after → after it');

  // ── d: two moves, and a move INTO the phrase in flight (the original
  // regression: the old anchor must let go) ──
  await begin('d', 'one  two  three', 4);
  await waitClock(0.8);
  say([['red', 0.1, 0.3], ['fox', 0.35, 0.6]]);
  await expect('d', 'one red fox two  three');
  const into = await move(caretAt(7));                 // between "red" and " fox"
  await page.waitForTimeout(400);
  const last = await move(key('End'));
  say([['red', 0.1, 0.3], ['fox', 0.35, 0.6], ['jumps', into.before - 0.2, into.before - 0.05],
    ['blue', into.after + 0.05, into.after + 0.2], ['sky', last.after + 0.1, last.after + 0.3]]);
  await expect('d', 'one red blue fox jumps two  three sky');
  say([['red', 0.1, 0.3], ['box', 0.35, 0.6], ['jumps', into.before - 0.2, into.before - 0.05],
    ['blue', into.after + 0.05, into.after + 0.2], ['sky', last.after + 0.1, last.after + 0.3]], true);
  await expect('d', 'one red blue fox jumps two  three sky');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'd');
  log('d ✓ moved into the phrase in flight: new words there, its late word after it, its shown words no longer rewritten');

  // ── e: leaving the window and coming back — without a click the caret
  // has not moved; with one it has ──
  await begin('e', 'note: ', 6);
  await waitClock(0.6);
  say([['call', 0.1, 0.3]]);
  await expect('e', 'note: call');
  await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    document.hasFocus = () => false;
    ta.dispatchEvent(new FocusEvent('blur'));
    delete document.hasFocus;
    ta.dispatchEvent(new FocusEvent('focus'));
  });
  say([['call', 0.1, 0.3], ['the', 0.35, 0.5]], true);
  await expect('e', 'note: call the');
  const back = await move(key('Home'));
  say([['plumber', back.after + 0.1, back.after + 0.4]], true);
  await expect('e', 'plumber note: call the');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'e');
  log('e ✓ a window return is not a move; a click after it is');

  // ── f: the link drops; the move is stamped from the local buffer anyway,
  // and the words that come after the reconnect land by it ──
  await begin('f', 'alpha  omega', 6);
  await waitClock(0.8);
  const sockets = bridge.started();
  bridge.dropAll();
  await page.waitForTimeout(200);
  const offline = await move(key('Home'));
  for (const t0 = Date.now(); bridge.started() <= sockets; await page.waitForTimeout(25)) {
    if (Date.now() - t0 > 8_000) throw Error('f: the link never came back');
  }
  say([['before', offline.before - 0.4, offline.before - 0.1], ['after', offline.after + 0.1, offline.after + 0.3]], true);
  await expect('f', 'after alpha before omega');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'f');
  log('f ✓ moved while the link was down: placement exact once the words arrived');

  // ── g/h/i: move, speak, and stop at once — ■, Enter, ⌘/Ctrl+Enter — before
  // the new words arrive live: the complete-take final places them by their
  // stamps; nothing spoken is lost, and a send carries every word. ──
  for (const [label, act] of [
    ['g (■)', () => page.evaluate(() => document.querySelector('.memo-bar .memo-stop')?.click())],
    ['h (Enter)', () => page.keyboard.press('Enter')],
    ['i (Ctrl+Enter)', () => page.keyboard.press('Control+Enter')],
  ]) {
    await begin(label, 'alpha  omega', 6);
    await waitClock(0.8);
    say([['red', 0.1, 0.4]], true);
    await expect(label, 'alpha red omega');
    const mv = await move(key('Home'));
    bridge.finalText = () => 'Red. Blue.';
    bridge.finalWords = () => [['Red.', 0.1, 0.4], ['Blue.', mv.after + 0.05, mv.after + 0.3]];
    const lines = await page.evaluate(() => document.querySelectorAll('#transcript .line.s0').length);
    await act();
    await waitDictationOver(page, label);
    if (label.startsWith('i')) {
      await pollUntil(page, (n) => {
        const ls = document.querySelectorAll('#transcript .line.s0');
        const t = ls.length > n ? ls[ls.length - 1].textContent : '';
        return /Blue/.test(t) && /\bred\b/i.test(t) && /alpha/.test(t);
      }, lines, { timeout: 5_000, label: `${label}: the sent message must carry every word` });
    } else {
      await expect(label, 'Blue alpha red omega');
    }
    log(`${label} ✓ moved, spoke, stopped at once: the word that never arrived live is at the new caret`);
  }

  // ── j: ✕ — the words in flight go; settled ones stay at their carets ──
  await begin('j', 'alpha  omega', 6);
  await waitClock(0.8);
  say([['red', 0.1, 0.4]], true);
  const mj = await move(key('Home'));
  say([['blue', mj.after + 0.05, mj.after + 0.3]]);
  await expect('j', 'blue alpha red omega');
  await page.evaluate(() => document.querySelector('.memo-bar .memo-trash')?.click());
  await waitDictationOver(page, 'j');
  assert((await composerValue(page)).replace(/\s+/g, ' ').trim() === 'alpha red omega', `j: ✕ keeps the settled words, got "${await composerValue(page)}"`);
  log('j ✓ ✕ dropped only the phrase in flight');

  await resetServerSettings(page, { dictateRealtime: true });
}
