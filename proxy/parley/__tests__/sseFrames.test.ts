import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sseFrames } from '../sseFrames.ts';

test('frames join data with newlines, including empty fields, and reset at blank lines', async () => {
  const body = new Response(
    'event: update\nid: key\ndata: first\r\n: ping\ndata:\ndata:  last \n\n' +
    'data: next\n\ndata: unfinished',
  ).body!;
  const frames = [];
  for await (const frame of sseFrames(body, value => value)) frames.push(frame);
  assert.deepEqual(frames, [
    { event: 'update', id: 'key', data: 'first\n\n last ' },
    { event: '', id: null, data: 'next' },
  ]);
});
