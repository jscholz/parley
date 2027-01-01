/**
 * The stream advertises this process's identity (`hello` control frame,
 * no `id:`) so a page that stays open across a server restart can tell
 * its cursor belongs to a previous life.
 *
 * Why it matters: ids are process-local. After a restart the new ring
 * counts from 1, and once it has passed the page's old cursor a plain
 * `Last-Event-ID` replay serves only the tail of the NEW ring — no
 * `replay_gap`, because the cursor is not beyond the counter — and the
 * envelopes below the cursor are silently skipped.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

const stream = await import('../stream.ts');

const proxy = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/api/parley/stream') return stream.handleParleyStream(req, res);
  res.writeHead(404).end();
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
test.after(async () => { await new Promise<void>((r) => proxy.close(() => r())); });

async function frames(query = '', headers: Record<string, string> = {}) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/parley/stream${query}`, { signal: ac.signal, headers });
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 250;
  while (Date.now() < deadline) {
    const { value } = await Promise.race([
      reader.read(),
      new Promise<{ value: undefined }>((rs) => setTimeout(() => rs({ value: undefined }), 50)),
    ]);
    if (value) buf += dec.decode(value, { stream: true });
  }
  ac.abort();
  return buf.split('\n\n').filter(Boolean).map((raw) => {
    const f: { event: string; data: any; id: string | null } = { event: 'message', data: null, id: null };
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) f.event = line.slice(6).trim();
      else if (line.startsWith('id:')) f.id = line.slice(3).trim();
      else if (line.startsWith('data:')) { try { f.data = JSON.parse(line.slice(5)); } catch { /* keep null */ } }
    }
    return f;
  });
}

const bootOf = (fs: { event: string; data: any }[]) => fs.find((f) => f.event === 'hello')?.data?.boot_id;

test('every subscribe is greeted with this process\'s boot id, without an id: field', async () => {
  stream.__resetForTest();
  const fs = await frames();
  const hello = fs.find((f) => f.event === 'hello');
  assert.ok(hello, 'hello frame missing');
  assert.equal(typeof hello!.data.boot_id, 'string');
  assert.ok(hello!.data.boot_id.length > 8);
  assert.equal(hello!.id, null, 'a control frame must not move the client cursor');
});

test('the boot id is stable within a process and changes on restart', async () => {
  stream.__resetForTest();
  const a1 = bootOf(await frames());
  const a2 = bootOf(await frames());
  assert.equal(a1, a2, 'same process must advertise the same boot id to every subscriber');
  stream.__resetForTest();   // models a process restart: ids restart, new identity
  const b = bootOf(await frames());
  assert.notEqual(a1, b, 'a restarted process must advertise a different boot id');
});

test('restart whose ids overtake the old cursor: no replay_gap — the boot id is the only signal', async () => {
  stream.__resetForTest();
  // The old life: the page saw ids up to 6. The new life has produced 10.
  for (let i = 0; i < 10; i++) stream.pushEnvelope({ type: 'notification', chat_id: 'c', content: `n${i}` });
  const fs = await frames('?last_event_id=6');
  assert.ok(!fs.some((f) => f.event === 'replay_gap'),
    'documents the hole: the server cannot see a cursor from a previous life when ids overtake it');
  const replayed = fs.filter((f) => f.event === 'notification').map((f) => f.data.content);
  assert.deepEqual(replayed, ['n6', 'n7', 'n8', 'n9'], 'n0..n5 are skipped by the cursor (so the client must reconcile on a boot id change)');
  assert.ok(bootOf(fs), 'and the hello frame is what lets the client notice');
});

test('live_only subscribers (audio bridge) get no control frames', async () => {
  stream.__resetForTest();
  const fs = await frames('?live_only=1');
  assert.ok(!fs.some((f) => f.event === 'hello'));
});
