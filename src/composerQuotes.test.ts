import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { hasQuoteLine, mutedSegments, splitQuoteLine } from './composerQuotes.ts';

test('a line starting with > (after optional indent) is a quote line', () => {
  assert.equal(hasQuoteLine('plain text'), false);
  assert.equal(hasQuoteLine('a > b'), false, 'a > mid-line is not a quote');
  assert.equal(hasQuoteLine('intro\n> quoted'), true, 'any line, not only the first');
  assert.equal(hasQuoteLine('  >indented, no space'), true);
  assert.equal(hasQuoteLine(''), false);
});

test('the marker is split off so it can keep its width undrawn', () => {
  assert.deepEqual(splitQuoteLine('> hello'), { marker: '> ', text: 'hello' });
  assert.deepEqual(splitQuoteLine('>tight'), { marker: '>', text: 'tight' });
  assert.deepEqual(splitQuoteLine('> > nested'), { marker: '> > ', text: 'nested' });
  assert.deepEqual(splitQuoteLine('  >  two spaces'), { marker: '  > ', text: ' two spaces' }, 'only one space belongs to the marker');
  assert.deepEqual(splitQuoteLine('>'), { marker: '>', text: '' });
  assert.equal(splitQuoteLine('not > a quote'), null);
  // marker + text is always the line, so the view draws every character.
  for (const l of ['> a', '>>b', ' > > c  ', '>\t\ttab']) {
    const q = splitQuoteLine(l)!;
    assert.equal(q.marker + q.text, l);
  }
});

test('muted segments: live dictation’s phrase in progress, split per line', () => {
  const lines = ['Hello there', 'and more words', 'end'];
  // "there" (6..11) and "and more" on the next line (12..20)
  assert.deepEqual(mutedSegments(lines, [6, 20]), [[6, 11], [0, 8], null]);
  assert.deepEqual(mutedSegments(lines, null), [null, null, null]);
  assert.deepEqual(mutedSegments(lines, [27, 30]), [null, null, [0, 3]]);
});
