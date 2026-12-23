import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as settings from './settings.ts';

test('new preferences override the legacy value independently', () => {
  assert.deepEqual(settings.migrateCallPrefs({}), {});
  assert.deepEqual(settings.migrateCallPrefs({ liveCallSave: 'full', callKeepAudio: false }), { callOffRecord: false });
  assert.deepEqual(settings.migrateCallPrefs({ liveCallSave: 'off', callOffRecord: false }), { callKeepAudio: false });
  for (const value of ['off', 'full', 'text']) {
    assert.deepEqual(settings.migrateCallPrefs({ liveCallSave: value }), {
      callOffRecord: value === 'off', callKeepAudio: value === 'full',
    });
    assert.deepEqual(settings.migrateCallPrefs({ liveCallSave: value, callOffRecord: false, callKeepAudio: false }), {});
  }
});

test('legacy privacy migrates without rewriting the old key', async t => {
  const writes: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') writes.push([url.split('/').pop(), JSON.parse(String(init.body)).value]);
    return Response.json({ settings: url.endsWith('/prefs') ? { liveCallSave: 'off' } : {} });
  });
  await settings.reload();
  assert.equal(settings.get().callOffRecord, true);
  assert.deepEqual(writes, [['callOffRecord', true], ['callKeepAudio', false]]);
});
