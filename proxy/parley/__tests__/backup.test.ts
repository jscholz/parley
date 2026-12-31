// Backups routes (proxy/parley/backup.ts): a thin door to the box's backup tool.
// A stand-in tool records its argv and stdin, so these tests pin what crosses
// the door: secrets only on stdin, the recovery key only behind the explicit
// header, busy → 409, no tool → 404, the download streams with a plain name.
// Strip-only TS: no enums / parameter properties.
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { routeBackup, setBackupCommandForTests } from '../backup.ts';

let dir = '';
let server: http.Server;
let base = '';

const FAKE_TOOL = `
const fs = require('fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ args, input }) + '\\n');
  const mode = fs.existsSync(dir + '/mode') ? fs.readFileSync(dir + '/mode', 'utf8').trim() : '';
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  switch (args[0]) {
    case 'status': out({ available: true, last_success_at: null, recovery_key: { acknowledged: false } }); break;
    case 'run': out(mode === 'busy' ? { ok: false, busy: true } : { ok: true, started: true }); break;
    case 'key': out(args[1] === 'show' ? { key: 'ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567' } : { ok: true, acknowledged: true }); break;
    case 'dest-add': {
      const b = JSON.parse(input || '{}');
      if (b.bucket === 'missing') { out({ ok: false, error: 'the bucket does not exist (create it first)' }); process.exit(3); }
      out({ ok: true, destination: { id: 'abc123', kind: b.kind, label: b.bucket }, note: 'ready' }); break;
    }
    case 'dest-remove': out({ ok: true }); break;
    case 'export':
      if (mode === 'busy') { process.stderr.write('a backup is running\\n'); process.exit(75); }
      if (mode === 'fail-midway') {
        // Part of the archive, then an I/O error: the exit code says it failed.
        process.stdout.write(Buffer.alloc(200000, 7), () => setTimeout(() => process.exit(1), 50));
        break;
      }
      process.stdout.write(Buffer.alloc(4096, 7)); break;
    default: process.exit(1);
  }
});
`;

async function req(method: string, p: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const r = await fetch(base + p, { method, body, headers });
  return { status: r.status, headers: Object.fromEntries(r.headers) as any, body: Buffer.from(await r.arrayBuffer()) };
}

async function calls(): Promise<Array<{ args: string[]; input: string }>> {
  const raw = await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-backup-'));
  await fs.writeFile(path.join(dir, 'tool.cjs'), FAKE_TOOL);
  process.env.FAKE_DIR = dir;
  setBackupCommandForTests([process.execPath, path.join(dir, 'tool.cjs')]);
  server = http.createServer((rq, rs) => { if (!routeBackup(rq, rs)) { rs.writeHead(404); rs.end(); } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => {
  setBackupCommandForTests(null);
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(dir, { recursive: true, force: true });
});

test('status passes the tool\'s JSON through, never cached', async () => {
  const r = await req('GET', '/api/parley/backup');
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body.toString()).available, true);
  assert.equal(r.headers['cache-control'], 'no-store');
});

test('the recovery key needs the explicit header, and only then is returned', async () => {
  const bare = await req('POST', '/api/parley/backup/recovery-key', '{}');
  assert.equal(bare.status, 400);
  assert.ok(!bare.body.toString().includes('ABCDE'));
  const ok = await req('POST', '/api/parley/backup/recovery-key', '{}', { 'x-parley-intent': 'show-recovery-key' });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body.toString()).key, 'ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567');
  assert.equal(ok.headers['cache-control'], 'no-store');
  const saved = await req('POST', '/api/parley/backup/recovery-key/saved', '{}');
  assert.equal(saved.status, 200);
});

