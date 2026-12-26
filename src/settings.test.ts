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

test('open-document prefix: the old defaults migrate to Cmd+Alt, a chosen prefix is kept', () => {
  assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: 'Cmd+1' }), { hotkeyDocTabs: 'Cmd+Alt+1' });
  assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: 'Cmd+4' }), { hotkeyDocTabs: 'Cmd+Alt+4' });
  assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: 'Meta+1' }), { hotkeyDocTabs: 'Cmd+Alt+1' });
  assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: 'Cmd+Shift+1' }), { hotkeyDocTabs: 'Cmd+Alt+1' });
  assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: 'shift+cmd+2' }), { hotkeyDocTabs: 'Cmd+Alt+2' });
  for (const kept of ['Cmd+Alt+1', 'Ctrl+1', 'Ctrl+Shift+1', 'Cmd+Ctrl+1', 'Alt+1', 'Cmd+Shift+Alt+1', '']) {
    assert.deepEqual(settings.migrateDocTabsPrefix({ hotkeyDocTabs: kept }), {}, kept);
  }
  assert.deepEqual(settings.migrateDocTabsPrefix({}), {});
});

test('an old-default open-document prefix is migrated on read and written back', async t => {
  const writes: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') writes.push([url.split('/').pop(), JSON.parse(String(init.body)).value]);
    return Response.json({ settings: url.endsWith('/prefs') ? { hotkeyDocTabs: 'Cmd+1' } : {} });
  });
  await settings.reload();
  assert.equal((settings.get() as any).hotkeyDocTabs, 'Cmd+Alt+1');
  assert.deepEqual(writes.filter((w) => (w as unknown[])[0] === 'hotkeyDocTabs'), [['hotkeyDocTabs', 'Cmd+Alt+1']]);
});

test('retired go-to-tab hotkeys: stored values are ignored', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    Response.json({ settings: url.endsWith('/prefs') ? { hotkeyToggleActivity: 'Cmd+Shift+E', hotkeyTogglePins: 'Cmd+Shift+P', hotkeyToggleArtifacts: 'Cmd+Shift+X' } : {} }));
  await settings.reload();
  const got = settings.get() as any;
  assert.equal(got.hotkeyToggleArtifacts, 'Cmd+Shift+X');
  assert.equal(got.hotkeyToggleActivity, undefined);
  assert.equal(got.hotkeyTogglePins, undefined);
});
