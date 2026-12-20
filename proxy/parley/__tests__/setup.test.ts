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
import { initSetup, splitArgv, __resetSetupForTest, cleanLiveTest, redactSecrets, LIVE_TEST_BUSY } from '../setup.ts';
import { canTranscribeRecordings, publicFieldNames, readEnvFile } from '../speechCatalogue.ts';
import type { RawCatalogue } from '../speechCatalogue.ts';

const KEY = 'sk-or-v1-SECRETSECRETSECRET';
const OPTIONS = [
  { id: 'openrouter', group: 'key', label: 'OpenRouter', description: 'One key', kind: 'api-key',
    fields: [{ name: 'api_key', label: 'API key', type: 'secret', required: true }], default_model: 'anthropic/claude-sonnet-5.5' },
  { id: 'chatgpt', group: 'subscription', label: 'ChatGPT', description: 'Sign in', kind: 'device-code', fields: [] },
];

interface Wired { envFile: string; dg: { key: string }; validated: string[]; bridge: FakeBridge; changed: Array<RawCatalogue | null> }

/** A stand-in for the audio bridge's GET /v1/providers, shaped like
 *  audio-bridge/catalogue.py builds it. Like the real bridge it reads its
 *  environment at boot only: `boot()` re-reads the env file, and the fake
 *  restart command (touching `marker`) triggers one. `down` = unreachable. */
class FakeBridge {
  env: Record<string, string> = {};
  down = false;
  envFile = '';
  marker = '';
  boot(): void { this.env = readEnvFile(this.envFile); }
  catalogue(): RawCatalogue | null {
    if (this.marker && fs.existsSync(this.marker)) { fs.rmSync(this.marker); this.boot(); }
    if (this.down) return null;
    const e = this.env;
    const key = (name: string, label: string) => ({ name, label, type: 'secret' as const, required: true });
    const opt = (id: string, label: string, envName: string, keyLabel: string, capabilities: string[], extra: object = {}) =>
      ({ id, label, description: `${label} speech.`, kind: 'api-key' as const, fields: [key(envName, keyLabel)], env: [envName],
        capabilities, available: true, configured: !!e[envName], ...extra });
    const stt = e.PARLEY_AUDIO_STT_PROVIDER || 'deepgram';
    const tts = e.PARLEY_AUDIO_TTS_PROVIDER || 'deepgram_aura';
    const keyOf: Record<string, string> = { deepgram: 'DEEPGRAM_API_KEY', deepgram_aura: 'DEEPGRAM_API_KEY', elevenlabs: 'ELEVENLABS_API_KEY', openai: 'PARLEY_OPENAI_SPEECH_KEY' };
    const full = ['batch', 'diarize', 'interim', 'keyterms', 'live'];
    return { slots: [
      { id: 'stt', label: 'Speech to text', select_env: 'PARLEY_AUDIO_STT_PROVIDER', current: { provider: stt, configured: !!e[keyOf[stt]] }, options: [
        opt('deepgram', 'Deepgram', 'DEEPGRAM_API_KEY', 'Deepgram API key', full),
        opt('elevenlabs', 'ElevenLabs Scribe', 'ELEVENLABS_API_KEY', 'ElevenLabs API key', full),
        opt('openai', 'OpenAI', 'PARLEY_OPENAI_SPEECH_KEY', 'OpenAI API key', ['batch', 'interim', 'keyterms', 'live'], { caveats: ['No speaker labels in meeting transcripts.'] }),
      ] },
      { id: 'tts', label: 'Text to speech', select_env: 'PARLEY_AUDIO_TTS_PROVIDER', current: { provider: tts, configured: !!e[keyOf[tts]] }, options: [
        opt('deepgram_aura', 'Deepgram Aura', 'DEEPGRAM_API_KEY', 'Deepgram API key', ['streaming']),
        opt('elevenlabs', 'ElevenLabs', 'ELEVENLABS_API_KEY', 'ElevenLabs API key', ['streaming']),
        opt('openai', 'OpenAI', 'PARLEY_OPENAI_SPEECH_KEY', 'OpenAI API key', ['streaming'], { note: 'OpenAI retires the models behind this route on 2027-01-06.' }),
      ] },
      { id: 'live', label: 'Live voice', select_env: null, usage: 'To use it, pick Duplex in the call button’s options (the arrow beside it).',
        current: e.PARLEY_LIVE_URL ? { provider: 'realtime', configured: true } : null, options: [
          { id: 'realtime', label: 'Realtime-compatible server', description: 'A speech-to-speech model.', kind: 'endpoint', available: true, configured: !!e.PARLEY_LIVE_URL,
            capabilities: ['speech-to-speech'], env: ['PARLEY_LIVE_URL'],
            fields: [
              { name: 'PARLEY_LIVE_URL', label: 'Server URL', type: 'url', required: true, placeholder: 'ws://127.0.0.1:8000/v1/realtime' },
              { name: 'PARLEY_LIVE_API_KEY', label: 'API key', type: 'secret', required: false },
              { name: 'PARLEY_LIVE_MODEL', label: 'Model', type: 'text', required: false },
              { name: 'PARLEY_LIVE_VOICE', label: 'Voice', type: 'text', required: false },
            ],
            presets: [{ id: 'openai', label: 'OpenAI', values: { PARLEY_LIVE_URL: 'wss://api.openai.com/v1/realtime', PARLEY_LIVE_MODEL: 'gpt-realtime' }, requires: ['PARLEY_LIVE_API_KEY'], help_url: 'https://example.test/realtime' },
              { id: 'sage', label: 'Sage', values: { PARLEY_LIVE_URL: '', PARLEY_LIVE_MODEL: '', PARLEY_LIVE_VOICE: '' }, requires: [],
                placeholders: { PARLEY_LIVE_URL: 'wss://your-gpu-host:10443/v1/realtime', NOT_A_FIELD: 'x' },
                choices: { PARLEY_LIVE_VOICE: [{ id: '', label: 'Server default' }, { id: 'redacted', label: 'redacted' }, { id: 'thalia', label: 'Thalia' }] } }] },
          { id: 'gemini-live', label: 'Gemini Live', description: 'It speaks a different protocol.', kind: 'endpoint', fields: [], capabilities: [], available: false, configured: false, note: 'via a Realtime-compatible gateway' },
        ] },
    ] } as RawCatalogue;
  }
}