test('a destination\'s credentials reach the tool on stdin, never on its command line', async () => {
  const secret = 'wJalrXUtnFEMI-K7MDENG-bPxRfiCYEXAMPLEKEY';
  const r = await req('POST', '/api/parley/backup/destinations',
    JSON.stringify({ kind: 's3', endpoint: 'https://s3.example.com', bucket: 'b1', access_key_id: 'AKIAEXAMPLE', secret_access_key: secret }),
    { 'content-type': 'application/json' });
  assert.equal(r.status, 200);
  assert.ok(!r.body.toString().includes(secret), 'the response carries no secret');
  const add = (await calls()).find((c) => c.args[0] === 'dest-add')!;
  assert.deepEqual(add.args, ['dest-add']);
  assert.equal(JSON.parse(add.input).secret_access_key, secret);
  const bad = await req('POST', '/api/parley/backup/destinations', JSON.stringify({ kind: 's3', bucket: 'missing' }));
  assert.equal(bad.status, 400);
  assert.match(JSON.parse(bad.body.toString()).message, /bucket does not exist/);
  assert.equal((await req('POST', '/api/parley/backup/destinations', '{"nokind":1}')).status, 400);
  assert.equal((await req('DELETE', '/api/parley/backup/destinations/..%2Fx')).status, 400);
  assert.equal((await req('DELETE', '/api/parley/backup/destinations/abc123')).status, 200);
});

test('an rclone sign-in (a pasted multi-line block) crosses only on stdin, never in a reply', async () => {
  const token = '{"access_token":"ya29.TEST-only","refresh_token":"1//TEST-refresh-only","token_type":"Bearer"}';
  const config = `Paste the following into your remote machine --->\n${token}\n<---End paste\n`;
  const r = await req('POST', '/api/parley/backup/destinations',
    JSON.stringify({ kind: 'rclone', remote: 'gdrive', path: 'parley-box-backup', config }), { 'content-type': 'application/json' });
  assert.equal(r.status, 200);
  assert.ok(!r.body.toString().includes('TEST-refresh-only'), 'the response carries no sign-in');
  const add = (await calls()).filter((c) => c.args[0] === 'dest-add').pop()!;
  assert.deepEqual(add.args, ['dest-add'], 'nothing on the command line');
  assert.equal(JSON.parse(add.input).config, config, 'the block arrives intact, newlines included');
});

test('Back up now: 202, or 409 while a run holds the lock', async () => {
  assert.equal((await req('POST', '/api/parley/backup/run', '{}')).status, 202);
  await fs.writeFile(path.join(dir, 'mode'), 'busy');
  try {
    assert.equal((await req('POST', '/api/parley/backup/run', '{}')).status, 409);
    const dl = await req('GET', await ticketUrl());
    assert.equal(dl.status, 409, 'no download while a run changes the repository');
  } finally { await fs.rm(path.join(dir, 'mode')); }
  const run = (await calls()).filter((c) => c.args[0] === 'run').pop()!;
  assert.deepEqual(run.args, ['run', '--reason', 'manual', '--detach']);
});

async function ticketUrl(headers: Record<string, string> = {}): Promise<string> {
  const t = await req('POST', '/api/parley/backup/download-ticket', undefined, { 'x-parley-intent': 'download-backup', ...headers });
  assert.equal(t.status, 200, t.body.toString());
  assert.equal(t.headers['cache-control'], 'no-store');
  return JSON.parse(t.body.toString()).url;
}

test('Download backup streams the tool\'s tar under a plain dated name', async () => {
  const r = await req('GET', await ticketUrl());
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/x-tar');
  assert.match(String(r.headers['content-disposition']), /^attachment; filename="parley-backup-\d{4}-\d{2}-\d{2}\.tar"$/);
  assert.equal(r.body.length, 4096);
});

test('no backup tool (not a Parley box): every route is a 404', async () => {
  setBackupCommandForTests(null);
  const prev = process.env.PARLEY_BACKUP_CMD;
  delete process.env.PARLEY_BACKUP_CMD;
  try {
    assert.equal((await req('GET', '/api/parley/backup')).status, 404);
    assert.equal((await req('POST', '/api/parley/backup/recovery-key', '{}', { 'x-parley-intent': 'show-recovery-key' })).status, 404);
  } finally {
    if (prev !== undefined) process.env.PARLEY_BACKUP_CMD = prev;
    setBackupCommandForTests([process.execPath, path.join(dir, 'tool.cjs')]);
  }
});

