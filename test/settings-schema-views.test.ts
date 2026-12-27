// The client's live view of the settings table (src/settings.ts) and the
// proxy's write path both follow src/settingsSchema.ts, and one wrong-typed
// row cannot corrupt the others on either side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { SETTINGS, keysWithScope, settingsDefaults } from '../src/settingsSchema.ts';

let puts: [string, unknown][] = [];
let serverPrefs: Record<string, unknown> = {};
let serverConfig: Record<string, unknown> = {};
(globalThis as any).fetch = (async (url: string, init?: { method?: string; body?: string }) => {
  if (init?.method === 'PUT') puts.push([decodeURIComponent(String(url).split('/').pop()), JSON.parse(String(init.body)).value]);
  const settings = String(url).endsWith('/prefs') ? serverPrefs : String(url).endsWith('/config') ? serverConfig : {};
  return { ok: true, status: 200, json: async () => ({ settings: structuredClone(settings) }) };
}) as unknown as typeof fetch;
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
const settings = await import('../src/settings.ts');
// After the import: set() of a voice-profile key announces it on window.
(globalThis as any).window = { addEventListener() {}, dispatchEvent() { return true; } };

test('a fresh client holds exactly the schema defaults', () => {
  assert.deepEqual({ ...settings.get() }, settingsDefaults());
});

test('set() routes each key by its declared scope', () => {
  for (const key of Object.keys(SETTINGS) as (keyof typeof SETTINGS)[]) {
    if (key === 'liveCallSave') continue;   // read-only legacy key: set() ignores it
    puts = []; store.clear();
    settings.set(key, SETTINGS[key].default);
    if (SETTINGS[key].scope === 'synced') {
      assert.deepEqual(puts, [[key, SETTINGS[key].default]], `${key} should sync`);
    } else {
      assert.deepEqual(puts, [], `${key} must stay on this device`);
      assert.ok(JSON.parse(store.get('parley.settings.v2') || '{}').hasOwnProperty(key), `${key} not saved locally`);
    }
  }
});

test('wrong-typed synced rows read as their defaults and leave every other key intact', async () => {
  const good = { voice: 'aura-2-luna-en', bargeIn: false, silenceSec: 12, agentAliases: ['Al'], ttsVoices: { openai: 'alloy' } };
  serverPrefs = { ...good, callOffRecord: 'true', theme: 42, commitDelaySec: 'soon', agentActivity: 'loud', hotkeyToggleMic: null, pinnedSessions: [] };
  serverConfig = { tts: 'yes', wakeLock: false };   // YAML seed: the bad value is skipped, the good one applied
  puts = [];
  await settings.reload();
  const got = settings.get() as any;
  for (const [k, v] of Object.entries(good)) assert.deepEqual(got[k], v, k);
  assert.equal(got.callOffRecord, false);
  assert.equal(got.theme, 'dark');
  assert.equal(got.commitDelaySec, 0);
  assert.equal(got.agentActivity, 'summary');
  assert.equal(got.hotkeyToggleMic, 'Cmd+Shift+D');
  assert.equal(got.pinnedSessions, '');
  assert.equal(got.wakeLock, false);
  assert.equal(got.tts, true);
  // A bad row is never written back, and the bad seed is never written.
  const written = puts.map(([k]) => k);
  for (const k of ['callOffRecord', 'theme', 'commitDelaySec', 'agentActivity', 'hotkeyToggleMic', 'pinnedSessions', 'tts']) {
    assert.ok(!written.includes(k), `${k} written back`);
  }
  assert.ok(written.includes('wakeLock'));
  // And the cache for the next boot holds the safe values.
  const cache = JSON.parse(store.get('parley.synced.cache.v1') || '{}');
  assert.equal(cache.callOffRecord, false);
  assert.equal(cache.theme, 'dark');
  assert.equal(cache.voice, 'aura-2-luna-en');
});

test('a corrupted cache or device snapshot reads as defaults, key by key', async () => {
  store.set('parley.synced.cache.v1', JSON.stringify({ theme: 'light', silenceSec: 'x' }));
  store.set('parley.settings.v2', JSON.stringify({ contentSize: 'big', panelMaxWidthPct: 70, listenSttEngine: 'server' }));
  serverPrefs = {}; serverConfig = {};
  globalThis.fetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as any;
  await settings.load();
  const got = settings.get() as any;
  assert.equal(got.theme, 'light');
  assert.equal(got.silenceSec, 30);
  assert.equal(got.contentSize, 15);
  assert.equal(got.panelMaxWidthPct, 70);
  assert.equal(got.listenSttEngine, 'local');   // the retired 'server' value still migrates
});

