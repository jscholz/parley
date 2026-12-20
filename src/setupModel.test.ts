import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { aboutDuration, collectValues, countdown, flowSettled, groupOptions, isIos, memoryGroups, memoryJobActive, memoryJobFraction, memoryJobLine, memorySpecLine, memorySummary, notificationState, requiredFields, slotSummary, speechConnected, speechGroups, speechSummary, statusNeedsSetup, backupScheduleText } from './setupModel.ts';
import type { MemoryJob, MemoryStatus, NotificationEnv, SetupOption, SpeechStatus } from './setupModel.ts';

const opt = (id: string, group: string, extra: Partial<SetupOption> = {}): SetupOption =>
  ({ id, group, label: id, kind: 'api-key', fields: [], ...extra });

test('needs setup only on an explicit true (either spelling); anything else never gates', () => {
  assert.equal(statusNeedsSetup({ needs_setup: true }), true);
  assert.equal(statusNeedsSetup({ needsSetup: true }), true);
  assert.equal(statusNeedsSetup({ needs_setup: false, needsSetup: true }), false, 'the contract field wins over the legacy one');
  assert.equal(statusNeedsSetup({}), false);
  assert.equal(statusNeedsSetup(null), false);
  assert.equal(statusNeedsSetup({ needs_setup: 'yes' as any }), false);
});

test('options group in a fixed order; an unknown group still renders; malformed entries are dropped', () => {
  const groups = groupOptions([
    opt('endpoint', 'self-hosted'), opt('openrouter', 'key'), opt('chatgpt', 'subscription'), opt('openai', 'key'),
    opt('corp', 'company-sso'), { id: 'broken' } as any, null as any,
  ]);
  assert.deepEqual(groups.map((g) => [g.id, g.title, g.options.map((o) => o.id)]), [
    ['key', 'Pay as you go key', ['openrouter', 'openai']],
    ['subscription', 'Sign in with a subscription', ['chatgpt']],
    ['self-hosted', 'Self-hosted', ['endpoint']],
    ['company-sso', 'Company sso', ['corp']],
  ]);
  assert.deepEqual(groupOptions(undefined), []);
});

test('slot summary', () => {
  assert.equal(slotSummary({ status: 'ready', provider: 'openai-codex', provider_label: 'ChatGPT', model: 'gpt-6-astra' }), 'ChatGPT · gpt-6-astra');
  assert.equal(slotSummary({ status: 'error', provider: 'openrouter' }), 'openrouter');
  assert.equal(slotSummary({ status: 'missing', provider: 'openai-api', model: 'x' }), '');
  assert.equal(slotSummary(null), '');
});

test('countdown', () => {
  assert.equal(countdown(1000 + 872, 1000_000), '14:32');
  assert.equal(countdown(1000 + 5, 1000_000), '0:05');
  assert.equal(countdown(1000, 1000_000), '');
  assert.equal(countdown(undefined, 0), '');
});

test('flow settled', () => {
  assert.equal(flowSettled({ flow_id: 'a', status: 'waiting' }), false);
  assert.equal(flowSettled({ flow_id: 'a', status: 'verifying' }), false);
  for (const s of ['done', 'error', 'cancelled'] as const) assert.equal(flowSettled({ flow_id: 'a', status: s }), true);
});

test('notifications: an iPhone browser tab gets the Home Screen explanation, never a button', () => {
  const base: NotificationEnv = { nativePush: false, ios: false, standalone: false, supported: true, permission: 'default', subscribed: false };
  assert.equal(notificationState(base), 'ask');
  assert.equal(notificationState({ ...base, ios: true, supported: false, permission: 'unavailable' }), 'ios-install');
  assert.equal(notificationState({ ...base, ios: true, supported: true }), 'ios-install', 'even if the tab exposes the API');
  assert.equal(notificationState({ ...base, ios: true, standalone: true }), 'ask');
  assert.equal(notificationState({ ...base, supported: false, permission: 'unavailable' }), 'unsupported');
  assert.equal(notificationState({ ...base, permission: 'denied' }), 'blocked');
  assert.equal(notificationState({ ...base, permission: 'granted', subscribed: true }), 'on');
  assert.equal(notificationState({ ...base, permission: 'granted', subscribed: false }), 'ask');
  assert.equal(notificationState({ ...base, nativePush: true, ios: true }), 'ask');
  assert.equal(notificationState({ ...base, nativePush: true, subscribed: true }), 'on');
});

