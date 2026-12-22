/**
 * @fileoverview Live dictation (dictate.ts) since 2026-12-17: every interim
 * and final is fitted to where it lands, the join rule drops a pause's full
 * stop between two dictated phrases, ✕ drops the phrase in progress, and
 * two-pass finish() swaps the words this dictation wrote for the one-pass
 * transcript — only while they are one untouched passage.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { STTProvider, TranscriptEvent, Unsubscribe } from '../src/audio/shared/stt-provider.ts';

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

/** A textarea with the DOM's setRangeText 'preserve' caret semantics. */
class FakeTextarea {
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  private listeners: Record<string, Array<(ev: any) => void>> = {};
  addEventListener(type: string, fn: (ev: any) => void) { (this.listeners[type] ||= []).push(fn); }
  removeEventListener() {}
  setRangeText(text: string, start: number, end: number, _mode: string) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    const delta = text.length - (end - start);
    // HTML spec, 'preserve': a point inside (start, end] goes to `start` when
    // it is the selection's start and to the NEW end when it is its end — so a
    // caret at the end of the replaced range becomes a selection of the text.
    const newEnd = start + text.length;
    const s = this.selectionStart, e = this.selectionEnd;
    this.selectionStart = s > end ? s + delta : s > start ? start : s;
    this.selectionEnd = e > end ? e + delta : e > start ? newEnd : e;
  }
  setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b; }
  dispatchEvent(ev: any) { for (const fn of this.listeners[ev.type] || []) fn(ev); }
  focus() { activeElementRef = this; }
  /** The user types `text` at `at` (fires 'input' like the browser). */
  type(text: string, at = this.value.length) {
    this.value = this.value.slice(0, at) + text + this.value.slice(at);
    this.selectionStart = this.selectionEnd = at + text.length;
    this.dispatchEvent({ type: 'input' });
  }
}

class MockProvider implements STTProvider {
  private listener: ((ev: TranscriptEvent) => void) | null = null;
  finishReply: string | null | (() => Promise<string | null>) = null;
  finishCalls = 0;
  async start() {}
  async stop() {}
  onTranscript(cb: (ev: TranscriptEvent) => void): Unsubscribe {
    this.listener = cb;
    return () => { if (this.listener === cb) this.listener = null; };
  }
  async finish(_timeoutMs: number) {
    this.finishCalls++;
    return typeof this.finishReply === 'function' ? this.finishReply() : this.finishReply;
  }
  interim(text: string) { this.listener?.({ type: 'transcript', role: 'user', is_final: false, text }); }
  final(text: string) { this.listener?.({ type: 'transcript', role: 'user', is_final: true, text }); }
  /** Deepgram's UtteranceEnd: an empty final. */
  end() { this.final(''); }
}

import * as dictate from '../src/audio/realtime/dictate.ts';

