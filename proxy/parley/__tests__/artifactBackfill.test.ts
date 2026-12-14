// The transcript-card backfill (docs/ARTIFACTS.md), end to end against a
// TEMP data home: scripts/backfill-artifact-cards.mjs → the proxy route →
// backfillCaptureArtifacts → the agent's store (stubbed at artifacts.ts's
// one call seam). Pinned: a dry run is the default and writes nothing;
// --apply makes exactly the missing cards, each at its meeting's start;
// a second run makes none; discarded / failed / running / chat-less /
// transcript-less meetings are skipped; --limit and --since narrow it;
// when the store cannot be asked nothing is written.
// Strip-only TS: no enums / parameter properties.
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import * as stream from '../stream.ts';
import { __setArtifactCallerForTests } from '../artifacts.ts';
import {
  initCapture, createCapture, activateCapture, discardCapture, putSegment, stopCapture,
  setCaptureHooks, backfillCaptureArtifacts, handleCaptureBackfill, transcriptFilePath, captureDirPath,
} from '../capture.ts';
import { setDocShelfRootForTests } from '../docShelf.ts';
// @ts-ignore — plain .mjs tool, no types
import { run, parseArgs } from '../../../scripts/backfill-artifact-cards.mjs';

const CHAT = 'a47e0c11-0000-4000-8000-backfillcard';
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 1, 9, 30);          // 2026-11-01 09:30Z

interface Card { id: string; chat: string; started_at: number; title: string }
let dir = '';
let cards = new Map<string, Card>();
let writes: any[] = [];
let lookups = 0;
let storeUp = true;

function fakeStore(): void {
  let n = cards.size;
  __setArtifactCallerForTests(async (p, body: any) => {
    if (!storeUp) throw new Error('agent down');
    if (p === '/v1/artifacts/lookup') {
      lookups += 1;
      const captures: Record<string, unknown> = {};
      for (const id of body.capture_ids || []) {
        const c = cards.get(id);
        if (c) captures[id] = { artifact_id: c.id, chat_id: c.chat, created_at: c.started_at / 1000 };
      }
      return { status: 200, body: { docs: {}, captures } };
    }
    if (p === '/v1/artifacts/capture') {
      writes.push(body);
      const have = cards.get(body.capture_id);
      if (have) return { status: 200, body: { artifact_id: have.id, cause: 'updated', chat_id: have.chat } };
      if (!body.present || !body.chat_id || body.create === false) return { status: 200, body: { artifact_id: null, cause: 'none', chat_id: body.chat_id } };
      const id = `art_${String(++n).padStart(12, '0')}`;
      cards.set(body.capture_id, { id, chat: body.chat_id, started_at: body.started_at, title: body.title });
      return { status: 200, body: { artifact_id: id, cause: 'created', chat_id: body.chat_id } };
    }
    return { status: 404, body: null };
  });
}

async function editManifest(id: string, patch: Record<string, unknown>): Promise<void> {
  const file = path.join(captureDirPath(id), 'manifest.json');
  const m = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...m, ...patch }));
}

/** A finished meeting from before cards existed: recorded with no store
 *  to tell, so it has no card. */
async function meeting(title: string, startedAt: number, opts?: { chat?: string | null; transcript?: boolean; status?: string }): Promise<string> {
  const chat = opts?.chat === undefined ? CHAT : opts.chat;
  const c = await createCapture({ title, ...(chat ? { linkedChat: chat } : {}) });
  await activateCapture(c.id);
  await putSegment(c.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  if (opts?.status !== 'recording') await stopCapture(c.id);
  if (opts?.transcript !== false) await fs.writeFile(transcriptFilePath(c.id), `# ${title}\n\nhello\n`);
  await editManifest(c.id, { started_at: startedAt, ...(opts?.status === 'failed' ? { status: 'failed', failed_reason: 'test' } : {}) });
  return c.id;
}

interface Proxy { url: string; close(): Promise<void> }
async function proxy(): Promise<Proxy> {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, data_home: 'isolated' })); return; }
    if (req.method === 'POST' && req.url === '/api/parley/captures/backfill-artifacts') { void handleCaptureBackfill(req, res); return; }
    res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function tool(p: Proxy, ...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await run(['--proxy', p.url, ...argv], { log: (s: string) => lines.push(s), env: {} });
  return { code, out: lines.join('\n') };
}

