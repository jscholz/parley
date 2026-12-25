/**
 * @fileoverview Live dictation with word times (2026-12-25): every word lands
 * where the caret was when it was SPOKEN. The provider here is a mock with a
 * take clock (`takeTime`) and transcripts carrying [word, start, end] on it —
 * the shape the local-first socket path delivers. Each case is one of the
 * owner's ways of working (talk while moving the caret, before the words have
 * appeared) or one of the review findings on the earlier attempt.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { STTProvider, TimedText, TimedWord, TranscriptEvent, Unsubscribe } from '../src/audio/shared/stt-provider.ts';

(globalThis as any).window = (globalThis as any).window || {};
(globalThis as any).location = (globalThis as any).location || { search: '' };
(globalThis as any).localStorage = (globalThis as any).localStorage || {
  getItem: () => null, setItem: () => {}, removeItem: () => {},
};
const docListeners: Record<string, Array<(ev: any) => void>> = {};
let activeElementRef: any = null;
(globalThis as any).document = (globalThis as any).document || {
  addEventListener: (type: string, fn: (ev: any) => void) => { (docListeners[type] ||= []).push(fn); },
  removeEventListener: () => {},
  get activeElement() { return activeElementRef; },
  documentElement: { classList: { contains: () => false } },
};
(globalThis as any).Event = (globalThis as any).Event || class { type: string; constructor(t: string) { this.type = t; } };

/** A textarea with the DOM's setRangeText 'preserve' semantics. The USER's
 *  actions fire their events (input, selectionchange) like a browser; the
 *  module's own setSelectionRange calls are counted. */
class FakeTextarea {
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  programmaticSelections = 0;
  private listeners: Record<string, Array<(ev: any) => void>> = {};
  addEventListener(type: string, fn: (ev: any) => void) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  setRangeText(text: string, start: number, end: number, _mode: string) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    const delta = text.length - (end - start);
    const newEnd = start + text.length;
    const s = this.selectionStart, e = this.selectionEnd;
    this.selectionStart = s > end ? s + delta : s > start ? start : s;
    this.selectionEnd = e > end ? e + delta : e > start ? newEnd : e;
  }
  setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b; this.programmaticSelections++; }
  dispatchEvent(ev: any) { for (const fn of this.listeners[ev.type] || []) fn(ev); }
  focus() { activeElementRef = this; }
  /** The user puts the caret (or a selection) somewhere. */
  click(start: number, end = start) {
    this.selectionStart = start;
    this.selectionEnd = end;
    for (const fn of docListeners.selectionchange || []) fn({});
  }
  /** The user types `text` at the caret. */
  type(text: string) {
    const at = this.selectionStart;
    this.value = this.value.slice(0, at) + text + this.value.slice(this.selectionEnd);
    this.selectionStart = this.selectionEnd = at + text.length;
    this.dispatchEvent({ type: 'input' });
    for (const fn of docListeners.selectionchange || []) fn({});
  }
  /** The user replaces [start, end) with `text` (an edit, caret after it). */
  edit(start: number, end: number, text: string) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
    this.dispatchEvent({ type: 'input' });
  }
}

const w = (text: string, start: number, end = start + 0.25): TimedWord => [text, start, end];

class TimedProvider implements STTProvider {
  private listener: ((ev: TranscriptEvent) => void) | null = null;
  clock = 0;
  finishReply: TimedText | string | null = null;
  async start() {}
  async stop() {}
  takeTime() { return this.clock; }
  onTranscript(cb: (ev: TranscriptEvent) => void): Unsubscribe {
    this.listener = cb;
    return () => { if (this.listener === cb) this.listener = null; };
  }
  async finish(_t: number) { return this.finishReply; }
  say(words: TimedWord[], final = false) {
    this.listener?.({ type: 'transcript', role: 'user', is_final: final, text: words.map((x) => x[0]).join(' '), words });
  }
  untimed(text: string, final = false) {
    this.listener?.({ type: 'transcript', role: 'user', is_final: final, text });
  }
  end() { this.listener?.({ type: 'transcript', role: 'user', is_final: true, text: '' }); }
}

import * as dictate from '../src/audio/realtime/dictate.ts';