function wire(agentUrl: string, opts: {
  restartCmd?: string; restarts?: boolean; bridgeDown?: boolean; seedEnv?: string;
  validate?: (k: string, envName: string) => Promise<{ ok: boolean; message?: string } | null>;
  liveTest?: (values: Record<string, string>) => Promise<unknown | null>;
} = {}): Wired {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-setup-'));
  const envFile = path.join(dir, '.env');
  if (opts.seedEnv) fs.writeFileSync(envFile, opts.seedEnv);
  const dg = { key: '' };
  const validated: string[] = [];
  const changed: Array<RawCatalogue | null> = [];
  const bridge = new FakeBridge();
  bridge.envFile = envFile;
  bridge.down = !!opts.bridgeDown;
  bridge.boot();
  // "Restarting the audio service": touch a marker the fake bridge boots on.
  if (opts.restarts) bridge.marker = path.join(dir, 'restart');
  const restartCmd = opts.restarts
    ? `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], 'x')" '${bridge.marker}'`
    : (opts.restartCmd ?? '');
  __resetSetupForTest();
  initSetup({
    envFile, upstreamUrl: () => agentUrl,
    setDeepgramKey: (k) => { dg.key = k; }, hasDeepgramKey: () => !!dg.key,
    validateSpeechKey: async (k, envName) => { validated.push(`${envName}:${k}`); return opts.validate ? opts.validate(k, envName) : { ok: true }; },
    audioRestartCmd: () => restartCmd,
    fetchSpeechCatalogue: async () => bridge.catalogue(),
    onSpeechChanged: (c) => { changed.push(c); },
    ...(opts.liveTest ? { testLiveConnection: opts.liveTest } : {}),
  });
  return { envFile, dg, validated, bridge, changed };
}

