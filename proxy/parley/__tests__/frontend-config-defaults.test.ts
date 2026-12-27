/**
 * The server's built-in defaults (FRONTEND_SETTINGS) and the client's
 * (src/settings.ts DEFAULTS) must agree: on a fresh server the client adopts
 * the SERVER's values, so a disagreement silently changes what a new install
 * does. Both are now derived from src/settingsSchema.ts.
 *
 * Found on the first Parley box (2026-12-19): the server said tts=false and
 * realtime=false while the client table said true. A live call therefore
 * opened text-only and replies were never spoken, with nothing on screen to
 * say why.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRONTEND_SETTINGS, coerceValue, readAllFrontend } from '../frontend-config.ts';
import { settingsDefaults, keysWithScope } from '../../../src/settingsSchema.ts';

/** The client's DEFAULTS (src/settings.ts derives them from the same table). */
const clientDefaults = (): Record<string, unknown> => settingsDefaults();

test('server and client agree on the default of every shared setting', () => {
  // Both tables are derived from src/settingsSchema.ts; this pins that the
  // derivation stays lossless (every synced key, maps and lists included).
  const client = clientDefaults();
  assert.deepEqual(Object.keys(FRONTEND_SETTINGS).sort(), [...keysWithScope('synced')].sort());
  const differing = Object.keys(FRONTEND_SETTINGS)
    .filter((k) => JSON.stringify((FRONTEND_SETTINGS as any)[k].default) !== JSON.stringify(client[k]))
    .map((k) => `${k}: server=${JSON.stringify((FRONTEND_SETTINGS as any)[k].default)} client=${JSON.stringify(client[k])}`);
  assert.deepEqual(differing, []);
});

test('yaml values of the wrong type serve the default; the map-typed ttsVoices is writable', () => {
  const snap = readAllFrontend({ frontend: { streaming: { tts: 'yes', silenceSec: '12', voice: 'aura-2-luna-en' }, interaction: { bargeVadThreshold: 7 } } });
  assert.equal(snap.tts, true);
  assert.equal(snap.silenceSec, 12);
  assert.equal(snap.voice, 'aura-2-luna-en');
  assert.equal(snap.bargeVadThreshold, 0.5);
  assert.deepEqual(coerceValue('ttsVoices', { openai: 'alloy' }), { openai: 'alloy' });
  assert.throws(() => coerceValue('ttsVoices', 'alloy'));
  assert.throws(() => coerceValue('silenceSec', ''));
  assert.throws(() => coerceValue('tts', 'true'));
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

test('a bad yaml seed is left out of the config response, never served as the default', async () => {
  const { frontendConfigSnapshot } = await import('../frontend-config.ts');
  const cfg = { frontend: { streaming: { tts: 'false', voice: 'aura-2-luna-en' }, interaction: { audioFeedbackVolume: 85 } } };
  const wire = frontendConfigSnapshot(cfg);
  assert.equal('tts' in wire, false);
  assert.equal('audioFeedbackVolume' in wire, false);
  assert.equal(wire.voice, 'aura-2-luna-en');
  assert.equal(wire.silenceSec, 30);                 // absent yaml key: the built-in default, as before
  assert.equal(readAllFrontend(cfg).tts, true);       // server-internal readers still get a usable value
});

test('an invalid yaml call flag does not hide the legacy liveCallSave value', () => {
  const snap = readAllFrontend({ frontend: { composer: { liveCallSave: 'off', callOffRecord: 'true', callKeepAudio: 3 } } });
  assert.equal(snap.callOffRecord, true);
  assert.equal(snap.callKeepAudio, false);
  const full = readAllFrontend({ frontend: { composer: { liveCallSave: 'full', callKeepAudio: 'yes' } } });
  assert.equal(full.callKeepAudio, true);
});
