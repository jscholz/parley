/**
 * Background work presence through the proxy: the `background` envelope
 * reaches a tab untouched, the drawer list carries `background` for late
 * joiners, and POST /api/parley/background/stop validates and forwards.
 *
 * Own process (node --test forks per file): PARLEY_PLATFORM_URL points at
 * the stub upstream below before the proxy modules load.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

const stopCalls: any[] = [];
const UNIT = {
  id: 'deleg_1', kind: 'delegation', label: 'Find receipts', status: 'running', started_at: 1000,
  children: [{ id: 'deleg_1:0', label: 'Find receipts in mail', api_calls: 3, tool: 'web_search', idle_s: 0.5 }],
  stoppable: true,
};

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST' && url.pathname === '/v1/background/stop') {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      stopCalls.push(body);
      if (body.chat_id === 'parley:idle') return json(404, { ok: false, error: 'nothing_running', stopped: 0, units: [] });
      json(200, { ok: true, stopped: 1, units: ['deleg_1'], chat_id: body.chat_id });
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/gateway/conversations') {
    const row = (id: string, extra: Record<string, unknown>) => ({
      id, object: 'conversation', created_at: 100,
      metadata: { title: id, message_count: 2, turn_count: 1, tool_count: 0, last_active_at: 200,
        first_user_message: 'hi', source: 'parley', chat_type: 'dm', session_ids: 's', ...extra },
    });
    return json(200, { object: 'list', data: [
      row('parley:busy', { background: [UNIT], turn_active: false }),
      row('parley:idle', { turn_active: true }),
      row('parley:junk', { background: [null, 'x'] }),
    ] });
  }
  json(404, { error: 'no route' });
});
await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
process.env.PARLEY_PLATFORM_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
process.env.PARLEY_PUSH_OWNED_BY_PLUGIN = 'true';

const stream = await import('../stream.ts');
const delegate = await import('../notifications/delegate.ts');
const sessions = await import('../sessions.ts');
const index = await import('../index.ts');
index.__setUpstreamForTest(index.upstreamOrDefault());

const proxy = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/api/parley/stream') return stream.handleParleyStream(req, res);
  if (req.method === 'POST' && url.pathname === '/api/parley/background/stop') return delegate.delegateBackgroundStop(req, res);
  if (req.method === 'GET' && url.pathname === '/api/parley/sessions') return sessions.handleParleySessionsList(req, res);
  res.writeHead(404).end();
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;

test.after(async () => {
  index.__setUpstreamForTest(null);
  await new Promise<void>((r) => proxy.close(() => r()));
  await new Promise<void>((r) => upstream.close(() => r()));
});

const post = (body: string) => fetch(`${base}/api/parley/background/stop`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body,
});

test('stop route: rejects a missing / bad chat_id without calling upstream', async () => {
  for (const body of ['{}', '{"chat_id":""}', '{"chat_id":7}', '{bad json', JSON.stringify({ chat_id: 'x'.repeat(300) }),
    JSON.stringify({ chat_id: 'parley:../x y' })]) {
    const r = await post(body);
    assert.equal(r.status, 400, body);
    assert.ok((await r.json()).error);
  }
  assert.equal(stopCalls.length, 0);
});

test('stop route: forwards the chat id and passes the upstream status through', async () => {
  const ok = await post(JSON.stringify({ chat_id: ' parley:busy ', extra: 'dropped' }));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, stopped: 1, units: ['deleg_1'], chat_id: 'parley:busy' });
  assert.deepEqual(stopCalls.at(-1), { chat_id: 'parley:busy' });
  const idle = await post(JSON.stringify({ chat_id: 'parley:idle' }));
  assert.equal(idle.status, 404);
  assert.equal((await idle.json()).error, 'nothing_running');
});

test('sessions list: background units pass through for late joiners; junk and idle rows carry none', async () => {
  const r = await fetch(`${base}/api/parley/sessions`);
  const d = await r.json();
  const by = Object.fromEntries(d.sessions.map((s: any) => [s.chat_id, s]));
  assert.deepEqual(by['parley:busy'].background, [UNIT]);
  assert.equal('background' in by['parley:idle'], false);
  assert.equal(by['parley:idle'].turn_active, true);
  assert.equal(by['parley:busy'].turn_active, false);
  assert.equal('turn_active' in by['parley:junk'], false);
  assert.equal('background' in by['parley:junk'], false);
});

test('background envelope reaches a tab unchanged', async () => {
  const ac = new AbortController();
  const resp = await fetch(`${base}/api/parley/stream?live_only=1`, { signal: ac.signal });
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  await new Promise((r) => setTimeout(r, 30));
  const env = { type: 'background', chat_id: 'parley:busy', ts: 1001.5, ttl_s: 45, units: [UNIT] };
  stream.pushEnvelope(env as any);
  let buf = '';
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && !buf.includes('event: background')) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined; done: true }>((r) => setTimeout(() => r({ value: undefined, done: true }), 200)),
    ]);
    if (value) buf += dec.decode(value);
    if (done && !value) continue;
  }
  ac.abort();
  const frame = buf.split('\n\n').find((f) => f.includes('event: background'));
  assert.ok(frame, `no background frame in: ${buf.slice(0, 300)}`);
  const data = JSON.parse(frame!.split('\n').find((l) => l.startsWith('data: '))!.slice(6));
  assert.deepEqual(data, env);
});

test('background envelopes never take a replay-ring slot (a reply survives 300 keepalives)', async () => {
  stream.pushEnvelope({ type: 'reply_final', chat_id: 'parley:ring', message_id: 'm-keep' } as any);
  for (let i = 0; i < 300; i++) {
    stream.pushEnvelope({ type: 'background', chat_id: 'parley:ring', ts: i, ttl_s: 45, units: [UNIT] } as any);
  }
  const ac = new AbortController();
  const resp = await fetch(`${base}/api/parley/stream?chat_id=parley:ring`, { signal: ac.signal });
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 400;
  while (Date.now() < deadline) {
    const { value } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined }>((r) => setTimeout(() => r({ value: undefined }), 100)),
    ]);
    if (value) buf += dec.decode(value);
  }
  ac.abort();
  assert.ok(buf.includes('m-keep'), 'the reply was evicted from the replay ring');
  assert.ok(!buf.includes('event: background'), 'a background envelope was replayed');
  assert.ok(!buf.includes('replay_gap'), 'keepalives advanced the eviction cursor');
});
