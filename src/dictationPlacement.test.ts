import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phrase, placeWords, usableWords } from './dictationPlacement.ts';
import type { TimedWord } from './audio/shared/stt-provider.ts';

const w = (text: string, start: number, end = start + 0.2): TimedWord => [text, start, end];
const texts = (parts: TimedWord[][]) => parts.map(phrase);

test('one segment takes every word', () => {
  assert.deepEqual(texts(placeWords([w('a', 0), w('b', 1)], [0])), ['a b']);
});

test('a word goes by its START: before the mark → before, a word spanning the mark → where it began', () => {
  const words = [w('alpha', 0.1, 0.5), w('spans', 0.9, 1.4), w('after', 1.2)];
  assert.deepEqual(texts(placeWords(words, [0, 1.0])), ['alpha spans', 'after']);
  // A word starting exactly at the mark is after it.
  assert.deepEqual(texts(placeWords([w('at', 1.0)], [0, 1.0])), ['', 'at']);
});

test('a mark before any word has arrived: the words split when they come', () => {
  assert.deepEqual(texts(placeWords([], [0, 0.4])), ['', '']);
  assert.deepEqual(texts(placeWords([w('A', 0.1), w('B', 0.6)], [0, 0.4])), ['A', 'B']);
});

test('late words of the earlier segment arriving after later-segment words', () => {
  const marks = [0, 1.0];
  assert.deepEqual(texts(placeWords([w('red', 0.2), w('blue', 1.3)], marks)), ['red', 'blue']);
  // The revision adds a word spoken before the mark: it joins the first segment.
  assert.deepEqual(texts(placeWords([w('red', 0.2), w('fox', 0.7), w('blue', 1.3)], marks)), ['red fox', 'blue']);
});

test('two and three marks; zero-length segments stay empty', () => {
  const words = [w('one', 0.1), w('two', 1.1), w('three', 2.1), w('four', 3.1)];
  assert.deepEqual(texts(placeWords(words, [0, 1, 2, 3])), ['one', 'two', 'three', 'four']);
  assert.deepEqual(texts(placeWords(words, [0, 1, 1.05, 2])), ['one', '', 'two', 'three four']);
});

test('a revision changing the word count within a segment, and a final with fewer words than the interim', () => {
  const marks = [0, 1.0];
  assert.deepEqual(texts(placeWords([w('ice', 0.1), w('cream', 0.4), w('now', 1.2)], marks)), ['ice cream', 'now']);
  assert.deepEqual(texts(placeWords([w('ice-cream', 0.1), w('now', 1.2)], marks)), ['ice-cream', 'now']);
  assert.deepEqual(texts(placeWords([w('now', 1.2)], marks)), ['', 'now']);
});

test('clock offsets: words on the take clock after a reconnect or a replay place by the same stamps', () => {
  // The bridge puts a resumed stream's words on the take's clock; a replay
  // restarts the words at take time 0 — the same times as the first time.
  const marks = [0, 14.0];
  const first = placeWords([w('before', 13.5), w('after', 14.4)], marks);
  const replay = placeWords([w('before', 13.5), w('after', 14.4)], marks);
  assert.deepEqual(texts(first), ['before', 'after']);
  assert.deepEqual(texts(replay), texts(first));
});

test('no word times: usableWords says so; one bad word takes the previous end', () => {
  assert.equal(usableWords(undefined), null);
  assert.equal(usableWords([]), null);
  assert.deepEqual(usableWords([w('a', 0.1, 0.3), ['b', NaN, 1] as unknown as TimedWord, w('c', 0.5, 0.6)]),
    [['a', 0.1, 0.3], ['b', 0.3, 0.3], ['c', 0.5, 0.6]]);
  assert.deepEqual(usableWords([['', 0, 1] as TimedWord]), null);
});
