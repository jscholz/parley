import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedRanges } from './dictationDiff.ts';

const words = (final: string, live: string) => changedRanges(live, final).map((r) => final.slice(r.start, r.end));

test('identical text has no changes', () => {
  assert.deepEqual(changedRanges('Hello there.', 'Hello there.'), []);
  assert.deepEqual(changedRanges('', ''), []);
});

test('a changed word is the only thing marked', () => {
  assert.deepEqual(words('we should ship the plan today', 'we should chip the plan today'), ['ship']);
});

test('a capital or full stop change marks that word/mark', () => {
  assert.deepEqual(words('Hello there.', 'hello there'), ['Hello', '.']);
  assert.deepEqual(words('hello, world', 'hello world'), [',']);
});

test('inserted words are marked, deleted ones leave nothing', () => {
  assert.deepEqual(words('send the quarterly report now', 'send the report now'), ['quarterly']);
  assert.deepEqual(changedRanges('send the quarterly report now', 'send the report now'), []);
});

test('adjacent changes merge across the space, unchanged words between do not', () => {
  assert.deepEqual(words('the quick brown fox', 'the slow red fox'), ['quick brown']);
  assert.deepEqual(words('alpha X gamma Y', 'alpha b gamma d'), ['X', 'Y']);
});

test('apostrophes and hyphens stay inside a word', () => {
  assert.deepEqual(words("it's a well-known fact", "its a well known fact"), ["it's", 'well-known']);
});

test('ranges index into the final text', () => {
  assert.deepEqual(changedRanges('a x c', 'a b c'), [{ start: 2, end: 3 }]);
});

test('a wholly different transcript is marked, without hanging on a long one', () => {
  const a = Array.from({ length: 900 }, (_, i) => `w${i}`).join(' ');
  const b = Array.from({ length: 900 }, (_, i) => `v${i}`).join(' ');
  const r = changedRanges(b, a);
  assert.equal(r.length, 1);
  assert.equal(r[0].start, 0);
});
