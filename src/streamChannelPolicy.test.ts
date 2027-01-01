import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { REOPEN_LADDER_MS, onBootId, reopenDelayMs } from './streamChannelPolicy.ts';

test('reopen ladder climbs then holds at the cap forever (never gives up)', () => {
  assert.equal(reopenDelayMs(1), 1_000);
  assert.equal(reopenDelayMs(2), 2_000);
  assert.equal(reopenDelayMs(5), 15_000);
  assert.equal(reopenDelayMs(6), 30_000);
  assert.equal(reopenDelayMs(500), 30_000, 'a server down for hours is still retried');
  assert.equal(reopenDelayMs(0), 1_000, 'defensive: attempt < 1 behaves as the first');
  for (let i = 1; i < REOPEN_LADDER_MS.length; i++) assert.ok(REOPEN_LADDER_MS[i] >= REOPEN_LADDER_MS[i - 1]);
});

test('first hello only records the boot id', () => {
  assert.deepEqual(onBootId(null, 'a'), { bootId: 'a', dropCursor: false, reconcile: false });
});

test('same boot id keeps the cursor', () => {
  assert.deepEqual(onBootId('a', 'a'), { bootId: 'a', dropCursor: false, reconcile: false });
});

test('a different boot id (server restarted) drops the cursor and owes a reconcile', () => {
  assert.deepEqual(onBootId('a', 'b'), { bootId: 'b', dropCursor: true, reconcile: true });
});

test('a server that sends no boot id (older proxy) changes nothing', () => {
  assert.deepEqual(onBootId('a', null), { bootId: 'a', dropCursor: false, reconcile: false });
  assert.deepEqual(onBootId(null, null), { bootId: null, dropCursor: false, reconcile: false });
});
