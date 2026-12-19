import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { collectValues, countdown, flowSettled, groupOptions, isIos, notificationState, requiredFields, slotSummary, speechConnected, speechGroups, speechSummary, statusNeedsSetup } from './setupModel.ts';
import type { NotificationEnv, SetupOption, SpeechStatus } from './setupModel.ts';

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
    { id: 'live', label: 'Live voice', status: live, usage: 'To use it, turn on Live voice in the call menu.',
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
  assert.equal(speechGroups(speech('ready', 'ready', 'ready'))[2].usage, 'To use it, turn on Live voice in the call menu.');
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
