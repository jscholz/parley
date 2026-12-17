import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitDictation, spliceDictation, startsSentence } from './dictationSplice.ts';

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