beforeEach(async () => {
  cards = new Map(); writes = []; lookups = 0; storeUp = true;
  stream.__resetForTest();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-backfill-test-'));
  process.env.PARLEY_HOME = dir;              // a sandbox data home, as smoke:isolated has
  initCapture({ dir: path.join(dir, 'captures') });
  setDocShelfRootForTests(() => dir);
  setCaptureHooks(null);
  __setArtifactCallerForTests(null);          // meetings are recorded with no store
});

afterEach(async () => {
  __setArtifactCallerForTests(null);
  stream.__resetForTest();
  delete process.env.PARLEY_HOME;
  await fs.rm(dir, { recursive: true, force: true });
});

test('dry run is the default and writes nothing; --apply creates the missing cards at started_at; a second run creates none', async () => {
  const a = await meeting('Pricing review', T0);
  const b = await meeting('Hiring sync', T0 + 2 * DAY);
  const discarded = await meeting('Thrown away', T0 + 3 * DAY);
  await discardCapture(discarded);
  const failed = await meeting('Mic never worked', T0 + 4 * DAY, { status: 'failed' });
  const noChat = await meeting('API capture', T0 + 5 * DAY, { chat: null });
  const noTranscript = await meeting('Never transcribed', T0 + 6 * DAY, { transcript: false });
  const hasCard = await meeting('Recorded after cards', T0 + 8 * DAY);
  const running = await meeting('Still going', T0 + 9 * DAY, { status: 'recording' });
  cards.set(hasCard, { id: 'art_00000000have', chat: CHAT, started_at: T0 + 8 * DAY, title: 'Recorded after cards' });
  fakeStore();
  const p = await proxy();
  try {
    const dry = await tool(p);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /mode: +DRY RUN — nothing is written/);
    assert.match(dry.out, new RegExp(`proxy: +${p.url}`));
    assert.match(dry.out, /data home: isolated \(a sandbox\)/);
    assert.ok(dry.out.includes(path.join(dir, 'captures')), 'names the captures directory');
    assert.match(dry.out, new RegExp(`would create +2026-11-01 09:30Z {2}Pricing review .*\\[${a}\\]`));
    assert.match(dry.out, new RegExp(`would create .*\\[${b}\\]`));
    assert.match(dry.out, new RegExp(`has a card .*\\[${hasCard}\\] {2}art_00000000have`));
    assert.match(dry.out, new RegExp(`skipped: discarded .*\\[${discarded}\\]`));
    assert.match(dry.out, new RegExp(`skipped: failed .*\\[${failed}\\]`));
    assert.match(dry.out, new RegExp(`skipped: no chat .*\\[${noChat}\\]`));
    assert.match(dry.out, new RegExp(`skipped: no transcript .*\\[${noTranscript}\\]`));
    assert.match(dry.out, new RegExp(`skipped: in progress .*\\[${running}\\]`));
    assert.match(dry.out, /summary: 8 meetings · 2 would be created · 1 already have a card · 5 skipped \(.*\) · dry run, nothing written$/);
    assert.deepEqual(writes, [], 'a dry run asks the store only to look');
    assert.equal(cards.size, 1);
    if (process.env.BACKFILL_SAMPLE) console.log(`\n--- sample dry run ---\n${dry.out}\n--- end ---`);

    const applied = await tool(p, '--apply');
    assert.equal(applied.code, 0);
    assert.match(applied.out, /mode: +APPLY/);
    assert.match(applied.out, /summary: 8 meetings · 2 created · 1 already have a card · 5 skipped/);
    assert.deepEqual(writes.map((w) => w.capture_id).sort(), [a, b].sort(), 'only the two missing ones are written');
    for (const w of writes) {
      assert.equal(w.present, true);
      assert.equal(w.create, true);
      assert.equal(w.chat_id, CHAT);
      assert.equal(w.live, false);
      assert.equal(w.path, transcriptFilePath(w.capture_id));
    }
    assert.equal(cards.get(a)!.started_at, T0, 'placed at the time the meeting started');
    assert.equal(cards.get(b)!.started_at, T0 + 2 * DAY);
    assert.deepEqual([...cards.keys()].sort(), [a, b, hasCard].sort(), 'nothing for discarded / failed / running / chat-less / transcript-less');

    writes = [];
    const again = await tool(p, '--apply');
    assert.equal(again.code, 0);
    assert.match(again.out, /summary: 8 meetings · 0 created · 3 already have a card · 5 skipped/);
    assert.deepEqual(writes, [], 'idempotent: the second run does not even re-state an existing card');
    assert.equal(cards.size, 3);
  } finally { await p.close(); }
});

