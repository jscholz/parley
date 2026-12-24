import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speechSummary, vocabularySummary } from './voiceSummary.ts';

test('vocabulary summary follows the chip count', () => {
  assert.deepEqual([0, 1, 40].map(vocabularySummary), ['None', '1 term', '40 terms']);
});

test('speech summary distinguishes unknown and unconfigured servers and prefers local when selected', () => {
  assert.equal(speechSummary('server', undefined), 'Server');
  assert.equal(speechSummary('server', null), 'Set up');
  assert.equal(speechSummary('server', 'Provider A'), 'Provider A');
  assert.equal(speechSummary('local', 'Provider A'), 'Local (browser)');
  assert.equal(speechSummary('local', null), 'Local (browser)');
});
