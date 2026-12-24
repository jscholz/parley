import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { admitDictation, upgradeDictation } from './dictationVoice.ts';

test('dictation requires a fresh authenticated HTTP session for each upgrade', async t => {
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  const bridge = upstream.address();
  assert.ok(bridge && typeof bridge !== 'string');
  upstream.on('connection', socket => socket.on('message', data => socket.send(data)));
  const server = createServer(admitDictation);
  server.on('upgrade', (req, socket, head) => upgradeDictation(req, socket, head, `http://127.0.0.1:${bridge.port}`));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); upstream.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/api/rtc/dictation`;
  const open = (cookie = '') => new WebSocket(url.replace('http:', 'ws:'), { headers: { cookie } });
  await assert.rejects(once(open(), 'open'), /403/);
  const res = await fetch(url, { method: 'POST' });
  assert.equal(res.headers.get("cache-control"), "no-store");
  const cookie = res.headers.get('set-cookie')!.split(';')[0];
  const ws = open(cookie);
  await once(ws, 'open');
  ws.send(Buffer.alloc(644));
  assert.equal((await once(ws, 'message'))[0].length, 644);
  ws.close();
  await assert.rejects(once(open(cookie), 'open'), /403/);
});

test('upgrade head can contain frames before upstream opens', { timeout: 3000 }, async t => {
  const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(upstream, 'listening');
  const bridge = upstream.address();
  assert.ok(bridge && typeof bridge !== 'string');
  const received: string[] = [];
  upstream.on('connection', socket => socket.on('message', data => {
    received.push(data.toString());
    if (received.length === 2) socket.send('ok');
  }));
  const server = createServer(admitDictation);
  server.on('upgrade', (req, socket) => {
    // Two masked single-byte text frames already read by the HTTP parser.
    const head = Buffer.from([129,129,0,0,0,0,65,129,129,0,0,0,0,66]);
    upgradeDictation(req, socket, head, `http://127.0.0.1:${bridge.port}`);
    socket.resume(); // Model a read already in flight when pause() runs.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/api/rtc/dictation`;
  const res = await fetch(url, { method: 'POST' });
  const cookie = res.headers.get('set-cookie')!.split(';')[0];
  const ws = new WebSocket(url.replace('http:', 'ws:'), { headers: { cookie } });
  t.after(() => { ws.terminate(); server.close(); upstream.close(); });
  await once(ws, 'message');
  assert.deepEqual(received, ['A', 'B']);
});