describe('live dictation — fitting, join rule, cancel, two-pass', () => {
  let ta: FakeTextarea;
  let p: MockProvider;
  const begin = async (value: string, caret = value.length) => {
    ta.value = value;
    ta.selectionStart = ta.selectionEnd = caret;
    await dictate.start({ initialCursor: caret, provider: p });
  };

  beforeEach(() => {
    ta = new FakeTextarea();
    activeElementRef = ta;
    dictate.init(ta as unknown as HTMLTextAreaElement);
    p = new MockProvider();
  });
  afterEach(async () => {
    await dictate.stop();
    activeElementRef = null;
  });

  it('his example: a final dictated mid-sentence is fitted (interim and final)', async () => {
    await begin('Can you add a section about where we landed', 'Can you add a section'.length);
    p.interim('At the');
    assert.equal(ta.value, 'Can you add a section at the about where we landed');
    p.final('At the bottom.');
    assert.equal(ta.value, 'Can you add a section at the bottom about where we landed');
    assert.equal(ta.selectionStart, 'Can you add a section at the bottom'.length);
  });

  it('back from another window mid-phrase: the unfinished words are never left selected', async () => {
    await begin('Note: ');
    p.interim('call the');
    assert.equal(ta.selectionStart, ta.selectionEnd);
    // A tap on the composer mid-phrase detaches the caret.
    ta.dispatchEvent({ type: 'focus' });
    p.interim('call the plumber');
    assert.equal(ta.value, 'Note: call the plumber');
    assert.equal(ta.selectionStart, ta.selectionEnd, 'no selection over the interim');
    assert.equal(ta.selectionEnd, ta.value.length, 'caret follows the end of the phrase');
    p.final('Call the plumber tomorrow.');
    assert.equal(ta.selectionStart, ta.selectionEnd);
    assert.equal(ta.value.slice(0, ta.selectionEnd).trimEnd(), 'Note: call the plumber tomorrow.');
  });

  it('switching windows and back never moves the caret: the next phrase continues at the end', async () => {
    await begin('Note: ');
    p.interim('call the');
    // Window loses focus: the composer blurs but stays the active element. Then it returns.
    ta.dispatchEvent({ type: 'blur' });
    ta.dispatchEvent({ type: 'focus' });
    p.final('Call the plumber.');
    p.interim('And');                       // same utterance keeps going after a committed chunk
    p.final('And the electrician.');
    p.end();
    assert.equal(ta.selectionStart, ta.selectionEnd);
    assert.equal(ta.selectionEnd, ta.value.length, 'caret is at the end of everything dictated');
    p.interim('Then');
    p.final('Then pay them.');
    assert.match(ta.value, /electrician\W+then pay them\.\s*$/i, 'the next phrase lands after, not earlier in the sentence');
  });

  it('a caret the user parked before the phrase stays put while it streams', async () => {
    await begin('Note: ');
    p.interim('call the');
    ta.dispatchEvent({ type: 'focus' });
    ta.selectionStart = ta.selectionEnd = 2;
    p.interim('call the plumber');
    assert.deepEqual([ta.selectionStart, ta.selectionEnd], [2, 2]);
  });

  it('join rule across a pause: "to." + "Go home." → "to go home."', async () => {
    await begin('');
    p.final('I want to.');
    p.end();
    assert.equal(ta.value, 'I want to. ');
    p.interim('Go');
    p.final('Go home.');
    assert.equal(ta.value, 'I want to go home.');
  });

  it('join rule inside one utterance, and before a continuation word', async () => {
    await begin('');
    p.final('It works.');
    p.final('Which is nice.');
    assert.equal(ta.value, 'It works which is nice.');
  });

  it('a real sentence end stays; "?" is never joined', async () => {
    await begin('');
    p.final('It works.');
    p.end();
    p.final('Next we ship.');
    assert.equal(ta.value, 'It works. Next we ship.');
    p.end();
    p.final('Is it to?');
    p.end();
    p.final('And then.');
    assert.equal(ta.value, 'It works. Next we ship. Is it to? And then.');
  });

  it('never a typed full stop: after the user types, no join', async () => {
    await begin('');
    p.final('I want to.');
    p.end();
    ta.type('');            // any edit counts (an input event)
    ta.type('x', 0);
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    p.final('Go home.');
    assert.equal(ta.value, 'xI want to. Go home.');
  });

  it('✕ (cancel) drops the phrase in progress and keeps the finished ones', async () => {
    await begin('');
    p.final('Keep this.');
    p.interim('drop this part');
    assert.equal(ta.value, 'Keep this. drop this part');
    await dictate.cancel();
    assert.equal(ta.value, 'Keep this.');
    assert.equal(dictate.isActive(), false);
  });

  it('two-pass replaces exactly the dictated span when untouched', async () => {
    await begin('Note:  Thanks', 'Note: '.length);
    p.final('I want to.');
    p.end();
    p.final('Ship it Friday.');
    assert.equal(ta.value, 'Note: I want to ship it Friday. Thanks');
    p.interim('And tell');              // a phrase still in progress is part of it
    p.finishReply = 'I want to ship it Friday, and tell Sam.';
    const outcome = await dictate.finish();
    assert.equal(outcome, 'replaced');
    assert.equal(ta.value, 'Note: I want to ship it Friday, and tell Sam. Thanks');
    assert.equal(ta.selectionStart, 'Note: I want to ship it Friday, and tell Sam.'.length);
    assert.equal(dictate.isActive(), false);
  });

  it('two-pass keeps the live text when the user typed during the dictation', async () => {
    await begin('');
    p.final('Hello there.');
    p.end();
    ta.type('!', ta.value.length);
    p.finishReply = 'Hello there, friend.';
    assert.equal(await dictate.finish(), 'kept');
    assert.equal(ta.value, 'Hello there. !');
  });

  it('two-pass keeps the live text when an utterance began elsewhere (caret moved)', async () => {
    await begin('Start. End.', 'Start.'.length);
    p.final('One.');
    p.end();
    // The user clicks to the end; the next utterance anchors there.
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    p.final('Two.');
    p.finishReply = 'One two.';
    assert.equal(await dictate.finish(), 'kept');
    assert.ok(ta.value.includes('One.') && ta.value.includes('Two.'), ta.value);
  });

  it('two-pass: no transcript (null / error / timeout) or an empty one keeps the live text', async () => {
    await begin('');
    p.final('Live words.');
    p.finishReply = null;
    assert.equal(await dictate.finish(), 'kept');
    assert.equal(ta.value, 'Live words.');
    await begin('');
    p.final('Live words.');
    p.finishReply = '  ';
    assert.equal(await dictate.finish(), 'kept');
    assert.equal(ta.value, 'Live words.');
  });

  it('two-pass: a stop() while waiting (chat switch) abandons the swap', async () => {
    await begin('');
    p.final('Live words.');
    let release: (v: string) => void = () => {};
    p.finishReply = () => new Promise<string>((r) => { release = r; });
    const pending = dictate.finish();
    assert.equal(dictate.isFinishing(), true);
    await dictate.stop();
    release('Other words.');
    assert.equal(await pending, 'kept');
    assert.equal(ta.value, 'Live words.');
  });
});
