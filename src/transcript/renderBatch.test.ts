import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchLiveRender, isBatchingLiveRender, registerRenderFlusher, flushPendingRender } from './renderBatch.ts';

test('batchLiveRender: batching is on only inside the call, nests, and survives a throw', () => {
  assert.equal(isBatchingLiveRender(), false);
  const seen: boolean[] = [];
  batchLiveRender(() => { seen.push(isBatchingLiveRender()); batchLiveRender(() => seen.push(isBatchingLiveRender())); seen.push(isBatchingLiveRender()); });
  assert.deepEqual(seen, [true, true, true]);
  assert.equal(isBatchingLiveRender(), false);
  assert.throws(() => batchLiveRender(() => { throw new Error('handler blew up'); }));
  assert.equal(isBatchingLiveRender(), false, 'a throwing handler must not leave batching stuck on');
  assert.equal(batchLiveRender(() => 42), 42);
});

test('flushPendingRender: calls the registered flusher, and is a no-op without one', () => {
  registerRenderFlusher(null);
  flushPendingRender();
  let n = 0;
  registerRenderFlusher(() => { n++; });
  flushPendingRender(); flushPendingRender();
  assert.equal(n, 2);
  registerRenderFlusher(null);
});