test('isIos covers iPadOS reporting as a Mac', () => {
  assert.equal(isIos('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)', 'iPhone', 5), true);
  assert.equal(isIos('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5), true);
  assert.equal(isIos('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 0), false);
  assert.equal(isIos('Mozilla/5.0 (Linux; Android 16)', 'Linux armv8l', 5), false);
});

test('collectValues trims, drops empties and names the first missing required field', () => {
  const o = opt('endpoint', 'self-hosted', { kind: 'endpoint', fields: [
    { name: 'base_url', label: 'Server address', type: 'url', required: true },
    { name: 'api_key', label: 'API key', type: 'secret', required: false },
    { name: 'model', label: 'Model', type: 'text', required: false },
  ] });
  assert.deepEqual(collectValues(o, { base_url: ' http://x/v1 ', api_key: '', model: ' m ' }), { values: { base_url: 'http://x/v1', model: 'm' }, missing: null });
  assert.equal(collectValues(o, { base_url: '  ' }).missing?.name, 'base_url');
});

const dgKey = { name: 'api_key', label: 'Deepgram API key', type: 'secret' as const, required: true };
const speech = (stt: 'ready' | 'pending' | 'missing', tts: 'ready' | 'missing' = 'missing', live: 'ready' | 'missing' = 'missing'): SpeechStatus => ({
  source: 'bridge', restart_required: stt === 'pending', slots: [
    { id: 'stt', label: 'Speech to text', status: stt, ...(stt === 'ready' ? { provider: 'deepgram', provider_label: 'Deepgram' } : {}),
      ...(stt === 'pending' ? { pending: { provider: 'deepgram', provider_label: 'Deepgram' } } : {}),
      options: [opt('deepgram', '', { state: stt === 'ready' ? 'current' : stt === 'pending' ? 'pending' : null, fields: [dgKey] }), opt('openai', '', { caveats: ['No speaker labels in meeting transcripts.'] })] },
    { id: 'tts', label: 'Text to speech', status: tts, ...(tts === 'ready' ? { provider: 'elevenlabs', provider_label: 'ElevenLabs' } : {}),
      options: [opt('elevenlabs', '', { state: tts === 'ready' ? 'current' : null, key_saved: false })] },
    { id: 'live', label: 'Live voice', status: live, usage: 'To use it, pick Duplex in the call button’s options (the arrow beside it).',
      ...(live === 'ready' ? { provider: 'realtime', provider_label: 'Realtime-compatible server' } : {}),
      options: [opt('realtime', '', { kind: 'endpoint' }), opt('gemini-live', '', { available: false, note: 'via a Realtime-compatible gateway' })] },
  ],
});

test('speech slots become picker groups in the server order; usage shows once the slot is on', () => {
  assert.deepEqual(speechGroups(speech('missing')).map((g) => [g.id, g.title, g.options.map((o) => o.id), g.usage]), [
    ['stt', 'Speech to text', ['deepgram', 'openai'], undefined],
    ['tts', 'Text to speech', ['elevenlabs'], undefined],
    ['live', 'Live voice', ['realtime', 'gemini-live'], undefined],
  ]);
  assert.equal(speechGroups(speech('ready', 'ready', 'ready'))[2].usage, 'To use it, pick Duplex in the call button’s options (the arrow beside it).');
  assert.deepEqual(speechGroups(null), []);
  assert.deepEqual(speechGroups({ slots: 'nope' } as any), []);
});

test('speech summary is truthful per slot: its own provider, saved-not-running, or off', () => {
  assert.equal(speechSummary(speech('ready', 'ready', 'ready')), 'Speech to text: Deepgram · Text to speech: ElevenLabs · Live voice: Realtime-compatible server');
  assert.equal(speechSummary(speech('ready')), 'Speech to text: Deepgram · Text to speech: off · Live voice: off');
  assert.equal(speechSummary(speech('pending', 'ready')), 'Speech to text: Deepgram (after restart) · Text to speech: ElevenLabs · Live voice: off');
  assert.equal(speechSummary(speech('missing')), '');
  assert.equal(speechConnected(speech('pending')), true);
  assert.equal(speechConnected(speech('missing', 'missing', 'ready')), true);
  assert.equal(speechConnected(speech('missing')), false);
  assert.equal(speechConnected(undefined), false);
});

test('a preset can make an optional field required', () => {
  const o = opt('realtime', '', { kind: 'endpoint', fields: [
    { name: 'url', label: 'Server URL', type: 'url', required: true },
    { name: 'api_key', label: 'API key', type: 'secret', required: false },
    { name: 'model', label: 'Model', type: 'text', required: false },
  ] });
  assert.deepEqual([...requiredFields(o, null)], ['url']);
  const preset = { id: 'openai', label: 'OpenAI', values: { url: 'wss://api.openai.com/v1/realtime' }, requires: ['api_key', 'not-a-field'] };
  assert.deepEqual([...requiredFields(o, preset)], ['url', 'api_key']);
  assert.equal(collectValues(o, { url: 'wss://x/y' }, requiredFields(o, preset)).missing?.name, 'api_key');
  assert.equal(collectValues(o, { url: 'wss://x/y' }, requiredFields(o, null)).missing, null);
});

// ── memory (the Parley box) ──────────────────────────────────────────

const memOpt = (id: string, group: string): SetupOption => ({ id, group, label: id, kind: 'endpoint', fields: [] });
const MEM: MemoryStatus = {
  available: true, enabled: true,
  active: { option: 'cpu', label: 'On this computer (CPU)', model: 'BAAI/bge-small-en-v1.5', dims: 384 },
  bank: { memories: 1234, dims: 384, mismatch: false },
  options: [memOpt('openai', 'cloud'), memOpt('cpu', 'this-computer'), memOpt('server', 'elsewhere'), memOpt('gpu', 'this-computer'), memOpt('x', 'future')],
};

test('memoryGroups: this computer, your server, a cloud key — then anything new', () => {
  const g = memoryGroups(MEM);
  assert.deepEqual(g.map((x) => x.id), ['this-computer', 'elsewhere', 'cloud', 'other']);
  assert.deepEqual(g[0].options.map((o) => o.id), ['cpu', 'gpu']);
  assert.equal(g[1].title, 'Your own server');
  assert.deepEqual(memoryGroups(null), []);
  assert.deepEqual(memoryGroups({ options: [] }), []);
});

test('memorySpecLine / memorySummary: model, size, bank', () => {
  assert.equal(memorySpecLine(MEM.active), 'On this computer (CPU) · BAAI/bge-small-en-v1.5 · 384 dims');
  assert.equal(memorySummary(MEM, 0), 'On this computer (CPU) · BAAI/bge-small-en-v1.5 · 384 dims · 1,234 memories');
  assert.equal(memorySummary({ ...MEM, bank: { memories: 1 } }, 0).endsWith('· 1 memory'), true);
  assert.equal(memorySummary(null, 0), '');
});

test('memoryJobLine: each phase says what is happening, with progress and time left', () => {
  const target = { option: 'gpu', label: 'On this computer (GPU)' };
  const j = (over: Partial<MemoryJob>): MemoryJob => ({ phase: 'queued', target, previous: MEM.active, ...over });
  assert.equal(memoryJobLine(j({ phase: 'download', progress: { bytes: 1.2e9, bytes_total: 3.3e9 }, eta_s: 240 }), 0),
    'Downloading the model for On this computer (GPU): 1.2 GB of 3.3 GB (36%), about 4 minutes left');
  assert.equal(memoryJobLine(j({ phase: 'staging', progress: { done: 500, total: 2000 }, eta_s: 30 }), 0),
    'Re-indexing with On this computer (GPU): 500 of 2,000 memories (25%), under a minute left. Memory keeps working meanwhile.');
  assert.match(memoryJobLine(j({ phase: 'failed', error: 'checksum', finished_at: 100 }), 200), /failed: checksum\. Memory still uses On this computer \(CPU\)/);
  assert.equal(memoryJobLine(j({ phase: 'failed', error: 'x', finished_at: 100 }), 100 + 86_401), '', 'an old failure is no longer news');
  assert.equal(memoryJobLine(j({ phase: 'done', message: 'Memory now uses X.', finished_at: 100 }), 200), 'Memory now uses X.');
  assert.equal(memoryJobLine(j({ phase: 'done', finished_at: 100 }), 100 + 601), '');
  assert.equal(memoryJobLine(null, 0), '');
  assert.equal(memoryJobActive(j({ phase: 'swapping' })), true);
  assert.equal(memoryJobActive(j({ phase: 'done' })), false);
  assert.equal(memoryJobFraction(j({ phase: 'staging', progress: { done: 1, total: 4 } })), 0.25);
  assert.equal(memoryJobFraction(j({ phase: 'swapping' })), null);
  assert.match(memorySummary({ ...MEM, job: j({ phase: 'staging', progress: { done: 1, total: 2 } }) }, 0), /1,234 memories\. Re-indexing with/);
});

test('aboutDuration is coarse', () => {
  assert.equal(aboutDuration(10), 'under a minute');
  assert.equal(aboutDuration(70), 'about a minute');
  assert.equal(aboutDuration(1200), 'about 20 minutes');
  assert.equal(aboutDuration(5 * 3600), 'about 5.0 hours');
  assert.equal(aboutDuration(undefined), '');
});

import { liveTestView } from './setupModel.ts';

test('live voice Test connection: one word for where things stand, a line per check', () => {
  const ok = liveTestView({ state: 'reachable', checks: { reachable: true, session: true, audio: { ok: true, ms: 1412, event: 'x' } },
    health: { ready: true, busy: false, conversations: 1, max_conversations: 2 } });
  assert.equal(ok.tone, 'ok');
  assert.equal(ok.headline, 'Reachable');
  assert.deepEqual(ok.lines.map((l) => l.text), ['Reachable from the audio service', 'Session started', 'Audio round trip 1.4 s', '1 of 2 calls in use']);
  const quiet = liveTestView({ state: 'reachable', checks: { reachable: true, session: true, audio: { ok: false, ms: null, event: null } }, health: null });
  assert.equal(quiet.tone, 'ok');
  assert.match(quiet.lines[2].text, /No reaction to the test sound/);
  assert.equal(quiet.lines.length, 3, 'no capacity line without /api/health');
  const busy = liveTestView({ state: 'busy', detail: 'busy with other calls', health: { ready: true, busy: true, conversations: 2, max_conversations: 2 } });
  assert.deepEqual([busy.tone, busy.headline], ['warn', 'Busy']);
  assert.ok(busy.lines.some((l) => l.text === '2 of 2 calls in use' && l.ok === false));
  const one = liveTestView({ state: 'busy', health: { ready: true, busy: true, conversations: 1, max_conversations: 1 } });
  assert.ok(one.lines.some((l) => l.text === '1 of 1 call in use'));
  const down = liveTestView({ state: 'unreachable', detail: 'Could not connect (ConnectionRefusedError).', checks: { reachable: false, session: null, audio: null } });
  assert.deepEqual([down.tone, down.headline, down.lines.at(-1)!.text], ['error', 'Unreachable', 'Could not connect (ConnectionRefusedError).']);
  const key = liveTestView({ state: 'refused', detail: 'The server refused the key (HTTP 401).' });
  assert.deepEqual([key.tone, key.headline], ['error', 'Key refused']);
  assert.equal(liveTestView({ state: 'not_configured' }).headline, 'Nothing to test yet');
});

test('backups: the schedule line says OFF when the box has backups turned off (review finding 15)', () => {
  assert.equal(backupScheduleText(true, '03:30'), 'Every night at 03:30');
  assert.equal(backupScheduleText(true, null), 'Every night');
  const off = backupScheduleText(false, '03:30');
  assert.match(off, /OFF/);
  assert.doesNotMatch(off, /every night/i);
});

import { valuesForPreset, presetMatching } from './setupModel.ts';
import type { SetupField, SetupPreset } from './setupModel.ts';

test('duplex #3: switching presets empties the key (and a voice only the old server had)', () => {
  const fields: SetupField[] = [
    { name: 'PARLEY_LIVE_URL', label: 'URL', type: 'url', required: true },
    { name: 'PARLEY_LIVE_API_KEY', label: 'Key', type: 'secret', required: false },
    { name: 'PARLEY_LIVE_MODEL', label: 'Model', type: 'text', required: false },
    { name: 'PARLEY_LIVE_VOICE', label: 'Voice', type: 'text', required: false },
  ];
  const openai: SetupPreset = { id: 'openai', label: 'OpenAI', values: { PARLEY_LIVE_URL: 'wss://api.openai.com/v1/realtime', PARLEY_LIVE_MODEL: 'gpt-realtime-2.1' }, requires: ['PARLEY_LIVE_API_KEY'] };
  const sage: SetupPreset = { id: 'sage', label: 'Sage', values: { PARLEY_LIVE_URL: '', PARLEY_LIVE_MODEL: '', PARLEY_LIVE_VOICE: '' },
    choices: { PARLEY_LIVE_VOICE: [{ id: '', label: 'Server default' }, { id: 'redacted', label: 'redacted' }] } };
  const all = [openai, sage];
  // OpenAI chosen, key typed, then Sage: the key must not travel to the GPU box.
  let v = valuesForPreset(fields, null, openai, { PARLEY_LIVE_URL: '', PARLEY_LIVE_API_KEY: '', PARLEY_LIVE_MODEL: '', PARLEY_LIVE_VOICE: '' }, all);
  v = { ...v, PARLEY_LIVE_API_KEY: 'sk-typed' };
  const toSage = valuesForPreset(fields, openai, sage, v, all);
  assert.equal(toSage.PARLEY_LIVE_API_KEY, '');
  assert.equal(toSage.PARLEY_LIVE_URL, '');
  // Same preset pressed again: what was typed stays.
  assert.equal(valuesForPreset(fields, openai, openai, v, all).PARLEY_LIVE_API_KEY, 'sk-typed');
  // A Sage voice does not follow to OpenAI.
  const back = valuesForPreset(fields, sage, openai, { ...toSage, PARLEY_LIVE_VOICE: 'redacted' }, all);
  assert.equal(back.PARLEY_LIVE_VOICE, '');
  // No preset pressed yet, but the form holds OpenAI's address (typed or saved): leaving it clears the key too.
  const typedOpenAi = { PARLEY_LIVE_URL: 'wss://api.openai.com/v1/realtime', PARLEY_LIVE_API_KEY: 'sk-typed', PARLEY_LIVE_MODEL: 'gpt-realtime-2.1', PARLEY_LIVE_VOICE: '' };
  assert.equal(presetMatching(all, typedOpenAi)?.id, 'openai');
  assert.equal(valuesForPreset(fields, null, sage, typedOpenAi, all).PARLEY_LIVE_API_KEY, '');
  // A blank form with only a key typed: nothing to leave, the key stays.
  assert.equal(valuesForPreset(fields, null, openai, { PARLEY_LIVE_API_KEY: 'sk-first' }, all).PARLEY_LIVE_API_KEY, 'sk-first');
});

test('duplex #9: a connection whose audio the server rejected is a failure, not Reachable', () => {
  const v = liveTestView({ state: 'failed', detail: 'the server rejected the test audio: invalid audio.',
    checks: { reachable: true, session: true, audio: { ok: false, ms: null, event: 'error' } }, health: null });
  assert.equal(v.tone, 'error');
  assert.equal(v.headline, 'Audio failed');
  assert.deepEqual(v.lines.map((l) => l.ok), [true, true, false]);
});
