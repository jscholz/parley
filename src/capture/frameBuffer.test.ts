import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { frameBuffer } from './frameBuffer.ts';

test('frame retry preserves capture times and caps the local backlog', async () => {
  const seen: number[] = [];
  let offline = true;
  const upload = frameBuffer(async (_, t) => {
    if (offline) throw new Error('offline');
    seen.push(t);
  }, 3);
  const frame = new Blob(['x']);
  for (let n = 0; n < 4; n++) await assert.rejects(upload(frame, n), /offline/);
  offline = false;
  await upload(frame, 4);
  await upload(frame, 5);
  assert.deepEqual(seen, [0, 1, 2, 5]);
});
