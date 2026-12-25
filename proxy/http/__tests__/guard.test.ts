/** The request guard: one bad request must cost one response, never the process. */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import http from 'node:http';
import { guarded } from '../guard.ts';

async function serve(handler: (req: http.IncomingMessage, res: http.ServerResponse) => unknown) {
  const seen: unknown[] = [];
  const server = http.createServer(guarded(handler, (err) => { seen.push(err); }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('a malformed percent escape in an async handler answers 400 and the server keeps serving', async () => {
  const s = await serve(async (req, res) => {
    const id = decodeURIComponent((req.url || '').slice(1));
    res.writeHead(200); res.end(id);
  });
  try {
    const bad = await fetch(`${s.url}/%ZZ`);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'malformed_url' });
    assert.equal(s.seen.length, 1);
    const ok = await fetch(`${s.url}/fine`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'fine');
  } finally { await s.close(); }
});

test('any other rejection answers 500; a synchronous throw is caught too', async () => {
  let n = 0;
  const s = await serve((req, res) => {
    n += 1;
    if (n === 1) return Promise.reject(new Error('boom'));
    if (n === 2) throw new Error('sync boom');
    res.writeHead(204); res.end();
  });
  try {
    assert.equal((await fetch(s.url)).status, 500);
    assert.equal((await fetch(s.url)).status, 500);
    assert.equal((await fetch(s.url)).status, 204);
    assert.equal(s.seen.length, 2);
  } finally { await s.close(); }
});

test('a failure after the headers went out ends that response without a second header', async () => {
  const s = await serve(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.write('partial');
    throw new Error('late');
  });
  try {
    const r = await fetch(s.url);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'partial');
    assert.equal((await fetch(s.url)).status, 200);
  } finally { await s.close(); }
});