const slotsOf = (speech: any) => Object.fromEntries(speech.slots.map((sl: any) => [sl.id, sl]));
const optOf = (slot: any, id: string) => slot.options.find((o: any) => o.id === id);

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
    // Speech is the audio bridge's catalogue, per slot — with no env names.
    assert.equal(doc.speech.source, 'bridge');
    assert.deepEqual(doc.speech.slots.map((sl: any) => [sl.id, sl.label, sl.status]),
      [['stt', 'Speech to text', 'missing'], ['tts', 'Text to speech', 'missing'], ['live', 'Live voice', 'missing']]);
    const { stt, tts, live } = slotsOf(doc.speech);
    assert.deepEqual(stt.options.map((o: any) => o.id), ['deepgram', 'elevenlabs', 'openai']);
    assert.deepEqual(tts.options.map((o: any) => o.id), ['deepgram_aura', 'elevenlabs', 'openai']);
    assert.deepEqual(optOf(stt, 'deepgram').fields, [{ name: 'api_key', label: 'Deepgram API key', type: 'secret', required: true }]);
    assert.deepEqual(optOf(stt, 'openai').caveats, ['No speaker labels in meeting transcripts.'], 'capability caveats come from the catalogue');
    assert.match(optOf(tts, 'openai').note, /2027-01-06/);
    const rt = optOf(live, 'realtime');
    assert.equal(rt.kind, 'endpoint');
    assert.deepEqual(rt.fields.map((f: any) => [f.name, f.type, f.required]), [['url', 'url', true], ['api_key', 'secret', false], ['model', 'text', false], ['voice', 'text', false]]);
    assert.deepEqual(rt.presets, [
      { id: 'openai', label: 'OpenAI', values: { url: 'wss://api.openai.com/v1/realtime', model: 'gpt-realtime' }, requires: ['api_key'], help_url: 'https://example.test/realtime' },
      // Sage: placeholders and choices in the browser's field names; unknown fields dropped.
      { id: 'sage', label: 'Sage', values: { url: '', model: '', voice: '' }, requires: [],
        placeholders: { url: 'wss://your-gpu-host:10443/v1/realtime' },
        choices: { voice: [{ id: '', label: 'Server default' }, { id: 'redacted', label: 'redacted' }, { id: 'thalia', label: 'Thalia' }] } },
    ]);
    assert.equal(rt.testable, true, 'a live voice server gets a Test connection button');
    assert.equal(optOf(stt, 'deepgram').testable, undefined);
    assert.deepEqual([optOf(live, 'gemini-live').available, optOf(live, 'gemini-live').fields.length, optOf(live, 'gemini-live').note], [false, 0, 'via a Realtime-compatible gateway']);
    assert.equal(live.usage, 'To use it, pick Duplex in the call button’s options (the arrow beside it).');
    const wireText = JSON.stringify(doc.speech);
    for (const leak of ['DEEPGRAM_API_KEY', 'PARLEY_AUDIO', 'PARLEY_LIVE', 'ELEVENLABS_API_KEY', 'select_env', '"env"']) {
      assert.ok(!wireText.includes(leak), `environment variable names stay on the server (${leak})`);
    }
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

