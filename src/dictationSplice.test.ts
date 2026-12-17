import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitDictation, pauseStop, pauseStopAt, replaceDictated, spliceDictation, spliceLive, startsSentence } from './dictationSplice.ts';

const at = (text: string, marker: string) => {
  const i = text.indexOf(marker);
  return { before: text.slice(0, i), after: text.slice(i + marker.length) };
};

test('his 2026-12-17 example: dictated mid-sentence, the words join the sentence', () => {
  const { before, after } = at('Can you add a section| about where we landed', '|');
  const insert = spliceDictation('At the bottom.', before, after);
  assert.equal(before + insert + after, 'Can you add a section at the bottom about where we landed');
});

test('at the start of a sentence the capital stays; before a new sentence the full stop stays', () => {
  const { before, after } = at('Done with that. | Next thing.', '|');
  assert.equal(fitDictation('Another point.', before, after), 'Another point.');
  assert.equal(before + spliceDictation('Another point.', before, after) + after, 'Done with that. Another point. Next thing.');
});

test('an empty composer or the end of the text keeps the formatting', () => {
  assert.equal(spliceDictation('Hello there.', '', ''), 'Hello there. ');
  assert.equal(spliceDictation('And more.', 'Some text.', ''), ' And more. ');
});

test('names keep their capital mid-sentence', () => {
  const vocab = new Set(['redacted', 'Raspberry Pi']);
  for (const [word, kept] of [['I think so.', 'I think so'], ['MRI results.', 'MRI results'], ['iPhone app.', 'iPhone app'],
    ['redacted said.', 'redacted said'], ['Raspberry Pi board.', 'Raspberry Pi board'], ['The plan.', 'the plan']] as const) {
    assert.equal(fitDictation(word, 'see ', ' more', vocab), kept);
  }
});

test('punctuation after the caret: no doubled marks, no space before it', () => {
  const { before, after } = at('We should add|, then ship', '|');
  assert.equal(before + spliceDictation('A test.', before, after) + after, 'We should add a test, then ship');
});

test('after a newline is a new line of thought', () => {
  assert.equal(startsSentence('List:\n'), true);
  assert.equal(startsSentence('so the'), false);
  assert.equal(startsSentence('He said "yes." '), true);
});

// ── Live dictation (2026-12-17) ──────────────────────────────────────────

test('live: his example — a final dictated mid-sentence joins the sentence', () => {
  const { before, after } = at('Can you add a section| about where we landed', '|');
  const s = spliceLive('At the bottom.', before, after);
  assert.equal(before + s.insert + after, 'Can you add a section at the bottom about where we landed');
  assert.equal(s.insert.slice(s.wordsStart, s.wordsEnd), 'at the bottom');
});

test('live: interims are fitted the same way (no capital, no stray full stop mid-sentence)', () => {
  const { before, after } = at('We should| tomorrow', '|');
  assert.equal(before + spliceLive('Ship it', before, after).insert + after, 'We should ship it tomorrow');
});

test('live: no trailing space at the end of the text (the phrase may still grow)', () => {
  assert.deepEqual(spliceLive('Hello there.', '', ''), { insert: 'Hello there.', wordsStart: 0, wordsEnd: 12 });
  assert.equal(spliceLive('And more.', 'Some text.', '').insert, ' And more.');
  assert.equal(spliceLive('and more', 'Some text. ', '').insert, 'and more');
});

test('live: before text with no space after the caret, one space keeps them apart', () => {
  const { before, after } = at('alpha|omega', '|');
  assert.equal(before + spliceLive('Beta.', before, after).insert + after, 'alpha beta omega');
});

test('pauseStop: a full stop after a word a sentence cannot end on is a pause', () => {
  assert.equal(pauseStop('I want to.', 'Go home.'), true);
  assert.equal(pauseStop('Send it to the.', 'Team.'), true);
  assert.equal(pauseStop('Call my.', 'Mother.'), true);
  assert.equal(pauseStop('I would.', 'Like that.'), true);
});

test('pauseStop: a continuation word opening the next phrase carries the sentence on', () => {
  for (const w of ['And', 'but', 'Or', 'so', 'Because', 'which', 'That', 'who', 'than']) {
    assert.equal(pauseStop('It works.', `${w} then some.`), true, w);
  }
});

test('pauseStop: a real sentence end stays; never ? ! … or ..', () => {
  assert.equal(pauseStop('It works.', 'Next we ship.'), false);
  assert.equal(pauseStop('Is it to?', 'And then.'), false);
  assert.equal(pauseStop('Go to!', 'And then.'), false);
  assert.equal(pauseStop('Wait for it…', 'And then.'), false);
  assert.equal(pauseStop('Wait to..', 'And then.'), false);
  assert.equal(pauseStop('', 'And then.'), false);
});

test('pauseStopAt: only directly after the previous dictated phrase', () => {
  const v = 'I want to. ';
  assert.equal(pauseStopAt(v, 10, 11, 'Go home.'), 9);          // after the space the utterance end wrote
  assert.equal(pauseStopAt(v, 10, 10, 'Go home.'), 9);
  assert.equal(pauseStopAt(v, null, 11, 'Go home.'), -1);       // the user typed since: never typed text
  assert.equal(pauseStopAt('I want to. x', 10, 12, 'Go.'), -1);  // something in between
  assert.equal(pauseStopAt(v, 10, 11, 'Go somewhere else.'), 9);
  assert.equal(pauseStopAt('It works. ', 9, 10, 'Next we ship.'), -1);
});

test('join + fit: the next phrase continues the sentence in lowercase', () => {
  let v = 'I want to.';
  const dot = pauseStopAt(v, v.length, v.length, 'Go home.');
  v = v.slice(0, dot) + v.slice(dot + 1);
  assert.equal(v + spliceLive('Go home.', v, '').insert, 'I want to go home.');
});

test('two-pass: the one-pass transcript replaces exactly the dictated span, fitted', () => {
  // Typed "Note: " then dictated two phrases live with a pause full stop.
  const value = 'Note: I want to. Go home now. Thanks';
  const start = 'Note: '.length, end = 'Note: I want to. Go home now.'.length;
  const r = replaceDictated(value, start, end, 'I want to go home now.')!;
  const out = value.slice(0, start) + r.insert + value.slice(end);
  assert.equal(out, 'Note: I want to go home now. Thanks');
  assert.equal(out.slice(0, r.wordsEnd), 'Note: I want to go home now.');
});

test('two-pass: mid-sentence the transcript is fitted like any dictation', () => {
  const value = 'Can you add a section at the. Bottom about where we landed';
  const start = 'Can you add a section'.length, end = 'Can you add a section at the. Bottom'.length;
  const r = replaceDictated(value, start, end, 'At the bottom.')!;
  assert.equal(value.slice(0, start) + r.insert + value.slice(end), 'Can you add a section at the bottom about where we landed');
});

test('two-pass: an empty transcript or an empty span leaves the live text', () => {
  assert.equal(replaceDictated('abc def', 4, 7, '   '), null);
  assert.equal(replaceDictated('abc def', 4, 4, 'x'), null);
  assert.equal(replaceDictated('abc', 1, 9, 'x'), null);
});
