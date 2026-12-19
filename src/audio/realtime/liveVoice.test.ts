import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseCallMode, liveConfiguredFrom, resolveCallMode, _resetForTest } from './liveVoice.ts';

const catalogue = (current: unknown) => ({
  slots: [
    { id: 'stt', current: { provider: 'deepgram', configured: true }, options: [] },
    { id: 'live', current, options: [] },
  ],
});

function server(body: unknown, opts: { status?: number; fail?: boolean } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    if (opts.fail) throw new Error('offline');
    return new Response(JSON.stringify(body), { status: opts.status ?? 200 });
  }) as any;
  return { calls, fetchImpl };
}

test('live voice: configured only when the catalogue says the live slot is', () => {
  assert.equal(liveConfiguredFrom(catalogue({ provider: 'realtime', configured: true })), true);
  assert.equal(liveConfiguredFrom(catalogue({ provider: 'realtime', configured: false })), false);
  assert.equal(liveConfiguredFrom(catalogue(null)), false);
  assert.equal(liveConfiguredFrom({ slots: [] }), false);
  assert.equal(liveConfiguredFrom(null), false);
});

test('live voice: a call is live only with the setting on AND a configured server', () => {
  assert.equal(chooseCallMode({ tts: true, ttsEngine: 'server', liveVoice: true }, true), 'live');
  assert.equal(chooseCallMode({ tts: true, ttsEngine: 'server', liveVoice: true }, false), 'talk');
  assert.equal(chooseCallMode({ tts: true, ttsEngine: 'server', liveVoice: false }, true), 'talk');
  // Unchanged behaviour without it.
  assert.equal(chooseCallMode({ tts: true, ttsEngine: 'server' }, false), 'talk');
  assert.equal(chooseCallMode({ tts: false, ttsEngine: 'server' }, false), 'stream');
  assert.equal(chooseCallMode({ tts: true, ttsEngine: 'local' }, false), 'stream');
  // Live does not depend on the spoken-replies choice: the model is the voice.
  assert.equal(chooseCallMode({ tts: false, ttsEngine: 'local', liveVoice: true }, true), 'live');
});

test('live voice: the server is asked only when the setting is on, and the answer is cached', async () => {
  _resetForTest();
  const off = server(catalogue({ provider: 'realtime', configured: true }));
  assert.equal(await resolveCallMode({ tts: true, ttsEngine: 'server' }, off.fetchImpl, 1000), 'talk');
  assert.deepEqual(off.calls, []);

  const on = server(catalogue({ provider: 'realtime', configured: true }));
  const s = { tts: true, ttsEngine: 'server', liveVoice: true };
  assert.equal(await resolveCallMode(s, on.fetchImpl, 1000), 'live');
  assert.equal(await resolveCallMode(s, on.fetchImpl, 30_000), 'live');
  assert.equal(on.calls.length, 1);
  assert.match(on.calls[0], /\/api\/parley\/speech\/providers$/);
  assert.equal(await resolveCallMode(s, on.fetchImpl, 70_000), 'live');
  assert.equal(on.calls.length, 2);   // asked again after a minute
});

test('live voice: an unreachable, old or unconfigured server means an ordinary call', async () => {
  const s = { tts: true, ttsEngine: 'server', liveVoice: true };
  for (const srv of [
    server(null, { fail: true }),
    server({ error: 'audio bridge answered 404' }, { status: 501 }),
    server(catalogue(null)),
  ]) {
    _resetForTest();
    assert.equal(await resolveCallMode(s, srv.fetchImpl, 1000), 'talk');
  }
});