describe('live dictation by word times — each word where the caret was when it was spoken', () => {
  let ta: FakeTextarea;
  let p: TimedProvider;
  const begin = async (value: string, caret = value.length) => {
    ta.value = value;
    ta.selectionStart = ta.selectionEnd = caret;
    await dictate.start({ initialCursor: caret, provider: p });
  };

  beforeEach(() => {
    ta = new FakeTextarea();
    activeElementRef = ta;
    dictate.init(ta as unknown as HTMLTextAreaElement);
    p = new TimedProvider();
  });
  afterEach(async () => {
    await dictate.stop();
    activeElementRef = null;
  });

  it('A spoken, caret moved BEFORE any text of A arrived, B spoken at once → A at the old place, B at the new', async () => {
    await begin('alpha  omega', 6);
    p.clock = 1.2;                 // he said "red fox" (0.1–0.9) and clicked
    ta.click(0);
    p.say([w('red', 0.1), w('fox', 0.5)]);
    p.say([w('red', 0.1), w('fox', 0.5), w('blue', 1.4)]);
    assert.equal(ta.value, 'blue alpha red fox omega');
    p.say([w('Red', 0.1), w('fox.', 0.5), w('Blue', 1.4), w('sky.', 1.7)], true);
    // (fitted: no closing full stop where the sentence carries on)
    assert.equal(ta.value, 'Blue sky alpha red fox omega');
    assert.deepEqual([ta.selectionStart, ta.selectionEnd], [9, 9], 'the caret follows the words at the new place');
  });

  it('a move mid-phrase: late words of the phrase still go to the old place, after its shown words', async () => {
    await begin('alpha  omega', 6);
    p.clock = 0.6;
    p.say([w('red', 0.1)]);
    assert.equal(ta.value, 'alpha red omega');
    p.clock = 1.0;
    ta.click(ta.value.length);       // to the end, while "fox" (0.6) is still on its way
    p.say([w('red', 0.1), w('fox', 0.6), w('jumps', 1.3)]);
    assert.equal(ta.value, 'alpha red fox omega jumps');
    p.say([w('red', 0.1), w('fox', 0.6), w('jumps', 1.3)], true);
    assert.equal(ta.value, 'alpha red fox omega jumps');
  });

  it('three segments; a revision changing the word count; a final with fewer words than its interim', async () => {
    await begin('A B C', 1);
    p.clock = 1.0; ta.click(3);       // after "B"
    p.clock = 2.0; ta.click(5);       // the end
    p.say([w('one', 0.2), w('two', 1.2), w('three', 2.2)]);
    assert.equal(ta.value, 'A one B two C three');
    p.say([w('one', 0.2), w('one-and-a-half', 0.6), w('two', 1.2), w('three', 2.2)]);
    assert.equal(ta.value, 'A one one-and-a-half B two C three');
    p.say([w('one', 0.2), w('three', 2.2)], true);
    assert.equal(ta.value, 'A one B C three');
  });

  it('a word spanning the move belongs where it began; a word starting at the move after it', async () => {
    await begin('X  Y', 2);
    p.clock = 1.0; ta.click(0);
    p.say([w('spanning', 0.8, 1.3), w('at', 1.0)], true);
    assert.equal(ta.value, 'at X spanning Y');
  });

  it('two quick moves (a held arrow key, < 0.3 s) are one move; a pause between makes two', async () => {
    await begin('abcdef', 6);
    p.clock = 1.0; ta.click(5);
    p.clock = 1.05; ta.click(4);
    p.clock = 1.1; ta.click(3);
    p.say([w('mid', 1.03)]);         // spoken during the glide: at its end
    assert.equal(ta.value, 'abc mid def');
    p.clock = 3.0; ta.click(0);
    p.clock = 4.0; ta.click(ta.value.length);   // zero words in [3, 4): an empty segment, harmless
    p.say([w('mid', 1.03), w('tail', 4.2)], true);
    assert.equal(ta.value, 'abc mid def tail');
  });

  it('move, type "x", keep talking: words before the typing go before it, words after go after', async () => {
    await begin('note: ', 6);
    p.clock = 2.0; ta.click(0);
    p.clock = 3.0; ta.type('x');
    p.say([w('early', 0.5), w('mid', 2.4), w('late', 3.4)], true);
    assert.equal(ta.value, 'mid x late note: early');
  });

  it('typing while talking interleaves in time order', async () => {
    await begin('', 0);
    p.say([w('Hello', 0.2)], true);
    p.clock = 1.0; ta.type(' (');
    p.clock = 1.1; ta.type('aside');
    p.clock = 1.2; ta.type(') ');
    p.say([w('world.', 1.5)], true);
    assert.equal(ta.value, 'Hello (aside) world.');
  });

  it('a move INTO the phrase in flight (the original regression): the new words go there, the phrase\'s late words after it', async () => {
    await begin('alpha  omega', 6);
    p.clock = 1.0;
    p.say([w('red', 0.1), w('fox', 0.5)]);
    assert.equal(ta.value, 'alpha red fox omega');
    p.clock = 1.4; ta.click(9);      // between "red" and " fox"
    p.say([w('red', 0.1), w('fox', 0.5), w('jumps', 1.1), w('blue', 1.6)]);
    assert.equal(ta.value, 'alpha red blue fox jumps omega');
    // A revision of the words it showed ("fox" → "box") no longer rewrites them.
    p.say([w('red', 0.1), w('box', 0.5), w('jumps', 1.1), w('blue', 1.6)], true);
    assert.equal(ta.value, 'alpha red blue fox jumps omega');
    assert.equal(ta.selectionStart, ta.selectionEnd, 'never a selection');
  });

  it('review 4: a write exactly at another segment\'s start moves it (committed text, no interim)', async () => {
    await begin('alpha  omega', 6);
    p.say([w('red', 0.1)], true);
    assert.equal(ta.value, 'alpha red omega');
    p.clock = 1.0; ta.click(6);       // just before "red"
    p.say([w('blue', 1.2)]);
    assert.equal(ta.value, 'alpha blue red omega');
    p.say([w('blue', 1.2)], true);
    p.say([w('fox', 0.6)], true);       // a late word of the first segment
    assert.equal(ta.value, 'alpha blue red fox omega');
    p.end();
    assert.equal(ta.value, 'alpha blue red fox omega');
  });

  it('review 4: a write exactly at another segment\'s end leaves it before (and the caret with the newer one)', async () => {
    await begin('', 0);
    p.say([w('one', 0.1)], true);
    p.clock = 1.0; ta.click(3);       // its end, where the caret already was
    assert.equal(ta.selectionStart, 3);
    p.clock = 2.0; ta.click(0);
    p.clock = 3.0; ta.click(3);       // back to the end: a segment after "one"
    p.say([w('three', 3.2)], true);
    p.say([w('two', 0.6)], true);       // late word of the first segment
    assert.equal(ta.value, 'one two three');
    assert.equal(ta.selectionStart, ta.value.length, 'the caret stays after the newest words');
  });

  it('review 5: collapsing a selection to its start is a move — no unselected text is deleted', async () => {
    await begin('alpha  omega', 6);
    p.say([w('red', 0.1)]);
    p.clock = 1.0; ta.click(1, 4);    // selects "lph"
    p.clock = 1.1; ta.click(1);       // changes his mind
    p.say([w('red', 0.1), w('blue', 1.5)], true);
    assert.equal(ta.value, 'a blue lpha red omega');
  });

  it('a selection is replaced by the words spoken after it, and only those', async () => {
    await begin('keep this and that', 18);
    p.clock = 1.0; ta.click(10, 18);  // "and that"
    p.say([w('or', 1.2), w('so', 1.5)], true);
    assert.equal(ta.value, 'keep this or so');
  });

  it('review 6: a tap on the composer at the caret takes it — no programmatic selection while words stream', async () => {
    await begin('hello', 5);
    p.say([w('world', 0.2)], true);
    assert.equal(ta.value, 'hello world');
    assert.ok(ta.programmaticSelections > 0, 'the caret followed the words until the tap');
    const before = ta.programmaticSelections;
    ta.dispatchEvent({ type: 'focus' });   // a tap; the caret does not move
    p.say([w('again', 0.6)]);
    p.say([w('again', 0.6), w('now', 1.0)], true);
    assert.equal(ta.value, 'hello world again now');
    assert.equal(ta.programmaticSelections, before, 'no setSelectionRange after the tap');
    assert.deepEqual([ta.selectionStart, ta.selectionEnd], [11, 11], 'the caret stays where he tapped');
  });

  it('review 7a: a segment losing its in-flight words keeps the full stop before them', async () => {
    await begin('', 0);
    p.say([w('I', 0), w('want', 0.1), w('to.', 0.2)], true);
    p.say([w('go', 0.3)]);
    assert.equal(ta.value, 'I want to. go');
    p.clock = 0.35; ta.click(0);
    p.say([w('go', 0.4)], true);        // "go" now starts after the move
    assert.equal(ta.value, 'go I want to.');
  });

  it('review 7b: the join rule still finds its full stop after another segment\'s words shifted it', async () => {
    await begin('Alpha: ', 7);
    p.say([w('I', 0), w('want', 0.1), w('to.', 0.2)], true);
    assert.equal(ta.value, 'Alpha: I want to.');
    p.clock = 1.0; ta.click(0);
    p.say([w('Hey', 1.2)]);               // shifts the first segment by 4
    p.say([w('go', 0.5), w('Hey', 1.2)], true);
    assert.equal(ta.value, 'Hey Alpha: I want to go');
  });

  it('review 8: two-pass replaces each segment\'s words in place, even when the move came after its last live words', async () => {
    await begin('Start. End.', 6);
    p.say([w('One.', 0.2)], true);
    assert.equal(ta.value, 'Start. One. End.');
    p.clock = 1.0; ta.click(ta.value.length);
    // "Two." was spoken (1.2) but ■ came before it arrived live.
    p.finishReply = { text: 'One. Two.', words: [w('One.', 0.2), w('Two.', 1.2)] };
    // It still lands at the moved caret.
    p.say([w('Two.', 1.2)], true);
    p.finishReply = { text: 'Won. Too.', words: [w('Won.', 0.2), w('Too.', 1.2)] };
    assert.equal(await dictate.finish(), 'replaced');
    assert.equal(ta.value, 'Start. Won. End. Too.');
    // Several carets: the untimed batch route would not swap them (the live
    // words stay; uncovered audio lands after the newest).
    assert.equal(dictate.passageRange(), null);
    assert.equal(dictate.tailPosition(), 'Start. Won. End. Too.'.length);
  });

  it('one untouched passage (no later move, nothing typed) is what an untimed batch transcript may replace', async () => {
    await begin('Note: ', 6);
    p.say([w('One', 0.1), w('two.', 0.4)], true);
    assert.deepEqual(dictate.passageRange(), { start: 6, end: 14 });
    p.clock = 1.0; ta.type('!');
    assert.equal(dictate.passageRange(), null, 'typed during the take');
  });

  it('two-pass leaves a segment the user edited, and replaces the others', async () => {
    await begin('Z', 0);
    p.say([w('Alpha', 0.1), w('beta.', 0.4)], true);
    p.clock = 1.0; ta.click(ta.value.length);
    p.say([w('Gamma.', 1.2)], true);
    assert.equal(ta.value, 'Alpha beta. Z gamma.');
    p.clock = 2.0;
    ta.edit(0, 5, 'ALPHA');               // he fixed the first phrase
    p.finishReply = { text: 'Alfa beta. Gamma!', words: [w('Alfa', 0.1), w('beta.', 0.4), w('Gamma!', 1.2)] };
    assert.equal(await dictate.finish(), 'replaced');
    assert.equal(ta.value, 'ALPHA beta. Z gamma!');
  });

  it('user edits inside one segment drop only that segment\'s pending revisions', async () => {
    await begin('Z', 0);
    p.say([w('one', 0.1), w('two', 0.4)]);
    p.clock = 1.0; ta.click(ta.value.length);
    p.say([w('one', 0.1), w('two', 0.4), w('three', 1.2)]);
    assert.equal(ta.value, 'one two Z three');
    p.clock = 2.0;
    ta.edit(0, 3, 'ONE');                  // inside the first segment's words in flight
    p.say([w('won', 0.1), w('too', 0.4), w('tree', 1.2)]);
    assert.equal(ta.value, 'ONE two Z tree', 'the first segment is his; the second is still revised');
  });

  it('a click where the caret already is (it followed the words) is not a move', async () => {
    await begin('', 0);
    p.say([w('one', 0.1)]);
    p.clock = 1.0; ta.click(ta.value.length);
    p.say([w('one', 0.1), w('two', 1.2)], true);
    assert.equal(ta.value, 'one two');
  });

  it('a restart (fresh bridge) clears the live words; the replay rebuilds them at their carets', async () => {
    await begin('X  Y', 2);
    p.say([w('a', 0.2)], true);
    p.clock = 1.0; ta.click(ta.value.length);
    p.say([w('b', 1.2)], true);
    assert.equal(ta.value, 'X a Y b');
    assert.equal(dictate.clearPassage(), 2);
    assert.equal(ta.value, 'X  Y');
    p.say([w('a', 0.2), w('b', 1.2)], true);    // the replay, same take clock
    assert.equal(ta.value, 'X a Y b');
  });

  it('without word times (a provider that has none) a phrase stays where its first text appeared', async () => {
    await begin('alpha  omega', 6);
    p.untimed('red');
    p.clock = 1.0; ta.click(0);
    p.untimed('red fox');                  // a revision: same place
    assert.equal(ta.value, 'alpha red fox omega');
    p.untimed('red fox', true);
    p.untimed('blue');                     // a new phrase after the move: at the caret
    p.untimed('Blue.', true);
    assert.equal(ta.value, 'Blue alpha red fox omega');
  });

  it('cancel drops the words in flight in every segment and keeps the settled ones', async () => {
    await begin('', 0);
    p.say([w('kept.', 0.1)], true);
    p.say([w('dropped', 0.5)]);
    p.clock = 1.0; ta.click(0);
    p.say([w('dropped', 0.5), w('too', 1.2)]);
    assert.equal(ta.value, 'too kept. dropped');
    await dictate.cancel();
    assert.equal(ta.value.trim(), 'kept.');
  });
});