test('setup — speech save: validated, written with the slot selector, pending until the audio service restarts', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url);          // no restart command
    const r = await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'deepgram', values: { api_key: 'dg-secret-key-1' } });
    assert.equal(r.status, 200);
    const body: any = await r.json();
    assert.ok(!JSON.stringify(body).includes('dg-secret-key-1'), 'the key is write-only');
    assert.deepEqual([body.slot, body.option_id, body.state, body.verified, body.restart_required], ['stt', 'deepgram', 'saved', true, true]);
    assert.deepEqual(body.restart, { ran: false });
    const { stt, tts } = slotsOf(body.speech);
    // The running bridge has not read the key yet: saved, not connected.
    assert.deepEqual([stt.status, stt.provider, stt.pending], ['pending', undefined, { provider: 'deepgram', provider_label: 'Deepgram' }]);
    assert.equal(optOf(stt, 'deepgram').state, 'pending');
    // One Deepgram key: the default text-to-speech provider starts with it too.
    assert.deepEqual([tts.status, tts.pending.provider], ['pending', 'deepgram_aura']);
    assert.equal(w.dg.key, 'dg-secret-key-1', 'the proxy read-aloud route has the key at once');
    assert.deepEqual(w.validated, ['DEEPGRAM_API_KEY:dg-secret-key-1']);
    const text = fs.readFileSync(w.envFile, 'utf8');
    assert.match(text, /^DEEPGRAM_API_KEY=dg-secret-key-1$/m);
    assert.match(text, /^PARLEY_AUDIO_STT_PROVIDER=deepgram$/m);
    assert.equal(fs.statSync(w.envFile).mode & 0o777, 0o600);
    assert.equal(w.changed.length, 1);
    const doc: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status`)).json();
    assert.equal(doc.restart_required, true);
    assert.equal(doc.voice.configured, true);
  } finally { await rig.stop(); }
});

test('setup — speech save: after a restart the bridge reports it; a different provider per slot; a saved key is reused with no typing', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { restarts: true, validate: async (_k, envName) => (envName === 'ELEVENLABS_API_KEY' ? null : { ok: true }) });
    const first: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'deepgram', values: { api_key: 'dg-key' } })).json();
    assert.deepEqual([first.state, first.restart_required, first.restart.ok], ['connected', false, true]);
    assert.equal(slotsOf(first.speech).stt.status, 'ready');

    // ElevenLabs for text to speech only; no free read-only check exists for it.
    const second: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'tts', option_id: 'elevenlabs', values: { api_key: 'el-key' } })).json();
    assert.deepEqual([second.state, second.verified, second.restart_required], ['connected', false, false]);
    let { stt, tts } = slotsOf(second.speech);
    assert.deepEqual([stt.provider_label, tts.provider_label], ['Deepgram', 'ElevenLabs'], 'each slot says its own provider');
    assert.deepEqual([optOf(stt, 'deepgram').state, optOf(tts, 'elevenlabs').state, optOf(tts, 'deepgram_aura').state], ['current', 'current', null]);
    // The ElevenLabs key is saved: its speech-to-text card can be chosen with no typing.
    assert.equal(optOf(stt, 'elevenlabs').key_saved, true);
    assert.equal(optOf(tts, 'deepgram_aura').key_saved, true);
    assert.equal(optOf(stt, 'openai').key_saved, false);

    const reuse = await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'elevenlabs', values: {} });
    assert.equal(reuse.status, 200);
    const third: any = await reuse.json();
    assert.equal('verified' in third, false, 'nothing new to verify');
    ({ stt, tts } = slotsOf(third.speech));
    assert.deepEqual([stt.provider, tts.provider], ['elevenlabs', 'elevenlabs']);
    const text = fs.readFileSync(w.envFile, 'utf8');
    assert.match(text, /^PARLEY_AUDIO_STT_PROVIDER=elevenlabs$/m);
    assert.match(text, /^PARLEY_AUDIO_TTS_PROVIDER=elevenlabs$/m);
    assert.match(text, /^DEEPGRAM_API_KEY=dg-key$/m, 'the other key is left alone');
    assert.equal(canTranscribeRecordings(w.changed[w.changed.length - 1]), true, 'the hook gets the bridge catalogue: meetings can be transcribed');
  } finally { await rig.stop(); }
});

test('setup — speech save: refusals', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url);
    const send = async (body: unknown) => { const r = await post(`${rig.proxyUrl}/api/parley/setup/speech`, body); return [r.status, ((await r.json()) as any).error?.message]; };
    assert.deepEqual(await send({ slot: 'live', option_id: 'gemini-live', values: { url: 'wss://x' } }), [400, 'Gemini Live is not available yet.']);
    assert.deepEqual(await send({ slot: 'stt', option_id: 'whisper', values: { api_key: 'x' } }), [400, 'unknown speech to text option']);
    assert.deepEqual(await send({ slot: 'nope', option_id: 'deepgram', values: { api_key: 'x' } }), [404, 'unknown speech slot']);
    assert.deepEqual(await send({ slot: 'stt', option_id: 'deepgram', values: {} }), [400, 'Deepgram API key is required']);
    assert.deepEqual(await send({ slot: 'tts', option_id: 'elevenlabs', values: { api_key: 'two words' } }), [400, 'ElevenLabs API key: that value is not valid (no spaces or line breaks).']);
    assert.deepEqual(await send({ slot: 'live', option_id: 'realtime', values: { url: 'ftp://host/x' } }), [400, 'Server URL must start with http://, https://, ws:// or wss://']);
    assert.deepEqual(await send({ slot: 'live', option_id: 'realtime', values: { model: 'm' } }), [400, 'Server URL is required']);
    // A field name the option does not declare is ignored, never written.
    assert.deepEqual(await send({ slot: 'stt', option_id: 'deepgram', values: { PATH: '/evil', DEEPGRAM_API_KEY: 'x' } }), [400, 'Deepgram API key is required']);
    assert.equal(fs.existsSync(w.envFile), false, 'nothing was written by a refused request');

    // Rejected by the provider: its words, nothing stored.
    wire(rig.fakeAgent.url, { validate: async () => ({ ok: false, message: 'Invalid credentials.' }) });
    assert.deepEqual(await send({ slot: 'stt', option_id: 'deepgram', values: { api_key: 'dg-bad' } }), [400, 'Invalid credentials.']);
  } finally { await rig.stop(); }
});

test('setup — live voice: a Realtime-compatible server is saved whole and shown connected with how to use it', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { restarts: true, seedEnv: '# box\nPARLEY_LIVE_API_KEY=old-key-for-another-server\nPARLEY_LIVE_VOICE=marin\nOTHER=1\n' });
    const r: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'live', option_id: 'realtime', values: { url: 'ws://192.168.1.20:8000/v1/realtime', model: 'local-s2s' } })).json();
    assert.deepEqual([r.state, r.restart_required], ['connected', false]);
    assert.equal('verified' in r, false, 'no key was sent, so nothing to verify');
    const live = slotsOf(r.speech).live;
    assert.deepEqual([live.status, live.provider_label, live.usage], ['ready', 'Realtime-compatible server', 'To use it, pick Duplex in the call button’s options (the arrow beside it).']);
    const text = fs.readFileSync(w.envFile, 'utf8');
    assert.match(text, /^PARLEY_LIVE_URL=ws:\/\/192\.168\.1\.20:8000\/v1\/realtime$/m);
    assert.match(text, /^PARLEY_LIVE_MODEL=local-s2s$/m);
    assert.ok(!/PARLEY_LIVE_API_KEY|PARLEY_LIVE_VOICE/.test(text), 'the old key and voice do not follow the user to a different server');
    assert.match(text, /^# box$/m);
    assert.match(text, /^OTHER=1$/m);
    assert.ok(!/PROVIDER=/.test(text), 'the live slot has no selector');
    assert.deepEqual(w.validated, []);

    // With a key (the OpenAI preset): saved, never "verified" — it is the user's own server's key.
    const withKey: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'live', option_id: 'realtime', values: { url: 'wss://api.openai.com/v1/realtime', api_key: 'sk-live', model: 'gpt-realtime' } })).json();
    assert.equal(withKey.verified, false);
    assert.ok(!JSON.stringify(withKey).includes('sk-live'));
    assert.deepEqual(w.validated, []);
  } finally { await rig.stop(); }
});

test('setup — speech: an unreachable validator does not block; a failed restart is reported and the slot stays pending', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { validate: async () => { throw new Error('offline'); }, restartCmd: '/nonexistent/parley-restart-audio' });
    const body: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'deepgram', values: { api_key: 'dg-key-2' } })).json();
    assert.match(body.warning, /Could not reach Deepgram to check the key/);
    assert.equal(body.verified, false);
    assert.deepEqual([body.restart.ran, body.restart.ok, body.restart_required, body.state], [true, false, true, 'saved']);
    assert.equal(w.dg.key, 'dg-key-2');
  } finally { await rig.stop(); }
});

test('setup — the restart command runs without a shell', async () => {
  const rig = await startRig();
  try {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'parley-restart-')), 'ran; rm -rf nothing');
    wire(rig.fakeAgent.url, { restartCmd: `${process.execPath} -e "require('fs').writeFileSync(process.argv[1], 'x')" '${marker}'` });
    const body: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'deepgram', values: { api_key: 'dg-key-3' } })).json();
    assert.equal(body.restart.ok, true);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x', 'the quoted argument arrived as ONE argv element');
  } finally { await rig.stop(); }
});

test('setup — bridge unreachable: a built-in Deepgram entry, marked as a fallback, never an empty step', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { bridgeDown: true });
    const doc: any = await (await fetch(`${rig.proxyUrl}/api/parley/setup/status`)).json();
    assert.equal(doc.speech.source, 'fallback');
    assert.match(doc.speech.detail, /audio service is not answering/);
    assert.deepEqual(doc.speech.slots.map((sl: any) => [sl.id, sl.status, sl.options.map((o: any) => o.id)]),
      [['stt', 'missing', ['deepgram']], ['tts', 'missing', ['deepgram_aura']]]);
    // Only what the fallback declares can be saved.
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'tts', option_id: 'elevenlabs', values: { api_key: 'k' } })).status, 400);
    assert.equal((await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'live', option_id: 'realtime', values: { url: 'ws://x/y' } })).status, 404);
    // A request with no slot (an older bundle) still saves a Deepgram key.
    const body: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { option_id: 'deepgram', values: { api_key: 'dg-fallback' } })).json();
    assert.equal(body.ok, true);
    assert.equal(body.speech.source, 'fallback');
    assert.deepEqual(body.speech.slots.map((sl: any) => sl.status), ['ready', 'ready'], 'the proxy has the key');
    assert.equal(body.restart_required, true, 'the audio service still has to restart, and nobody can ask it');
    assert.equal(w.dg.key, 'dg-fallback');
    assert.deepEqual(w.changed, [null]);
  } finally { await rig.stop(); }
});

test('speechCatalogue — recordings need a configured provider that declares batch; public field names', () => {
  const b = new FakeBridge();
  assert.equal(canTranscribeRecordings(b.catalogue()), false, 'no key');
  b.env = { PARLEY_AUDIO_STT_PROVIDER: 'openai', PARLEY_OPENAI_SPEECH_KEY: 'k' };
  assert.equal(canTranscribeRecordings(b.catalogue()), true);
  const cat = b.catalogue()!;
  cat.slots[0].options[2].capabilities = ['live', 'interim'];
  assert.equal(canTranscribeRecordings(cat), false, 'a live-only transcriber cannot do meetings');
  assert.equal(canTranscribeRecordings(null), false);
  const rt = b.catalogue()!.slots[2].options[0];
  assert.deepEqual([...publicFieldNames(rt)], [['PARLEY_LIVE_URL', 'url'], ['PARLEY_LIVE_API_KEY', 'api_key'], ['PARLEY_LIVE_MODEL', 'model'], ['PARLEY_LIVE_VOICE', 'voice']]);
  rt.fields.push({ name: 'PARLEY_LIVE_SECOND_KEY', label: 'Other key', type: 'secret', required: false });
  assert.equal(publicFieldNames(rt).get('PARLEY_LIVE_SECOND_KEY'), 'api_key_2');
});

test('splitArgv — quotes group, nothing is interpreted', () => {
  assert.deepEqual(splitArgv('systemctl --user restart parley-audio.service'), ['systemctl', '--user', 'restart', 'parley-audio.service']);
  assert.deepEqual(splitArgv(`sh -c "echo a b" 'c d' $HOME;x`), ['sh', '-c', 'echo a b', 'c d', '$HOME;x']);
  assert.deepEqual(splitArgv('   '), []);
});

test('speech/effective — provider, capabilities and voices per slot; nothing configured is null', async () => {
  const rig = await startRig();
  try {
    const w = wire(rig.fakeAgent.url, { restarts: true });
    const get = async () => (await fetch(`${rig.proxyUrl}/api/parley/speech/effective`)).json() as Promise<any>;
    let eff = await get();
    assert.deepEqual([eff.source, eff.stt, eff.tts, eff.live, eff.read_aloud.available], ['bridge', null, null, { configured: false }, false]);
    assert.equal(eff.read_aloud.voices.length, 9);

    await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'stt', option_id: 'openai', values: { api_key: 'oa-key' } });
    const saved: any = await (await post(`${rig.proxyUrl}/api/parley/setup/speech`, { slot: 'tts', option_id: 'elevenlabs', values: { api_key: 'el-key' } })).json();
    eff = await get();
    assert.deepEqual(eff.stt, { provider: 'openai', label: 'OpenAI', capabilities: ['batch', 'interim', 'keyterms', 'live'] });
    assert.deepEqual(eff.tts, { provider: 'elevenlabs', label: 'ElevenLabs', capabilities: ['streaming'], voices: null });
    assert.equal(eff.read_aloud.available, false, 'read-aloud outside calls still needs a Deepgram key');
    assert.deepEqual(saved.speech.effective, eff, 'a save answers with the same document, so the app updates without another request');
    assert.ok(!JSON.stringify(eff).includes('PARLEY_') && !JSON.stringify(eff).includes('_KEY'), 'no env names');

    // Bridge down: what the proxy itself can do.
    w.bridge.down = true;
    __resetSetupForTest();
    w.dg.key = 'dg';
    eff = await get();
    assert.deepEqual([eff.source, eff.stt.provider, eff.tts.provider, eff.tts.voices.length, eff.read_aloud.available], ['fallback', 'deepgram', 'deepgram_aura', 9, true]);
  } finally { await rig.stop(); }
});

test('setup — Test connection never returns the typed key, reports a failed audio check, and passes on "one at a time" (duplex #4, #5, #9)', async () => {
  const rig = await startRig();
  try {
    const KEY = 'sk-live-test-0123456789';
    let answer: any = { state: 'failed', detail: `Connected and the session started, but the server rejected the test audio: echo ${KEY}.`,
      server: 'wss://gpu.example/v1/realtime', checks: { reachable: true, session: true, audio: { ok: false, ms: null, event: 'error' } }, health: null };
    wire(rig.fakeAgent.url, { liveTest: async () => answer });
    const url = `${rig.proxyUrl}/api/parley/setup/speech/test`;
    let r = await post(url, { slot: 'live', option_id: 'realtime', values: { url: 'wss://gpu.example/v1/realtime', api_key: KEY } });
    assert.equal(r.status, 200);
    const doc: any = await r.json();
    assert.equal(doc.state, 'failed');
    assert.ok(!JSON.stringify(doc).includes(KEY), 'the typed key is cut out of the words');
    assert.match(doc.detail, /\[redacted\]/);
    answer = LIVE_TEST_BUSY;
    r = await post(url, { slot: 'live', option_id: 'realtime', values: { url: 'wss://gpu.example/v1/realtime' } });
    assert.equal(r.status, 429);
    assert.match(((await r.json()) as any).error.message, /Another connection test is running/);
  } finally { await rig.stop(); }
});

test('setup — cleanLiveTest keeps the new failed state and redacts secrets', () => {
  const out: any = cleanLiveTest({ state: 'failed', detail: 'key abcd1234 was wrong', checks: {} }, ['abcd1234']);
  assert.equal(out.state, 'failed');
  assert.equal(out.detail, 'key [redacted] was wrong');
  assert.equal(redactSecrets('abc', ['abc']), 'abc', 'too short to be a key: left alone');
});

test('setup — live voice Test connection: run by the bridge with the typed values, nothing saved, answer cleaned', async () => {
  const rig = await startRig();
  try {
    const asked: Array<Record<string, string>> = [];
    let answer: any = { state: 'reachable', detail: 'Connected; the server heard the test audio.', server: 'wss://gpu.example:10443/v1/realtime?token=SECRET',
      checks: { reachable: true, session: true, audio: { ok: true, ms: 1412, event: 'input_audio_buffer.speech_started' } },
      health: { ready: true, busy: false, conversations: 1, max_conversations: 2, secret: 'nope' }, extra: 'dropped' };
    const w = wire(rig.fakeAgent.url, { liveTest: async (v) => { asked.push(v); return answer; } });
    const url = `${rig.proxyUrl}/api/parley/setup/speech/test`;
    let r = await post(url, { slot: 'live', option_id: 'realtime', values: { url: 'wss://gpu.example:10443/v1/realtime', voice: 'redacted', api_key: '' } });
    assert.equal(r.status, 200);
    const doc: any = await r.json();
    assert.deepEqual(asked[0], { PARLEY_LIVE_URL: 'wss://gpu.example:10443/v1/realtime', PARLEY_LIVE_VOICE: 'redacted' });
    assert.deepEqual(doc, { ok: true, state: 'reachable', detail: 'Connected; the server heard the test audio.', server: 'wss://gpu.example:10443/v1/realtime',
      checks: { reachable: true, session: true, audio: { ok: true, ms: 1412, event: 'input_audio_buffer.speech_started' } },
      health: { ready: true, busy: false, conversations: 1, max_conversations: 2 } });
    assert.equal(fs.existsSync(w.envFile) ? fs.readFileSync(w.envFile, 'utf8') : '', '', 'a test saves nothing');
    // Nothing typed: the saved server is tested (the bridge uses its own config).
    await post(url, { slot: 'live', option_id: 'realtime', values: { voice: 'redacted' } });
    assert.deepEqual(asked[1], {});
    // Busy is a state, not an error.
    answer = { state: 'busy', detail: 'busy', checks: { reachable: true }, health: { ready: true, busy: true, conversations: 2, max_conversations: 2 } };
    assert.equal(((await (await post(url, { option_id: 'realtime', values: {} })).json()) as any).state, 'busy');
    // Refusals: another slot, a bad address, a bridge that did not answer.
    assert.equal((await post(url, { slot: 'stt', option_id: 'deepgram', values: {} })).status, 400);
    assert.equal((await post(url, { slot: 'live', option_id: 'realtime', values: { url: 'ftp://x' } })).status, 400);
    answer = null;
    r = await post(url, { slot: 'live', option_id: 'realtime', values: {} });
    assert.equal(r.status, 502);
    w.bridge.down = true;
    __resetSetupForTest();
    r = await post(url, { slot: 'live', option_id: 'realtime', values: {} });
    assert.equal(r.status, 502);
    assert.match(((await r.json()) as any).error.message, /audio service is not answering/);
  } finally { await rig.stop(); }
});
