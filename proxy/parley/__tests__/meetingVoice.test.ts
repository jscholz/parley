import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { activateCapture, createCapture, initCapture } from '../capture.ts';
import { admitOffer, invite, upgradeMeeting } from '../meetingVoice.ts';

test('meeting upgrade binds a single invitation to the active capture and exact chat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'parley-invite-'));
  initCapture({ dir });
  const capture = await createCapture({ linkedChat: 'parley:room' });
  const bridge = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(bridge, 'listening');
  const url = (server: http.Server | WebSocketServer) => 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const proxy = http.createServer(async (req, res) => {
    res.writeHead(await invite(req, res, capture.id) ? 204 : 403);
    res.end();
  });
  proxy.on('upgrade', (req, socket, head) => upgradeMeeting(req, socket, head, url(bridge), async () => 'Atlas'));
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    for (const client of bridge.clients) client.terminate();
    bridge.close();
    proxy.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal((await fetch(url(proxy))).status, 403);
  await activateCapture(capture.id);
  const cookie = async () => (await fetch(url(proxy))).headers.get('set-cookie')!.split(';')[0];
  const connect = (cookie: string) => new WebSocket(url(proxy) + '/api/rtc/meeting', { headers: { cookie } });
  const start = { type: 'start', mode: 'live', capture_id: capture.id, meeting: 'spoof', muted: true, liveCallSave: 'off' };
  const key = await cookie();
  const wrong = connect(key);
  await once(wrong, 'open');
  wrong.send(JSON.stringify({ ...start, chat_id: 'other' }));
  assert.equal((await once(wrong, 'close'))[0], 1008);
  await assert.rejects(once(connect(key), 'open'), /403/);
  const upstream = once(bridge, 'connection');
  const client = connect(await cookie());
  await once(client, 'open');
  client.send(JSON.stringify({ ...start, chat_id: 'parley:room' }));
  const [socket] = await upstream;
  const [hello] = await once(socket, 'message');
  assert.equal(JSON.parse(hello.toString()).meeting, 'Atlas');
  socket.send(JSON.stringify({ type: 'ready', speak_control: true }));
  await once(client, 'message');
  client.send(Buffer.alloc(960));
  const [pcm, binary] = await once(socket, 'message');
  assert.ok(binary && pcm.length === 960);
  socket.send(Buffer.alloc(964));
  assert.equal((await once(client, 'message'))[0].length, 964);
  // Both directions use the same ws implementation. Override its queue
  // measurement only for the duration of this isolated connection.
  const original = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'bufferedAmount')!;
  let buffered = 95999;
  Object.defineProperty(WebSocket.prototype, 'bufferedAmount', { configurable: true, get: () => buffered });
  t.after(() => { Object.defineProperty(WebSocket.prototype, 'bufferedAmount', original); });
  const warnings = t.mock.method(console, 'warn', () => {});
  for (const [from, to, size] of [[client, socket, 960], [socket, client, 964]] as const) {
    const received = once(to, 'message');
    from.send(Buffer.alloc(100, 7), { fin: false });
    from.send(Buffer.alloc(size - 100, 7), { fin: true });
    assert.deepEqual((await received)[0], Buffer.alloc(size, 7));
  }
  buffered = 96000;
  for (const [from, to] of [[client, socket], [socket, client]]) {
    const received = once(to, 'message');
    from.send(Buffer.alloc(960));
    from.send('barrier');
    assert.equal((await received)[0].toString(), 'barrier');
  }
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments.slice(1)), [['mic', 1], ['speaker', 1]]);
  client.close();
  await once(socket, 'close');
});

test('live offers respect both retention choices even when settings are unavailable', async () => {
  const file = new URL('../../../contracts/policy-fixtures.json', import.meta.url);
  const cases = JSON.parse(await readFile(file, 'utf8'));
  for (const { description, prefs, client, retention, handoverAllowed } of cases) {
    const offer = { mode: 'LIVE', ...(client === null ? {} : { liveCallSave: client }) };
    const result = await admitOffer(offer, async () => {
      if (prefs === null) throw Error('unavailable');
      return prefs;
    }, async () => 'Atlas');
    assert.equal(result, 200, description);
    assert.equal(offer.liveCallSave, retention, description);
    assert.equal(offer.liveCallSave !== 'off', handoverAllowed, description);
  }
});

test('web meeting requires a recording meeting in this chat and a resolved label', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'parley-offer-'));
  initCapture({ dir });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chat = 'parley:room';
  const cap = await createCapture({ linkedChat: chat });
  const call = await createCapture({ linkedChat: chat, kind: 'live-call' });
  const offer = { mode: 'live', meeting: 'spoof', agentLabel: 'spoof', liveCallSave: 'off', capture_id: cap.id, chat_id: chat };
  const admit = (o = offer, name = async () => 'Atlas') => admitOffer(o, async () => ({}), name);
  assert.equal(await admit(), 403);
  await activateCapture(cap.id);
  await activateCapture(call.id);
  assert.equal(await admit({ ...offer, capture_id: 'missing' }), 403);
  assert.equal(await admit({ ...offer, capture_id: call.id }), 403);
  assert.equal(await admit({ ...offer, chat_id: 'other' }), 403);
  assert.equal(await admit(offer, async () => { throw Error(); }), 503);
  assert.equal(await admit(), 200);
  assert.deepEqual([offer.meeting, offer.agentLabel, offer.liveCallSave], ['Atlas', 'Atlas', 'off']);
});