test('--limit caps the cards made per run and --since leaves earlier meetings alone', async () => {
  const old = await meeting('October', T0 - 10 * DAY);
  const m1 = await meeting('Nov 1', T0);
  const m2 = await meeting('Nov 2', T0 + DAY);
  const m3 = await meeting('Nov 3', T0 + 2 * DAY);
  fakeStore();
  const p = await proxy();
  try {
    const dry = await tool(p, '--since', '2026-11-01', '--limit', '2');
    assert.match(dry.out, /summary: 4 meetings · 2 would be created · 0 already have a card · 2 skipped \(1 limit, 1 before since\)/);
    assert.match(dry.out, new RegExp(`skipped: before since .*\\[${old}\\]`));

    await tool(p, '--apply', '--since', '2026-11-01', '--limit', '2');
    assert.deepEqual([...cards.keys()].sort(), [m2, m3].sort(), 'newest first, two of three');
    // The next run picks up where the limit stopped.
    const next = await tool(p, '--apply', '--since', '2026-11-01', '--limit', '2');
    assert.match(next.out, /1 created · 2 already have a card/);
    assert.deepEqual([...cards.keys()].sort(), [m1, m2, m3].sort());
    assert.equal(cards.has(old), false);
  } finally { await p.close(); }
});

test('when the agent cannot be asked nothing is written and the tool says so', async () => {
  await meeting('Pricing review', T0);
  fakeStore();
  storeUp = false;
  const p = await proxy();
  try {
    const r = await tool(p, '--apply');
    assert.equal(r.code, 1);
    assert.match(r.out, /NOT ASKED/);
    assert.match(r.out, /0 created .* 1 NOT ASKED \(the agent did not answer/);
    assert.deepEqual(writes, []);
    assert.equal(cards.size, 0);
  } finally { await p.close(); }
});

test('the route is a dry run unless apply is exactly true, and is for a local caller only', async () => {
  await meeting('Pricing review', T0);
  fakeStore();
  const p = await proxy();
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(`${p.url}/api/parley/captures/backfill-artifacts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() as any };
  };
  try {
    const empty = await post({});
    assert.equal(empty.status, 200);
    assert.equal(empty.body.dry_run, true);
    assert.equal(empty.body.data_home, 'isolated');
    assert.equal(empty.body.summary.would_create, 1);
    assert.equal((await post({ apply: 'yes' })).status, 400);
    assert.equal((await post({ apply: 1 })).status, 400);
    assert.equal((await post({ aply: true })).status, 400, 'a misspelt field is not silently a dry run');
    assert.equal((await post({ limit: -1 })).status, 400);
    assert.equal((await post({ apply: true }, { 'X-Forwarded-For': '100.64.0.7' })).status, 403, 'not through tailscale serve / a reverse proxy');
    assert.deepEqual(writes, []);
    const applied = await post({ apply: true });
    assert.equal(applied.body.dry_run, false);
    assert.equal(applied.body.summary.created, 1);
    assert.equal(writes.length, 1);
  } finally { await p.close(); }
});

test('the tool refuses bad arguments and a proxy that is not there, having done nothing', async () => {
  assert.equal(parseArgs([]).apply, false, 'no flags = dry run');
  assert.throws(() => parseArgs(['--apply', '--dry-run']));
  assert.throws(() => parseArgs(['--limit', 'many']));
  assert.throws(() => parseArgs(['--since', 'whenever']));
  assert.throws(() => parseArgs(['--aply']));
  const lines: string[] = [];
  const code = await run(['--proxy', 'http://127.0.0.1:1', '--apply'], { log: (s: string) => lines.push(s), env: {} });
  assert.equal(code, 2);
  assert.match(lines.join('\n'), /no Parley proxy answering at http:\/\/127\.0\.0\.1:1/);
});

test('backfillCaptureArtifacts without options still re-states every linked meeting', async () => {
  const a = await meeting('Pricing review', T0, { transcript: false });
  fakeStore();
  assert.deepEqual(await backfillCaptureArtifacts(), [{ id: a, cause: 'created', artifact_id: 'art_000000000001' }]);
  assert.equal((await backfillCaptureArtifacts())[0].cause, 'updated');
  assert.equal(lookups, 0);
});
