/**
 * The server's built-in defaults (FRONTEND_SETTINGS) and the client's
 * (src/settings.ts DEFAULTS) are two tables that must agree: on a fresh
 * server the client adopts the SERVER's values, so a disagreement silently
 * changes what a new install does.
 *
 * Found on the first Parley box (2026-12-19): the server said tts=false and
 * realtime=false while the client table said true. A live call therefore
 * opened text-only and replies were never spoken, with nothing on screen to
 * say why.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FRONTEND_SETTINGS, coerceValue, readAllFrontend } from '../frontend-config.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../../../src/settings.ts'), 'utf8');

/** `  key: literal,` lines of the client's DEFAULTS object (top level only). */
function clientDefaults(): Record<string, unknown> {
  const start = source.indexOf('const DEFAULTS = {');
  assert.ok(start >= 0, 'src/settings.ts no longer has `const DEFAULTS = {`');
  const end = source.indexOf('\n};', start);
  const out: Record<string, unknown> = {};
  for (const line of source.slice(start, end).split('\n')) {
    const m = line.match(/^  ([A-Za-z0-9_]+):\s*(true|false|-?\d+(?:\.\d+)?|'[^']*'|"[^"]*"),\s*(?:\/\/.*)?$/);
    if (!m) continue;
    const raw = m[2];
    out[m[1]] = raw === 'true' ? true : raw === 'false' ? false
      : /^['"]/.test(raw) ? raw.slice(1, -1) : Number(raw);
  }
  return out;
}

test('server and client agree on the default of every shared setting', () => {
  const client = clientDefaults();
  const shared = Object.keys(FRONTEND_SETTINGS).filter((k) => k in client);
  assert.ok(shared.length >= 10, `only ${shared.length} shared keys parsed — the parser has drifted from settings.ts`);
  const differing = shared
    .filter((k) => (FRONTEND_SETTINGS as any)[k].default !== client[k])
    .map((k) => `${k}: server=${JSON.stringify((FRONTEND_SETTINGS as any)[k].default)} client=${JSON.stringify(client[k])}`);
  assert.deepEqual(differing, []);
});

test('a fresh server speaks replies and opens live calls', () => {
  assert.equal(FRONTEND_SETTINGS.tts.default, true);
  assert.equal(FRONTEND_SETTINGS.realtime.default, true);
  assert.equal(FRONTEND_SETTINGS.ttsEngine.default, 'server');
});

test('liveCallSave syncs in composer settings and defaults to text', () => {
  assert.equal(clientDefaults().liveCallSave, 'text');
  assert.equal(readAllFrontend({}).liveCallSave, 'text');
  assert.equal(FRONTEND_SETTINGS.liveCallSave.category, 'composer');
  for (const save of ['full', 'text', 'off']) assert.equal(coerceValue('liveCallSave', save), save);
  assert.throws(() => coerceValue('liveCallSave', 'audio'));
});

test('both synced call flags default off and explicit values override legacy config', () => {
  for (const key of ['callKeepAudio', 'callOffRecord'] as const) {
    assert.equal(clientDefaults()[key], false);
    assert.equal(FRONTEND_SETTINGS[key].category, 'composer');
    assert.equal(readAllFrontend({})[key], false);
  }
  const config = (composer: object) => readAllFrontend({ frontend: { composer } });
  assert.equal(config({ liveCallSave: 'full' }).callKeepAudio, true);
  assert.equal(config({ liveCallSave: 'off' }).callOffRecord, true);
  assert.equal(config({ liveCallSave: 'off', callOffRecord: false }).callOffRecord, false);
});

test('voice profile settings validate lists and text limits', () => {
  assert.deepEqual(readAllFrontend({}).agentAliases, []);
  assert.equal(readAllFrontend({}).agentAbout, '');
  assert.deepEqual(coerceValue('agentAliases', [' Al ']), ['Al']);
  for (const invalid of [null, 'Al', [1], [''], Array(9).fill('Al'), ['A'.repeat(65)]])
    assert.throws(() => coerceValue('agentAliases', invalid));
  assert.equal(coerceValue('agentAbout', 'a'.repeat(1000)), 'a'.repeat(1000));
  assert.throws(() => coerceValue('agentAbout', 'a'.repeat(1001)));
});

test('explicitly empty profile wins over deployment seed and speech mode is validated', () => {
  const cfg = { app: { agent_label: 'Atlas' } };
  assert.equal(readAllFrontend(cfg).agentName, (process.env.PARLEY_AGENT_LABEL || 'Atlas').trim().slice(0, 64));
  assert.equal(readAllFrontend({ ...cfg, frontend: { streaming: { agentName: '' } } }).agentName, '');
  assert.equal(coerceValue('agentName', ' Nova '), 'Nova');
  assert.throws(() => coerceValue('agentName', 'x'.repeat(65)));
  assert.equal(readAllFrontend({}).meetingAgentSpeak, 'addressed');
  assert.equal(coerceValue('meetingAgentSpeak', 'free'), 'free');
  assert.throws(() => coerceValue('meetingAgentSpeak', 'always'));
});