test('the download needs a one-use ticket asked for with the intent header (review finding 2)', async () => {
  assert.equal((await req('GET', '/api/parley/backup/download')).status, 403, 'no ticket');
  assert.equal((await req('GET', '/api/parley/backup/download?ticket=guessed')).status, 403, 'a made-up ticket');
  assert.equal((await req('POST', '/api/parley/backup/download-ticket')).status, 400, 'no intent header');
  const url = await ticketUrl();
  assert.equal((await req('GET', url)).status, 200);
  assert.equal((await req('GET', url)).status, 403, 'a ticket works once');
});

test('recovery key and download refuse a request from another site, even with the header', async () => {
  const evil = { origin: 'https://evil.example' };
  const key = await req('POST', '/api/parley/backup/recovery-key', undefined, { 'x-parley-intent': 'show-recovery-key', ...evil });
  assert.equal(key.status, 403);
  assert.ok(!key.body.toString().includes('ABCDE'));
  assert.equal((await req('POST', '/api/parley/backup/download-ticket', undefined, { 'x-parley-intent': 'download-backup', ...evil })).status, 403);
  const cross = await req('POST', '/api/parley/backup/recovery-key', undefined, { 'x-parley-intent': 'show-recovery-key', 'sec-fetch-site': 'cross-site' });
  assert.equal(cross.status, 403, 'Sec-Fetch-Site cross-site');
  // A foreign scheme's origin is refused too.
  assert.equal((await req('POST', '/api/parley/backup/recovery-key', undefined, { 'x-parley-intent': 'show-recovery-key', origin: 'capacitor://localhost' })).status, 403);
  // The page itself: Origin = the host it was served from.
  const host = new URL(base).host;
  const own = await req('POST', '/api/parley/backup/recovery-key', undefined, { 'x-parley-intent': 'show-recovery-key', origin: `http://${host}`, 'sec-fetch-site': 'same-origin' });
  assert.equal(own.status, 200);
  assert.equal(own.headers['cache-control'], 'no-store');
  const url = await ticketUrl({ origin: `http://${host}` });
  const dl = await req('GET', url, undefined, { 'sec-fetch-site': 'same-origin' });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers['cache-control'], 'no-store');
});

test('an export that fails part-way never ends as a complete download (review finding 8)', async () => {
  await fs.writeFile(path.join(dir, 'mode'), 'fail-midway');
  try {
    const url = await ticketUrl();
    // A raw HTTP read: the status line arrives, then the connection is cut
    // without the terminating chunk — a client sees an error, not a finished file.
    const outcome = await new Promise<{ status: number; bytes: number; complete: boolean; error: string }>((resolve) => {
      const r = http.get(base + url, (res) => {
        let bytes = 0;
        res.on('data', (d) => { bytes += d.length; });
        res.on('end', () => resolve({ status: res.statusCode || 0, bytes, complete: res.complete, error: '' }));
        res.on('error', (e) => resolve({ status: res.statusCode || 0, bytes, complete: res.complete, error: e.message }));
        res.on('aborted', () => resolve({ status: res.statusCode || 0, bytes, complete: false, error: 'aborted' }));
      });
      r.on('error', (e) => resolve({ status: 0, bytes: 0, complete: false, error: e.message }));
    });
    assert.equal(outcome.status, 200, 'the stream had started');
    assert.ok(outcome.bytes > 0, 'part of the archive arrived');
    assert.equal(outcome.complete, false, `the response must not complete normally: ${JSON.stringify(outcome)}`);
    // fetch, like a browser, rejects the body.
    const url2 = await ticketUrl();
    const r = await fetch(base + url2);
    await assert.rejects(r.arrayBuffer());
  } finally { await fs.rm(path.join(dir, 'mode')); }
});
