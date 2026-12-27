/**
 * Guard for the one settings table (src/settingsSchema.ts).
 *
 * The trap it closes: a synced setting used to be declared in two tables
 * (the client's DEFAULTS and the proxy's FRONTEND_SETTINGS); forgetting one
 * made the key device-local or broke the YAML backfill, and nothing typed
 * the values, so one wrong-typed row reached whatever read it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SETTINGS, OTHER_PREFS_ROWS, RETIRED_SETTINGS, keysWithScope, settingsDefaults,
  frontendSettingsTable, validateSetting, readSetting, isValidStored,
  type SyncedSettingKey,
} from './settingsSchema.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const KINDS = ['boolean', 'number', 'enum', 'string', 'hotkey', 'jsonText', 'stringList', 'stringMap'];

function walk(dir: string, ext: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel, ext, out);
    else if (e.name.endsWith(ext) && !e.name.includes('.test.') && !/Tests?\//.test(rel)) out.push(rel);
  }
  return out;
}
const matches = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);

test('every entry declares scope, type and a default its own type accepts', () => {
  for (const [key, spec] of Object.entries(SETTINGS) as [string, any][]) {
    assert.ok(spec.scope === 'synced' || spec.scope === 'device', `${key}: scope`);
    assert.ok(spec.type && KINDS.includes(spec.type.kind), `${key}: type`);
    assert.ok('default' in spec && spec.default !== undefined && spec.default !== null, `${key}: default`);
    if (spec.scope === 'synced') assert.ok(typeof spec.category === 'string' && spec.category, `${key}: synced needs a yaml category`);
    else assert.equal(spec.category, undefined, `${key}: a device key has no yaml category`);
    if (spec.type.kind === 'enum') assert.ok(spec.type.values.includes(spec.default), `${key}: default outside its enum`);
    const w = validateSetting(key, spec.default);
    assert.ok(w.ok, `${key}: default refused on write`);
    assert.deepEqual((w as any).value, spec.default, `${key}: write changes the default`);
    assert.ok(isValidStored(key, spec.default), `${key}: default refused on read`);
  }
});

test('client and proxy views are the same rows', () => {
  const synced = keysWithScope('synced');
  const device = keysWithScope('device');
  assert.deepEqual([...synced, ...device].sort(), Object.keys(SETTINGS).sort());
  const table = frontendSettingsTable();
  assert.deepEqual(Object.keys(table), synced);
  const defaults = settingsDefaults();
  for (const k of synced) assert.deepEqual(table[k].default, defaults[k], k);
  // Neither side may grow its own table again.
  const client = read('src/settings.ts');
  assert.match(client, /const DEFAULTS = settingsDefaults\(\);/);
  assert.match(client, /const PER_DEVICE_KEYS = new Set<string>\(keysWithScope\('device'\)\);/);
  assert.doesNotMatch(client, /const DEFAULTS = \{/);
  const proxy = read('proxy/parley/frontend-config.ts');
  assert.match(proxy, /export const FRONTEND_SETTINGS = frontendSettingsTable\(\)/);
});

test('every key a client reads or writes through the settings store has a schema entry', () => {
  const known = new Set([...Object.keys(SETTINGS), ...Object.keys(OTHER_PREFS_ROWS)]);
  const used = new Map<string, string>();
  const note = (keys: string[], where: string) => { for (const k of keys) if (!used.has(k)) used.set(k, where); };
  for (const f of walk('src', '.ts')) {
    const text = read(f);
    note(matches(text, /settings\.set\(\s*'([A-Za-z_]+)'/g), f);
    note(matches(text, /settings\.get\(\)(?: as any\))?\.([A-Za-z_]+)/g), f);
    note(matches(text, /\/api\/parley\/prefs\/([A-Za-z_]+)/g), f);
    if (f === path.join('src', 'settings.ts') || f.startsWith(path.join('src', 'settings') + path.sep)) {
      note(matches(text, /[^.\w]set\(\s*'([A-Za-z_]+)'/g), f);
    }
  }
  note(matches(read('src/keyterms.ts'), /PREFS_KEY = '([A-Za-z_]+)'/g), 'src/keyterms.ts');
  // The iPhone app reads and writes the same rows over the proxy.
  for (const f of walk('mobile/ios/ParleyNative', '.swift')) {
    const text = read(f);
    note(matches(text, /setPref\("([A-Za-z_]+)"/g), f);
    note(matches(text, /"prefs\/([A-Za-z_]+)"/g), f);
    note(matches(text, /prefs\["([A-Za-z_]+)"\]/g), f);
    note(matches(text, /model\.(?:string|number)\("([A-Za-z_]+)"/g), f);
    if (/Core\/(ParleyAPI|CallLogic)\.swift$/.test(f)) note(matches(text, /settings\["([A-Za-z_]+)"\]/g), f);
  }
  assert.ok(used.size >= 30, `only ${used.size} keys found — a scanner pattern has drifted`);
  const missing = [...used].filter(([k]) => !known.has(k)).map(([k, f]) => `${k} (${f})`);
  assert.deepEqual(missing, [], 'add these to src/settingsSchema.ts (or OTHER_PREFS_ROWS)');
});

test('retired keys stay retired', () => {
  for (const k of RETIRED_SETTINGS) assert.ok(!(k in SETTINGS), k);
});

test('a wrong-typed value is refused on write and reads as the default', () => {
  const wrong: Record<string, unknown[]> = {
    boolean: ['true', 1, null, {}],
    number: ['', 'abc', true, null, NaN, Infinity, [], -1],
    enum: ['nope', 1, null],
    string: [1, null, ['x'], {}],
    hotkey: [1, null, true],
    jsonText: [[], {}, null, 5],
    stringList: ['Al', [1], null, {}],
    stringMap: ['x', [], null, { a: 1 }],
  };
  for (const [key, spec] of Object.entries(SETTINGS) as [string, any][]) {
    for (const bad of wrong[spec.type.kind]) {
      if (spec.type.kind === 'number' && bad === -1 && spec.type.min == null) continue;
      assert.equal(validateSetting(key, bad).ok, false, `${key} accepted ${JSON.stringify(bad)}`);
      assert.deepEqual(readSetting(key, bad), spec.default, `${key} read ${JSON.stringify(bad)}`);
    }
  }
  assert.equal(validateSetting('bargeVadThreshold', 1.5).ok, false);
  assert.equal(validateSetting('audioFeedbackVolume', -0.1).ok, false);
});

test('valid values pass unchanged; write trims profile text, numeric text becomes its number', () => {
  assert.deepEqual(validateSetting('ttsVoices', { openai: 'alloy' }), { ok: true, value: { openai: 'alloy' } });
  assert.deepEqual(validateSetting('agentAliases', [' Al ']), { ok: true, value: ['Al'] });
  assert.equal(validateSetting('agentAliases', Array(9).fill('Al')).ok, false);
  assert.equal(validateSetting('agentAliases', ['']).ok, false);
  assert.deepEqual(validateSetting('agentName', ' Nova '), { ok: true, value: 'Nova' });
  assert.equal(validateSetting('agentName', 'x'.repeat(65)).ok, false);
  assert.deepEqual(validateSetting('agentAbout', ' a '), { ok: true, value: ' a ' });
  assert.deepEqual(validateSetting('silenceSec', '12'), { ok: true, value: 12 });
  assert.equal(readSetting('silenceSec', '12'), 12);
  assert.equal(readSetting('agentName', ' padded '), ' padded ');   // read never rewrites a valid value
  assert.equal(readSetting('hotkeyToggleCall', ''), '');             // '' = disabled
  assert.equal(readSetting('theme', 'auto'), 'auto');
  assert.equal(validateSetting('notASetting', 1).ok, false);
});

// ── Review round (54bff6c2) ───────────────────────────────────────────

test('inherited property names are unknown keys, not a TypeError', () => {
  for (const key of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assert.equal(validateSetting(key, 'x').ok, false, key);
    assert.equal(readSetting(key, 'x'), undefined, key);
    assert.equal(isValidStored(key, 'x'), false, key);
  }
});

test('defaults are handed out as fresh copies', () => {
  const a = settingsDefaults();
  (a.agentAliases as string[]).push('Leak');
  (a.ttsVoices as Record<string, string>).leak = 'x';
  const b = settingsDefaults();
  assert.deepEqual(b.agentAliases, []);
  assert.deepEqual(b.ttsVoices, {});
  assert.notEqual(frontendSettingsTable().agentAliases.default, frontendSettingsTable().agentAliases.default);
  assert.notEqual(readSetting('ttsVoices', 5), readSetting('ttsVoices', 5));
  assert.deepEqual(SETTINGS.agentAliases.default, []);
});

test('a read fallback reports the key and the type found, never the value', () => {
  const seen: [string, string][] = [];
  const on = (key: string, found: string) => { seen.push([key, found]); };
  assert.equal(readSetting('callOffRecord', 'secret-true', on), false);
  assert.equal(readSetting('bargeVadThreshold', 50, on), 0.5);
  assert.equal(readSetting('theme', 'Dark', on), 'dark');
  assert.equal(readSetting('voice', 'aura-2-luna-en', on), 'aura-2-luna-en');
  assert.deepEqual(seen, [['callOffRecord', 'string'], ['bargeVadThreshold', 'number out of range'], ['theme', 'string not allowed']]);
});

// Typecheck-time guard: only synced keys are YAML/FRONTEND_SETTINGS keys.
const syncedOk: SyncedSettingKey = 'tts';
// @ts-expect-error a device key is not a synced key
const deviceNotSynced: SyncedSettingKey = 'micDevice';
void syncedOk; void deviceNotSynced;
