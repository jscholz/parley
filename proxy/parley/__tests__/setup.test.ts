/**
 * Setup surface — docs/ABSTRACT_AGENT_PROTOCOL.md "Optional setup extension".
 * The chat slot is the agent's (pass-through); the speech slot is Parley's.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startRig } from './proxy-harness.ts';
import { initSetup, splitArgv, __resetSetupForTest } from '../setup.ts';

const KEY = 'sk-or-v1-SECRETSECRETSECRET';
const OPTIONS = [
  { id: 'openrouter', group: 'key', label: 'OpenRouter', description: 'One key', kind: 'api-key',
    fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true }], default_model: 'anthropic/claude-sonnet-5.5' },
  { id: 'chatgpt', group: 'subscription', label: 'ChatGPT', description: 'Sign in', kind: 'device-code', fields: [] },
];

interface Wired { envFile: string; dg: { key: string }; validated: string[] }

function wire(agentUrl: string, opts: { restartCmd?: string; validate?: (k: string) => Promise<{ ok: boolean; message?: string }> } = {}): Wired {
  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parley-setup-')), '.env');
  const dg = { key: '' };
  const validated: string[] = [];
  __resetSetupForTest();
  initSetup({
    envFile, upstreamUrl: () => agentUrl,
    setDeepgramKey: (k) => { dg.key = k; }, hasDeepgramKey: () => !!dg.key,
    validateSpeechKey: async (k) => { validated.push(k); return opts.validate ? opts.validate(k) : { ok: true }; },
    audioRestartCmd: () => opts.restartCmd ?? '',
  });
  return { envFile, dg, validated };
}

const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('setup — an agent with /v1/setup: status merges its chat slot with the speech slot', async () => {
  const rig = await startRig();
  try {
    wire(rig.fakeAgent.url);
    rig.fakeAgent.setup = { object: 'setup', needs_setup: true, chat: { status: 'missing', provider: 'openai-api' }, options: OPTIONS };
    const doc: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status`)).json();
    assert.equal(doc.source, 'agent');
    assert.equal(doc.needs_setup, true);
    assert.equal(doc.needsSetup, true, 'legacy key stays for an older cached bundle');
    assert.deepEqual(doc.chat, { status: 'missing', provider: 'openai-api' });
    assert.deepEqual(doc.options.map((o: any) => o.id), ['openrouter', 'chatgpt']);
    // Speech is declared per slot, from the proxy's own catalogue.
    assert.deepEqual(doc.speech.slots.map((sl: any) => [sl.id, sl.label, sl.status]),
      [['stt', 'Speech to text', 'missing'], ['tts', 'Text to speech', 'missing'], ['live', 'Live voice', 'unavailable']]);
    const [stt, tts, live] = doc.speech.slots;
    assert.deepEqual([stt, tts].map((sl: any) => sl.options.map((o: any) => [o.id, o.available, o.fields[0].label])),
      [[['deepgram', true, 'Deepgram API key']], [['deepgram', true, 'Deepgram API key']]], 'Deepgram serves both slots');
    assert.match(stt.options[0].note, /covers both speech to text and text to speech/);
    assert.deepEqual(live.options.map((o: any) => [o.id, o.available, o.fields.length, o.note]),
      [['local-duplex', false, 0, 'Coming soon'], ['gemini-live', false, 0, 'Coming soon'], ['openai-realtime', false, 0, 'Coming soon']],
      'live voice is declared but not available, and asks for no key');
    assert.equal('status' in doc.speech || 'options' in doc.speech, false, 'the flat pre-slot fields are gone');
    assert.equal(doc.restart_required, false);

    rig.fakeAgent.setup = { needs_setup: false, chat: { status: 'error', provider: 'openrouter', detail: 'exhausted (402)' }, options: OPTIONS };
    const detail: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status?detail=1`)).json();
    assert.equal(rig.fakeAgent.lastSetupBody?.route, 'status?detail=1');
    assert.equal(detail.needs_setup, false);
    assert.equal(detail.chat.detail, 'exhausted (402)');
  } finally { await rig.stop(); }
});

test('setup — connect, probe, flow poll and cancel pass through; the key is not echoed', async () => {
  const rig = await startRig();
  try {
    wire(rig.fakeAgent.url);
    rig.fakeAgent.setup = { needs_setup: true, chat: { status: 'missing' }, options: OPTIONS };
    const started = await post(`${rig.proxyUrl}/api/parley/setup/connect`, { option_id: 'openrouter', values: { api_key: KEY }, model: ' m/x ', extra: 'dropped' });
    assert.equal(started.status, 200);
    const flow: any = await started.json();
    assert.equal(flow.status, 'verifying');
    assert.ok(!JSON.stringify(flow).includes(KEY));
    assert.deepEqual(rig.fakeAgent.lastSetupBody, { route: 'connect', body: { option_id: 'openrouter', values: { api_key: KEY }, model: 'm/x' } });

    rig.fakeAgent.setupFlows.get(flow.flow_id).status = 'error';
    rig.fakeAgent.setupFlows.get(flow.flow_id).error = 'This OpenRouter key has no credit left.';
    const polled: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/flows/${flow.flow_id}`)).json();
    assert.equal(polled.error, 'This OpenRouter key has no credit left.');

    const cancelled = await post(`${rig.proxyUrl}/api/parley/setup/flows/${flow.flow_id}/cancel`, {});
    assert.deepEqual(await cancelled.json(), { ok: true, status: 'cancelled' });
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/setup/flows/unknownflow-9999`)).status, 404);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/setup/flows/${encodeURIComponent('../x')}`)).status, 400);

    const unknown = await post(`${rig.proxyUrl}/api/parley/setup/connect`, { option_id: 'cloud', values: { api_key: KEY } });
    assert.equal(unknown.status, 404, "the agent's own 404 for an unknown option, not the stub fallback");

    const probe = await post(`${rig.proxyUrl}/api/parley/setup/probe`, { option_id: 'endpoint', values: { base_url: 'http://x/v1' } });
    assert.deepEqual((await probe.json() as any).models, ['m1', 'm2']);
  } finally { await rig.stop(); }
});

test('setup — an agent without /v1/setup behaves as before: no wizard, no options, flows 404', async () => {
  const rig = await startRig();
  try {
    wire(rig.fakeAgent.url);
    rig.fakeAgent.setup = null;
    const doc: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status`)).json();
    assert.equal(doc.needsSetup, false);
    assert.equal(doc.needs_setup, false);
    assert.equal(doc.source, 'none');
    assert.equal(doc.chat, null);
    assert.deepEqual(doc.options, []);
    assert.equal(doc.upstream.kind, 'custom');
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/setup/flows/someflow-0001`)).status, 404);
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/probe`, { option_id: 'endpoint', values: {} })).status, 404);
    // connect falls to the stub path, which only knows the stub's own options
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/connect`, { option_id: 'openrouter', values: { api_key: KEY } })).status, 404);
  } finally { await rig.stop(); }
});

test('setup — speech key: validated, saved to the env file, live for TTS, restart reported honestly', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url);
    const r = await post(`${rig.proxyUrl}/api/parley/setup/speech`, { option_id: 'deepgram', values: { api_key: 'dg-secret-key-1' } });
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.ok(!JSON.stringify(body).includes('dg-secret-key-1'), 'the key is write-only');
    assert.deepEqual(body.speech.slots.map((sl: any) => [sl.id, sl.status, sl.provider_label]),
      [['stt', 'ready', 'Deepgram'], ['tts', 'ready', 'Deepgram'], ['live', 'unavailable', undefined]], 'one key connects both slots');
    assert.deepEqual(body.connected, ['stt', 'tts']);
    assert.equal(body.restart_required, true, 'no restart command configured: say so');
    assert.deepEqual(body.restart, { ran: false });
    assert.equal(w.dg.key, 'dg-secret-key-1');
    assert.deepEqual(w.validated, ['dg-secret-key-1']);
    assert.match(fs.readFileSync(w.envFile, 'utf8'), /^DEEPGRAM_API_KEY=dg-secret-key-1$/m);
    const doc: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status`)).json();
    assert.deepEqual(doc.speech.slots.map((sl: any) => sl.status), ['ready', 'ready', 'unavailable']);
    assert.equal(doc.speech.restart_required, true);
    assert.equal(doc.restart_required, true);
    assert.equal(doc.voice.configured, true);
  } finally { await rig.stop(); }
});

test('setup — speech key: rejected by the provider is an error and nothing is stored', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { validate: async () => ({ ok: false, message: 'Invalid credentials.' }) });
    const r = await post(`${rig.proxyUrl}/api/parley/setup/speech`, { values: { api_key: 'dg-bad' } });
    assert.equal(r.status, 400);
    assert.equal((await r.json() as any).error.message, 'Invalid credentials.');
    assert.equal(w.dg.key, '');
    assert.equal(fs.existsSync(w.envFile), false);
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/speech`, { values: {} })).status, 400);
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/speech`, { option_id: 'whisper', values: { api_key: 'x' } })).status, 404);
    // Declared but not available: no key is collected for something that does nothing.
    const soon = await post(`${rig.proxyUrl}/api/parley/setup/speech`, { option_id: 'openai-realtime', values: { api_key: 'sk-x' } });
    assert.equal(soon.status, 400);
    assert.match((await soon.json() as any).error.message, /OpenAI Realtime is not available yet/);
    assert.equal(fs.existsSync(w.envFile), false);
  } finally { await rig.stop(); }
});

test('setup — speech key: an unreachable validator does not block; the restart command runs without a shell', async () => {
  const rig = await startRig();
  try {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parley-restart-')), 'ran; rm -rf nothing');
    const w = wire(rig.fakeAgent.url, {
      validate: async () => { throw new Error('offline'); },
      restartCmd: `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], 'x')" '${marker}'`,
    });
    const body: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { values: { api_key: 'dg-key-2' } })).json();
    assert.match(body.warning, /Could not reach Deepgram/);
    assert.equal(body.restart.ran, true);
    assert.equal(body.restart.ok, true);
    assert.equal(body.restart_required, false);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x', 'the quoted argument arrived as ONE argv element');
    assert.equal(w.dg.key, 'dg-key-2');

    wire(rig.fakeAgent.url, { restartCmd: '/nonexistent/parley-restart-audio' });
    const failed: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { values: { api_key: 'dg-key-3' } })).json();
    assert.equal(failed.restart.ok, false);
    assert.equal(failed.restart_required, true);
  } finally { await rig.stop(); }
});

test('splitArgv — quotes group, nothing is interpreted', () => {
  assert.deepEqual(splitArgv('systemctl --user restart parley-audio.service'), ['systemctl', '--user', 'restart', 'parley-audio.service']);
  assert.deepEqual(splitArgv(`sh -c "echo a b" 'c d' $HOME;x`), ['sh', '-c', 'echo a b', 'c d', '$HOME;x']);
  assert.deepEqual(splitArgv('   '), []);
});
