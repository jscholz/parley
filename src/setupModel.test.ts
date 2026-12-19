import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { collectValues, countdown, flowSettled, groupOptions, isIos, notificationState, slotNames, slotSummary, speechConnected, speechGroups, speechSummary, statusNeedsSetup } from './setupModel.ts';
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

const speech = (connected: boolean): SpeechStatus => {
  const dg = opt('deepgram', '', { available: true, note: 'One key covers both.', fields: [{ name: 'api_key', label: 'Deepgram API key', type: 'secret', required: true }] });
  const on = connected ? { status: 'ready' as const, provider: 'deepgram', provider_label: 'Deepgram' } : { status: 'missing' as const };
  return { restart_required: false, slots: [
    { id: 'stt', label: 'Speech to text', ...on, options: [dg] },
    { id: 'tts', label: 'Text to speech', ...on, options: [dg] },
    { id: 'live', label: 'Live voice', status: 'unavailable', options: [opt('gemini-live', '', { available: false, note: 'Coming soon' })] },
  ] };
};

test('speech slots become picker groups in the server order, with what is connected', () => {
  assert.deepEqual(speechGroups(speech(false)).map((g) => [g.id, g.title, g.options.map((o) => o.id), g.connected]), [
    ['stt', 'Speech to text', ['deepgram'], undefined],
    ['tts', 'Text to speech', ['deepgram'], undefined],
    ['live', 'Live voice', ['gemini-live'], undefined],
  ]);
  assert.deepEqual(speechGroups(speech(true)).map((g) => g.connected), ['deepgram', 'deepgram', undefined]);
  assert.deepEqual(speechGroups(null), []);
  assert.deepEqual(speechGroups({ slots: 'nope' } as any), []);
});

test('speech summary names each connected slot; nothing connected is empty', () => {
  assert.equal(speechSummary(speech(true)), 'Speech to text: Deepgram · Text to speech: Deepgram');
  assert.equal(speechSummary(speech(false)), '');
  assert.equal(speechConnected(speech(true)), true);
  assert.equal(speechConnected(speech(false)), false);
  assert.equal(speechConnected(undefined), false);
  assert.equal(slotNames(speech(true), ['stt', 'tts']), 'speech to text and text to speech');
  assert.equal(slotNames(speech(true), ['tts']), 'text to speech');
  assert.equal(slotNames(speech(true), []), '');
});