test('a bad YAML seed served by the real config snapshot is never written to the database', async () => {
  const { frontendConfigSnapshot } = await import('../proxy/parley/frontend-config.ts');
  globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'PUT') puts.push([decodeURIComponent(String(url).split('/').pop()), JSON.parse(String(init.body)).value]);
    const settings = String(url).endsWith('/prefs') ? {}
      : String(url).endsWith('/config') ? frontendConfigSnapshot({ frontend: { streaming: { tts: 'false' }, interaction: { wakeLock: false } } }) : {};
    return { ok: true, status: 200, json: async () => ({ settings }) };
  }) as any;
  puts = [];
  await settings.reload();
  const written = puts.map(([k]) => k);
  assert.ok(!written.includes('tts'), 'the default was persisted in place of the bad seed');
  assert.deepEqual(puts.find(([k]) => k === 'wakeLock'), ['wakeLock', false]);
});

test('each read fallback warns once per key per boot, naming the type, never the value', async () => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(' ')); };
  try {
    globalThis.fetch = (async (url: string) => ({ ok: true, status: 200,
      json: async () => ({ settings: String(url).endsWith('/prefs') ? { liveVoice: 'secret-yes', meetingAgentEcho: 'Neon' } : {} }) })) as any;
    await settings.reload();
    await settings.reload();
  } finally { console.warn = orig; }
  const mine = warned.filter((w) => w.includes('[settings]'));
  // (keys no earlier test in this boot has warned about)
  assert.equal(mine.filter((w) => w.includes('liveVoice')).length, 1, mine.join('\n'));
  assert.equal(mine.filter((w) => w.includes('meetingAgentEcho')).length, 1, mine.join('\n'));
  assert.ok(mine.some((w) => w.includes('liveVoice') && w.includes('string')));
  assert.ok(!mine.some((w) => w.includes('secret-yes') || w.includes('Neon')), 'a value leaked into the log');
});

test('proxy passes an inherited property name through as an unknown key', async () => {
  const r = await put('toString', { value: 'x' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.forwarded, [{ key: 'toString', value: 'x' }]);
});

// ── Proxy write path: PUT /api/parley/prefs/<key> ─────────────────────
const parley = await import('../proxy/parley/index.ts');
const delegate = await import('../proxy/parley/notifications/delegate.ts');

async function put(key: string, body: unknown) {
  const forwarded: unknown[] = [];
  parley.__setUpstreamForTest({
    extension: async (_m: string, _p: string, b: unknown) => { forwarded.push(b); return { status: 200, body: { ok: true } }; },
  } as any);
  const req = new PassThrough();
  req.end(JSON.stringify(body));
  let status = 0; let out = '';
  const res = { writeHead(s: number) { status = s; return res; }, end(b?: string) { out = b || ''; } };
  await delegate.delegateUserSettingSet(req as any, res as any, key);
  parley.__setUpstreamForTest(null);
  return { status, body: out ? JSON.parse(out) : null, forwarded };
}

test('proxy refuses a wrong-typed synced value and stores nothing', async () => {
  for (const [key, value] of [['callOffRecord', 'true'], ['silenceSec', 'abc'], ['theme', 'neon'], ['ttsVoices', 'alloy'], ['bargeVadThreshold', 2]] as const) {
    const r = await put(key, { value });
    assert.equal(r.status, 400, key);
    assert.equal(r.body.error, 'invalid_value', key);
    assert.deepEqual(r.forwarded, [], `${key} reached the store`);
  }
  const p = await put('agentAliases', { value: 'Al' });
  assert.deepEqual([p.status, p.body], [400, { error: 'invalid_profile' }]);
});

test('proxy stores valid values unchanged and passes keys outside the table through', async () => {
  const cases: [string, unknown][] = [['callOffRecord', true], ['ttsVoices', { openai: 'alloy' }], ['silenceSec', 12], ['hotkeyDocTabs', ''], ['pinnedSessions', '["a"]']];
  for (const [key, value] of cases) {
    const r = await put(key, { value });
    assert.equal(r.status, 200, key);
    assert.deepEqual(r.forwarded, [{ key, value }], key);
  }
  assert.deepEqual((await put('silenceSec', { value: '12' })).forwarded, [{ key: 'silenceSec', value: 12 }]);
  assert.deepEqual((await put('agentName', { value: ' Nova ' })).forwarded, [{ key: 'agentName', value: 'Nova' }]);
  const kt = await put('stt_keyterms', { value: ['x'], base_updated_at: 5 });
  assert.deepEqual(kt.forwarded, [{ key: 'stt_keyterms', value: ['x'], base_updated_at: 5 }]);
  assert.equal(keysWithScope('synced').includes('stt_keyterms' as any), false);
});
