// Strip-only TS.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { GROUP_DEFAULTS, groupExpanded, parseGroupState, setGroupExpanded } from './groupMemory.ts';

test('defaults: Open and Recently closed expanded, Recently Deleted collapsed', () => {
  assert.deepEqual({ ...GROUP_DEFAULTS }, { open: true, closed: true, deleted: false });
});

test('parseGroupState reads 1/0 and falls back otherwise', () => {
  assert.equal(parseGroupState('1', false), true);
  assert.equal(parseGroupState('0', true), false);
  assert.equal(parseGroupState(null, true), true);
  assert.equal(parseGroupState('yes', false), false);
});

test('no storage: defaults, and saving does not throw', () => {
  // node has no localStorage global here — the accessors must survive it.
  assert.equal(groupExpanded('open'), true);
  assert.equal(groupExpanded('deleted'), false);
  assert.doesNotThrow(() => setGroupExpanded('open', false));
});
