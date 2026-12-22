import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as settings from './settings.ts';

test('legacy call save keeps text and migrates on the next synced write', async t => {
  const writes: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') writes.push([url.split('/').pop(), JSON.parse(String(init.body)).value]);
    return Response.json({ settings: url.endsWith('/prefs') ? { liveCallSave: 'off' } : {} });
  });
  await settings.reload();
  assert.equal(settings.get().liveCallSave, 'text');
  assert.deepEqual(writes, []);
  settings.set('tts', false);
  assert.deepEqual(writes, [['liveCallSave', 'text'], ['tts', false]]);
  settings.set('liveCallSave', 'off');
  assert.deepEqual(writes.at(-1), ['liveCallSave', 'text']);
});
