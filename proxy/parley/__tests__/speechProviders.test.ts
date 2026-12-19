import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleSpeechProviders } from '../speechProviders.ts';

class FakeRes {
  status = 0;
  headers: Record<string, string> = {};
  body = '';
  writeHead(status: number, headers: Record<string, string> = {}) { this.status = status; this.headers = headers; }
  end(b?: string) { this.body = b || ''; }
  get json() { return JSON.parse(this.body); }
}

const CATALOGUE = {
  slots: [
    { id: 'stt', label: 'Speech to text', current: { provider: 'deepgram', configured: true },
      options: [{ id: 'deepgram', label: 'Deepgram', description: '', kind: 'api-key',
        fields: [{ name: 'DEEPGRAM_API_KEY', label: 'Deepgram API key', type: 'secret', required: true }],
        env: ['DEEPGRAM_API_KEY'], capabilities: ['batch', 'live'], available: true }] },
    { id: 'tts', label: 'Text to speech', current: null, options: [] },
    { id: 'live', label: 'Live voice', current: null, options: [] },
  ],
};

test('speech providers: the bridge catalogue is passed through unchanged', async () => {
  const calls: string[] = [];
  const res = new FakeRes();
  await handleSpeechProviders({}, res, {
    bridgeUrl: 'http://bridge.test:1234',
    fetchImpl: (async (url: string) => { calls.push(url); return Response.json(CATALOGUE); }) as any,
  });
  assert.deepEqual(calls, ['http://bridge.test:1234/v1/providers']);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json, CATALOGUE);
});

test('speech providers: an unreachable bridge is a 502 with a reason', async () => {
  const res = new FakeRes();
  await handleSpeechProviders({}, res, {
    bridgeUrl: 'http://bridge.test:1234',
    fetchImpl: (async () => { throw new Error('connect ECONNREFUSED'); }) as any,
  });
  assert.equal(res.status, 502);
  assert.match(res.json.error, /audio bridge unreachable: connect ECONNREFUSED/);
});

test('speech providers: a bridge without the route is a 501; other failures and junk are 502', async () => {
  const old = new FakeRes();
  await handleSpeechProviders({}, old, {
    bridgeUrl: 'http://bridge.test:1234',
    fetchImpl: (async () => new Response('404: Not Found', { status: 404 })) as any,
  });
  assert.equal(old.status, 501);
  assert.match(old.json.error, /audio bridge answered 404/);

  const notReady = new FakeRes();
  await handleSpeechProviders({}, notReady, {
    bridgeUrl: 'http://bridge.test:1234',
    fetchImpl: (async () => Response.json({ error: { message: 'not initialized', type: 'not_ready' } }, { status: 503 })) as any,
  });
  assert.equal(notReady.status, 502);
  assert.equal(notReady.json.error, 'not initialized');

  const junk = new FakeRes();
  await handleSpeechProviders({}, junk, {
    bridgeUrl: 'http://bridge.test:1234',
    fetchImpl: (async () => Response.json({ hello: 'world' })) as any,
  });
  assert.equal(junk.status, 502);
});
