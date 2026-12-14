import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { wrapSelection, continueList, linkFromPaste } from './composerFormat.ts';

function apply(value: string, r: { from: number; to: number; text: string }) { return value.slice(0, r.from) + r.text + value.slice(r.to); }

test('wrap: bold, italic, code around a selection, and back', () => {
  const v = 'make this bold now';
  const r = wrapSelection(v, 5, 9, '**');
  assert.equal(apply(v, r), 'make **this** bold now');
  assert.equal(r.from + r.selStart, 7, 'the word stays selected');
  const again = apply(v, r);
  const u = wrapSelection(again, 7, 11, '**');
  assert.equal(apply(again, u), v, 'wrapping again unwraps');
  assert.equal(apply('x `y` z', wrapSelection('x `y` z', 2, 5, '`')), 'x y z', 'selection including the markers unwraps');
  const empty = wrapSelection('ab', 1, 1, '_');
  assert.equal(apply('ab', empty), 'a__b');
  assert.equal(empty.from + empty.selStart, 2, 'caret between the pair');
});

test('lists continue, numbered lists count, quotes continue, an empty item ends the list', () => {
  const bullet = 'intro\n- first';
  assert.deepEqual(continueList(bullet, bullet.length), { from: bullet.length, text: '\n- ' });
  const num = '  9. ninth';
  assert.deepEqual(continueList(num, num.length), { from: num.length, text: '\n  10. ' });
  const q = '> quoted line';
  assert.deepEqual(continueList(q, q.length), { from: q.length, text: '\n> ' });
  const ended = 'a\n- one\n- ';
  assert.deepEqual(continueList(ended, ended.length), { from: 8, text: '' }, 'empty item: marker removed');
  assert.equal(continueList('plain text', 10), null);
  assert.equal(continueList('- item here', 3), null, 'only at the end of the line');
  assert.equal(continueList('-notalist', 9), null);
});

test('a lone URL pasted over text makes a link; anything else pastes normally', () => {
  assert.equal(linkFromPaste('the docs', 'https://example.com/a?b=1'), '[the docs](https://example.com/a?b=1)');
  assert.equal(linkFromPaste('', 'https://example.com'), null);
  assert.equal(linkFromPaste('words', 'not a url'), null);
  assert.equal(linkFromPaste('two\nlines', 'https://x.y'), null);
  assert.equal(linkFromPaste('https://a.b', 'https://c.d'), null, 'replacing a URL with a URL is a normal paste');
});
