// Inline artifact cards — the proxy half (docs/ARTIFACTS.md). The agent's
// message store is stubbed at artifacts.ts's one call seam; what is pinned
// here is what the proxy asks it, and what clients are then told:
//   - a doc_show goes out carrying its card (artifact_id / artifact_new),
//     in order, and goes out anyway when the store cannot be asked;
//   - a meeting's lifecycle steps keep its one card in step, and the start
//     of a recording is announced on capture_changed with the real chat id;
//   - shelf, cached doc and capture rows carry the jump-back id;
//   - the messages allow-list passes `artifact` and nothing unknown;
//   - none of it is push-eligible.
// Strip-only TS: no enums / parameter properties.
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

process.env.PARLEY_PUSH_OWNED_BY_PLUGIN = 'true';

import * as stream from '../stream.ts';
import {
  __setArtifactCallerForTests, artifactsReachable, clientChatId, lookupArtifacts, recordDocShown,
} from '../artifacts.ts';
import { shapeHistoryItem } from '../history.ts';
import {
  cacheDocShow, docCacheWritesSettled, docIdFor, handleDocGet, handleShelfGet, readCachedDoc, setDocShelfRootForTests,
  updateShelf, withArtifactRefs,
} from '../docShelf.ts';
import {
  initCapture, createCapture, activateCapture, abortStartCapture, discardCapture, restoreCapture,
  patchCapture, putFrame, putSegment, stopCapture, setCaptureHooks, captureArtifactState, backfillCaptureArtifacts,
  handleCaptureList, handleCaptureGet, transcriptFilePath, type CaptureManifest,
} from '../capture.ts';
import { readCaptureAudit } from '../captureAudit.ts';
import { isPushEligible } from '../notifications/dispatch.ts';

const CHAT = 'a47e0c11-0000-4000-8000-artifactrows';
const OTHER = 'b58f1d22-0000-4000-8000-artifactrows';

interface Call { path: string; body: any }
let calls: Call[] = [];
let dir = '';

/** A stand-in for the plugin's three routes with just enough memory to
 *  answer like it: one card per capture, one per (chat, doc). */
function fakeStore(opts?: { delayMs?: number; fail?: boolean; status?: number }) {
  const byCapture = new Map<string, { id: string; chat: string; removed: boolean }>();
  const byDoc = new Map<string, { id: string; chat: string }>();
  let n = 0;
  const mint = () => `art_${String(++n).padStart(12, '0')}`;
  __setArtifactCallerForTests(async (p, body: any) => {
    calls.push({ path: p, body });
    if (opts?.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts?.fail) throw new Error('agent down');
    if (opts?.status) return { status: opts.status, body: { error: 'nope' } };
    if (p === '/v1/artifacts/show') {
      if (body.capture_id) {
        const c = byCapture.get(body.capture_id);
        if (c) return { status: 200, body: { artifact_id: c.removed ? null : c.id, created: false, cause: 'updated', chat_id: c.chat } };
        const id = mint();
        byCapture.set(body.capture_id, { id, chat: body.chat_id, removed: false });
        return { status: 200, body: { artifact_id: id, created: true, cause: 'created', chat_id: body.chat_id } };
      }
      const key = `${body.chat_id}|${body.doc_id}`;
      const d = byDoc.get(key);
      if (d) return { status: 200, body: { artifact_id: d.id, created: false, cause: 'updated', chat_id: d.chat } };
      const id = mint();
      byDoc.set(key, { id, chat: body.chat_id });
      return { status: 200, body: { artifact_id: id, created: true, cause: 'created', chat_id: body.chat_id } };
    }
    if (p === '/v1/artifacts/capture') {
      // The store returns bare chat IDs even when given a client ID.
      body = { ...body, chat_id: body.chat_id?.replace(/^parley:/, '') ?? null };
      const c = byCapture.get(body.capture_id);
      if (!body.present || !body.chat_id) {
        if (!c || c.removed) return { status: 200, body: { artifact_id: c ? c.id : null, cause: 'none', chat_id: c ? c.chat : null } };
        c.removed = true;
        if (body.purge) byCapture.delete(body.capture_id);
        return { status: 200, body: { artifact_id: c.id, cause: 'removed', chat_id: c.chat } };
      }
      if (!c) {
        if (body.create === false) return { status: 200, body: { artifact_id: null, cause: 'none', chat_id: body.chat_id } };
        const id = mint();
        byCapture.set(body.capture_id, { id, chat: body.chat_id, removed: false });
        return { status: 200, body: { artifact_id: id, cause: 'created', chat_id: body.chat_id } };
      }
      const previous = c.chat;
      const cause = c.removed ? 'restored' : (previous !== body.chat_id ? 'moved' : 'updated');
      c.removed = false;
      c.chat = body.chat_id;
      return { status: 200, body: { artifact_id: c.id, cause, chat_id: c.chat, ...(cause === 'moved' ? { previous_chat_id: previous } : {}) } };
    }
    if (p === '/v1/artifacts/lookup') {
      const docs: Record<string, unknown> = {};
      const captures: Record<string, unknown> = {};
      for (const id of body.doc_ids || []) {
        for (const [key, d] of byDoc) if (key.endsWith(`|${id}`)) docs[id] = { artifact_id: d.id, chat_id: d.chat, created_at: 1 };
      }
      for (const id of body.capture_ids || []) {
        const c = byCapture.get(id);
        if (c && !c.removed) captures[id] = { artifact_id: c.id, chat_id: c.chat, created_at: 1 };
      }
      return { status: 200, body: { docs, captures } };
    }
    return { status: 404, body: null };
  });
}

/** One SSE subscriber; `until` resolves with every envelope seen once the
 *  predicate holds (or the deadline passes). */
async function tap() {
  const server = http.createServer((req, res) => stream.handleParleyStream(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const ac = new AbortController();
  const resp = await fetch(`http://127.0.0.1:${port}/api/parley/stream?live_only=1`, { signal: ac.signal });
  const reader = resp.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let pending: ReturnType<typeof reader.read> | null = null;
  await new Promise((r) => setTimeout(r, 30));
  const parse = (): any[] => buf.split('\n\n')
    .map((frame) => frame.split('\n').find((l) => l.startsWith('data: ')))
    .filter((l): l is string => !!l)
    .map((l) => { try { return JSON.parse(l.slice(6)); } catch { return null; } })
    .filter((e) => e && typeof e.type === 'string');
  return {
    async until(pred: (envs: any[]) => boolean, ms = 1500): Promise<any[]> {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline && !pred(parse())) {
        // ONE outstanding read at a time: a read abandoned to the timer
        // would swallow the chunk it eventually resolves with.
        pending ??= reader.read();
        const next = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 40))]);
        if (next) {
          pending = null;
          if (next.value) buf += dec.decode(next.value, { stream: true });
        }
      }
      return parse();
    },
    async close() {
      ac.abort();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function settle(pred: () => boolean, ms = 1500): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !pred()) await new Promise((r) => setTimeout(r, 10));
}

function fakeRes() {
  const out: { status: number; body: any } = { status: 0, body: null };
  const res: any = {
    writeHead(s: number) { out.status = s; },
    end(b: string) { out.body = JSON.parse(b); },
  };
  return { res, out };
}

beforeEach(async () => {
  calls = [];
  stream.__resetForTest();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-artifacts-test-'));
  initCapture({ dir: path.join(dir, 'captures') });
  setDocShelfRootForTests(() => dir);
  setCaptureHooks(null);
});

afterEach(async () => {
  await stream.docShowsSettled();
  await readCaptureAudit();
  await docCacheWritesSettled();
  __setArtifactCallerForTests(null);
  setCaptureHooks(null);
  stream.__resetForTest();
  await fs.rm(dir, { recursive: true, force: true });
});

// ── messages allow-list ────────────────────────────────────────────────

test('history: a card row passes with its artifact, field by field', () => {
  const row = shapeHistoryItem({
    id: 1797000010000, role: 'notification', content: '📄 **Q3 plan**', created_at: 1797000010,
    parley_id: 'art_00aa11bb22cc33dd', kind: 'artifact',
    artifact: { doc_id: '9c1f02ab', title: 'Q3 plan', format: 'markdown', path: '/w/q3-plan.md', secret: 'x', live: 'yes' },
  });
  assert.deepEqual(row, {
    id: 1797000010000, role: 'notification', content: '📄 **Q3 plan**', timestamp: 1797000010,
    parley_id: 'art_00aa11bb22cc33dd', kind: 'artifact',
    artifact: { doc_id: '9c1f02ab', title: 'Q3 plan', format: 'markdown', path: '/w/q3-plan.md' },
  });
  const meeting = shapeHistoryItem({
    id: 2, role: 'notification', content: 'x', created_at: 2, parley_id: 'art_1', kind: 'artifact',
    artifact: { doc_id: 'cafe0001', title: 'Standup', format: 'markdown', source: 'capture', capture_id: 'cap_1', live: true },
  });
  assert.deepEqual(meeting.artifact, {
    doc_id: 'cafe0001', title: 'Standup', format: 'markdown', source: 'capture', capture_id: 'cap_1', live: true,
  });
});

test('history: artifact on any other row, or a malformed one, is dropped', () => {
  const art = { doc_id: 'x', title: 'T', format: 'text' };
  assert.equal('artifact' in shapeHistoryItem({ id: 1, role: 'assistant', content: 'a', created_at: 1, kind: 'cron', artifact: art }), false);
  assert.equal('artifact' in shapeHistoryItem({ id: 1, role: 'assistant', content: 'a', created_at: 1, artifact: art }), false);
  assert.equal('artifact' in shapeHistoryItem({ id: 1, role: 'notification', content: 'a', created_at: 1, kind: 'artifact', artifact: { title: 'no doc id' } }), false);
  assert.equal('artifact' in shapeHistoryItem({ id: 1, role: 'notification', content: 'a', created_at: 1, kind: 'artifact' }), false);
});

// ── doc_show ───────────────────────────────────────────────────────────

test('doc_show: the envelope goes out with its card, and a repeat says "existing"', async () => {
  fakeStore();
  const t = await tap();
  const env = { type: 'doc_show', chat_id: CHAT, title: 'Q3 plan', content: '# Q3', format: 'markdown', path: '/w/q3-plan.md', doc_id: 'tool-says', displayed_at: 1797000010000 };
  stream.pushEnvelope(env as any);
  stream.pushEnvelope({ ...env, title: 'Q3 plan v2', displayed_at: 1797000040000 } as any);
  const seen = (await t.until((e) => e.filter((x) => x.type === 'doc_show').length >= 2)).filter((x) => x.type === 'doc_show');
  await t.close();

  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { ...env, artifact_id: 'art_000000000001', artifact_new: true });
  assert.equal(seen[1].artifact_id, 'art_000000000001');
  assert.equal(seen[1].artifact_new, false);
  assert.equal(seen[1].title, 'Q3 plan v2');
  // What the store was told: the SHELF's id for the document (djb2 of the
  // path), not whatever the producer put in doc_id; no content.
  assert.deepEqual(calls[0], {
    path: '/v1/artifacts/show',
    body: { chat_id: CHAT, doc_id: docIdFor('/w/q3-plan.md', 'Q3 plan'), title: 'Q3 plan', format: 'markdown', path: '/w/q3-plan.md', displayed_at: 1797000010000 },
  });
  assert.equal(env.hasOwnProperty('artifact_id'), false, 'the producer\'s object is not mutated');
  // The content cache remembers the card of the showing it holds.
  await docCacheWritesSettled();
  const cached = await readCachedDoc(docIdFor('/w/q3-plan.md', 'Q3 plan'));
  assert.equal(cached?.title, 'Q3 plan v2');
  assert.equal(cached?.artifact_id, 'art_000000000001');
  assert.equal(cached?.artifact_chat_id, CHAT);
});

test('doc_show: order is kept per chat even when the store is slow', async () => {
  fakeStore({ delayMs: 40 });
  const t = await tap();
  for (const n of [1, 2, 3]) {
    stream.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: `Doc ${n}`, content: `${n}`, path: `/w/${n}.md` } as any);
  }
  const seen = (await t.until((e) => e.filter((x) => x.type === 'doc_show').length >= 3)).filter((x) => x.type === 'doc_show');
  await t.close();
  assert.deepEqual(seen.map((e) => e.title), ['Doc 1', 'Doc 2', 'Doc 3']);
  assert.ok(seen.every((e) => e.artifact_new === true && /^art_/.test(e.artifact_id)));
});

for (const [name, opts] of [
  ['the store throws', { fail: true }],
  ['the store answers 500', { status: 500 }],
  ['the agent has no such route (404)', { status: 404 }],
] as const) {
  test(`doc_show: still delivered, without a card, when ${name}`, async () => {
    fakeStore(opts as any);
    const t = await tap();
    const env = { type: 'doc_show', chat_id: CHAT, title: 'Q3 plan', content: '# Q3', path: '/w/q3-plan.md' };
    stream.pushEnvelope(env as any);
    const seen = (await t.until((e) => e.some((x) => x.type === 'doc_show'))).filter((x) => x.type === 'doc_show');
    await t.close();
    assert.deepEqual(seen, [env]);
  });
}

test('doc_show: a 404 stops the asking (no call per document against an old agent)', async () => {
  fakeStore({ status: 404 });
  assert.equal(await recordDocShown({ chat_id: CHAT, title: 'A' }, 'aaaa'), null);
  assert.equal(calls.length, 1);
  // The override keeps the seam "reachable" for the test; what matters is
  // that the real path consults the back-off — exercised without one:
  __setArtifactCallerForTests(null);
  assert.equal(artifactsReachable(), false, 'no upstream configured → nobody to ask');
  assert.equal(await recordDocShown({ chat_id: CHAT, title: 'A' }, 'aaaa'), null);
  assert.deepEqual(await lookupArtifacts({ docIds: ['aaaa'] }), null);
});

test('doc_show: with no agent to ask, fan-out stays synchronous and unchanged', async () => {
  __setArtifactCallerForTests(null);
  const t = await tap();
  const env = { type: 'doc_show', chat_id: CHAT, title: 'Q3 plan', content: '# Q3', path: '/w/q3-plan.md' };
  stream.pushEnvelope(env as any);
  stream.pushEnvelope({ type: 'unread_changed', chat_id: CHAT } as any);
  const seen = await t.until((e) => e.length >= 2);
  await t.close();
  assert.deepEqual(seen.map((e) => e.type), ['doc_show', 'unread_changed']);
  assert.deepEqual(seen[0], env);
});

test('a card is never push-eligible: neither the doc_show nor the capture notice', () => {
  assert.equal(isPushEligible({ type: 'doc_show', chat_id: CHAT, artifact_id: 'art_1', artifact_new: true }), false);
  assert.equal(isPushEligible({ type: 'capture_changed', kind: 'artifact', chat_id: CHAT, artifact_id: 'art_1' }), false);
});

// ── meetings ───────────────────────────────────────────────────────────

const captureCalls = () => calls.filter((c) => c.path === '/v1/artifacts/capture');
const artifactNotices = (envs: any[]) => envs.filter((e) => e.type === 'capture_changed' && e.kind === 'artifact');

test('a pathless call sends both card events to the open client chat', async () => {
  fakeStore();
  const t = await tap();
  const chat = `parley:${CHAT}`;
  const m = await createCapture({ kind: 'live-call', linkedChat: chat });
  await activateCapture(m.id);
  await putFrame(m.id, 500, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500), Buffer.from([0xff, 0xd9])]));
  const done = await stopCapture(m.id);
  const events = await t.until((e) => artifactNotices(e).length >= 2);
  await t.close();

  assert.ok(captureCalls().every(c => !('path' in c.body)));
  assert.ok(!events.some(e => e.type === 'doc_show'));
  const seen = artifactNotices(events);
  assert.deepEqual(seen.map(e => [e.chat_id, e.artifact_cause, e.capture.kind, e.capture.status]), [
    [chat, 'created', 'live-call', 'recording'],
    [chat, 'updated', 'live-call', 'complete'],
  ]);
  assert.equal(seen[1].artifact_id, seen[0].artifact_id);
  assert.equal(seen[1].capture.frame_count, 1);
  assert.equal(seen[1].capture.duration_ms, done.ended_at! - m.started_at);
});

test('meeting: nothing before activation; activation makes the one card and says so in the real chat', async () => {
  fakeStore();
  const t = await tap();
  const m = await createCapture({ title: 'Pricing review', linkedChat: CHAT });
  await settle(() => false, 40);
  assert.deepEqual(captureCalls(), [], 'a pending capture has no card');

  await activateCapture(m.id);
  await activateCapture(m.id);            // retry after a lost ack: no second step
  const seen = artifactNotices(await t.until((e) => artifactNotices(e).length >= 1));
  await t.close();

  assert.equal(captureCalls().length, 1);
  assert.deepEqual(captureCalls()[0].body, {
    capture_id: m.id, chat_id: CHAT, present: true, create: true,
    title: 'Pricing review', live: true,
    doc_id: docIdFor(transcriptFilePath(m.id), 'Pricing review'),
    path: transcriptFilePath(m.id), format: 'markdown', started_at: m.started_at,
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].chat_id, `parley:${CHAT}`);
  assert.equal(seen[0].artifact_id, 'art_000000000001');
  assert.equal(seen[0].artifact_cause, 'created');
  assert.equal(seen[0].capture.id, m.id);
  assert.equal(seen[0].capture.artifact_id, 'art_000000000001');
  assert.equal(seen[0].capture.status, 'recording');
});

test('meeting: a legacy client\'s first segment is the activation', async () => {
  fakeStore();
  const m = await createCapture({ linkedChat: CHAT });
  await putSegment(m.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await settle(() => captureCalls().length >= 1);
  assert.equal(captureCalls()[0].body.create, true);
  assert.equal(captureCalls()[0].body.live, true);
});

test('meeting: no linked chat, no card', async () => {
  fakeStore();
  const m = await createCapture({ title: 'Bare API capture' });
  await activateCapture(m.id);
  await putSegment(m.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await stopCapture(m.id);
  await settle(() => false, 60);
  assert.deepEqual(captureCalls(), [], 'the store is not even asked');
  // Linking a chat afterwards is what gives it one — at the meeting's start.
  await patchCapture(m.id, { linkedChat: CHAT });
  await settle(() => captureCalls().length >= 1);
  assert.deepEqual(captureCalls().map((c) => [c.body.present, c.body.create, c.body.chat_id, c.body.started_at]),
    [[true, true, CHAT, m.started_at]]);
  // …and taking the chat away withdraws it.
  await patchCapture(m.id, { linkedChat: null });
  await settle(() => captureCalls().length >= 2);
  assert.deepEqual(captureCalls()[1].body, { capture_id: m.id, chat_id: null, present: false });
});

test('meeting: the transcript pushes carry the same card; stop ends "live"', async () => {
  fakeStore();
  const t = await tap();
  const m = await createCapture({ title: 'Pricing review', linkedChat: CHAT });
  await activateCapture(m.id);
  await settle(() => captureCalls().length >= 1);
  const push = (title: string, live: boolean) => stream.pushEnvelope({
    type: 'doc_show', chat_id: CHAT, title, content: '…', format: 'markdown', path: transcriptFilePath(m.id),
    displayed_at: Date.now(), source: 'capture', capture_id: m.id, live, started_at: m.started_at,
  } as any);
  push('Pricing review (live)', true);
  push('Pricing review (live)', true);
  await putSegment(m.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await stopCapture(m.id);
  push('Pricing review', false);
  const seen = await t.until((e) => e.filter((x) => x.type === 'doc_show').length >= 3);
  await t.close();

  const shows = seen.filter((e) => e.type === 'doc_show');
  assert.deepEqual(shows.map((e) => [e.artifact_id, e.artifact_new]), [
    ['art_000000000001', false], ['art_000000000001', false], ['art_000000000001', false],
  ]);
  const shown = calls.filter((c) => c.path === '/v1/artifacts/show').map((c) => c.body);
  assert.deepEqual(shown.map((b) => [b.capture_id, b.live, b.started_at]), [
    [m.id, true, m.started_at], [m.id, true, m.started_at], [m.id, false, m.started_at],
  ]);
  const last = captureCalls()[captureCalls().length - 1].body;
  assert.equal(last.live, false, 'stop is reported to the card even if no transcript push follows');
  assert.equal(last.present, true);
});

test('meeting: relinking moves the card; discard withdraws it; restore brings it back', async () => {
  fakeStore();
  const t = await tap();
  const m = await createCapture({ title: 'Pricing review', linkedChat: CHAT });
  await activateCapture(m.id);
  await putSegment(m.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await patchCapture(m.id, { linkedChat: OTHER });
  await discardCapture(m.id);
  await restoreCapture(m.id);
  const seen = artifactNotices(await t.until((e) => artifactNotices(e).filter((x) => x.artifact_cause !== 'updated').length >= 4));
  await t.close();

  const steps = seen.filter((e) => e.artifact_cause !== 'updated').map((e) => [e.artifact_cause, e.chat_id, e.previous_chat_id]);
  assert.deepEqual(steps, [
    ['created', `parley:${CHAT}`, undefined],
    ['moved', `parley:${OTHER}`, `parley:${CHAT}`],
    ['removed', `parley:${OTHER}`, undefined],
    ['restored', `parley:${OTHER}`, undefined],
  ]);
  const removed = seen.find((e) => e.artifact_cause === 'removed');
  assert.equal('artifact_id' in removed.capture, false, 'a withdrawn card is not advertised on the capture');
  assert.ok(seen.every((e) => e.artifact_id === 'art_000000000001'), 'one card through all of it');
  const discardCall = captureCalls().find((c) => c.body.present === false)!;
  assert.deepEqual(discardCall.body, { capture_id: m.id, chat_id: OTHER, present: false });
});

test('meeting: a start that never recorded leaves no card behind', async () => {
  fakeStore();
  const m = await createCapture({ linkedChat: CHAT });
  await abortStartCapture(m.id, { reason: 'mic denied' });
  await settle(() => false, 60);
  assert.deepEqual(captureCalls(), [], 'never activated → never had a card → nothing to withdraw');
});

test('meeting: a recording that failed with no audio withdraws its card', () => {
  const m = {
    id: 'cap_1_abc123', title: 'M', linked_chat: CHAT, diarize: true, status: 'failed', activated_at: 5,
    started_at: 1, ended_at: 9, marks: [], speakers: {}, segments: [],
  } as unknown as CaptureManifest;
  assert.deepEqual(captureArtifactState(m, 'completed'), { capture_id: 'cap_1_abc123', chat_id: CHAT, present: false });
  const withAudio = { ...m, segments: [{ seq: 0, t0_ms: 0, bytes: 1, mime: 'audio/webm', sha256: 'x' }] } as CaptureManifest;
  assert.equal(captureArtifactState(withAudio, 'completed')!.present, true);
  assert.deepEqual(captureArtifactState(m, 'deleted'), { capture_id: 'cap_1_abc123', chat_id: null, present: false, purge: true });
  for (const kind of ['created', 'stalled', 'recovered'] as const) assert.equal(captureArtifactState(withAudio, kind), null);
});

test('meeting: steps on a finished meeting keep a card in step but never make one', async () => {
  // A meeting from before cards existed: renamed, swept, restored — it
  // must not gain a card in an old chat as a side effect.
  const m = {
    id: 'cap_1_0d0d0d', title: 'Old meeting', linked_chat: CHAT, diarize: true, status: 'complete', activated_at: 5,
    started_at: 1, ended_at: 9, marks: [], speakers: {},
    segments: [{ seq: 0, t0_ms: 0, bytes: 1, mime: 'audio/webm', sha256: 'x' }],
  } as unknown as CaptureManifest;
  for (const kind of ['patched', 'completed', 'stopped', 'restored'] as const) {
    assert.equal(captureArtifactState(m, kind)!.create, false, kind);
  }
  assert.equal(captureArtifactState(m, 'patched', { linkChanged: true })!.create, true, 'linking a chat is a reason');
  assert.equal(captureArtifactState({ ...m, status: 'recording' } as CaptureManifest, 'reopened')!.create, true, 'so is still recording');

  fakeStore();
  const done = await createCapture({ title: 'Earlier meeting', linkedChat: CHAT });
  await activateCapture(done.id);
  await putSegment(done.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await stopCapture(done.id);
  await settle(() => captureCalls().length >= 2);
  __setArtifactCallerForTests(null);
  calls = [];
  fakeStore();                              // a store that has never heard of it
  await patchCapture(done.id, { title: 'Renamed' });
  await settle(() => captureCalls().length >= 1);
  assert.equal(captureCalls()[0].body.create, false);
  assert.deepEqual(await lookupArtifacts({ captureIds: [done.id] }), { docs: {}, captures: {} });

  // The explicit backfill is the only thing that makes one.
  const result = await backfillCaptureArtifacts();
  assert.deepEqual(result, [{ id: done.id, cause: 'created', artifact_id: 'art_000000000001' }]);
  assert.deepEqual((await backfillCaptureArtifacts())[0].cause, 'updated', 'idempotent');
});

// ── jump back ──────────────────────────────────────────────────────────

test('captures list and detail carry artifact_id for meetings that have a card', async () => {
  fakeStore();
  const a = await createCapture({ title: 'With card', linkedChat: CHAT });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/webm' });
  await stopCapture(a.id);
  const b = await createCapture({ title: 'No chat' });
  await activateCapture(b.id);
  await settle(() => captureCalls().length >= 2);

  const list = fakeRes();
  await handleCaptureList({ url: '/api/parley/captures' } as any, list.res);
  const rows = Object.fromEntries(list.out.body.captures.map((c: any) => [c.id, c]));
  assert.equal(rows[a.id].artifact_id, 'art_000000000001');
  assert.equal('artifact_id' in rows[b.id], false);

  const one = fakeRes();
  await handleCaptureGet({} as any, one.res, a.id);
  assert.equal(one.out.body.capture.artifact_id, 'art_000000000001');
  assert.equal(one.out.body.capture.linked_chat, CHAT);

  // The store cannot be asked: the rows go out as before, no id.
  __setArtifactCallerForTests(null);
  const bare = fakeRes();
  await handleCaptureList({ url: '/api/parley/captures' } as any, bare.res);
  assert.ok(bare.out.body.captures.every((c: any) => !('artifact_id' in c)));
});

test('shelf entries and the cached doc carry the most recent card, from the store', async () => {
  fakeStore();
  const id = docIdFor('/w/q3-plan.md', 'Q3 plan');
  await recordDocShown({ chat_id: OTHER, title: 'Q3 plan', path: '/w/q3-plan.md' }, id);   // art_…1 in OTHER
  cacheDocShow({ type: 'doc_show', chat_id: CHAT, title: 'Q3 plan', content: '# Q3', format: 'markdown', path: '/w/q3-plan.md', artifact_id: 'art_00000000stale' });
  await docCacheWritesSettled();
  // A client sends back an id it once knew; the shelf keeps a well-formed
  // one and drops junk, and GET answers with what the store says now.
  await updateShelf({ base_version: 0, by: 'laptop', order: [id, 'ffff0001'], docs: [
    { id, title: 'Q3 plan', path: '/w/q3-plan.md', format: 'markdown', updatedAt: 5, artifactId: 'art_0000000000aa', artifactChatId: CHAT },
    { id: 'ffff0001', title: 'Never shown', format: 'text', updatedAt: 4, artifactId: '<script>', artifactChatId: 'a b' },
  ] });
  const shelf = fakeRes();
  await handleShelfGet({} as any, shelf.res);
  assert.equal(shelf.out.body.docs[id].artifactId, 'art_000000000001');
  assert.equal(shelf.out.body.docs[id].artifactChatId, `parley:${OTHER}`);   // the store's bare id, in the client's form
  assert.equal('artifactId' in shelf.out.body.docs.ffff0001, false);
  assert.equal('artifactChatId' in shelf.out.body.docs.ffff0001, false);

  const doc = fakeRes();
  await handleDocGet({} as any, doc.res, id);
  assert.equal(doc.out.body.artifact_id, 'art_000000000001');
  assert.equal(doc.out.body.artifact_chat_id, `parley:${OTHER}`);
  assert.equal(doc.out.body.content, '# Q3');

  // Store unreachable: what is on disk goes out as it is.
  __setArtifactCallerForTests(null);
  const offline = fakeRes();
  await handleShelfGet({} as any, offline.res);
  assert.equal(offline.out.body.docs[id].artifactId, 'art_0000000000aa');
  const cachedOnly = fakeRes();
  await handleDocGet({} as any, cachedOnly.res, id);
  assert.equal(cachedOnly.out.body.artifact_id, undefined, 'a malformed cached id was never written');
});

test('withArtifactRefs: a capture doc resolves through its capture, and stale ids are cleared', () => {
  const docs = [
    { id: 'd1', title: 'Meeting', format: 'markdown', captureId: 'cap_1', updatedAt: 1, artifactId: 'art_old000000000' },
    { id: 'd2', title: 'Gone', format: 'text', updatedAt: 1, artifactId: 'art_old000000001', artifactChatId: 'x' },
  ];
  const out = withArtifactRefs(docs, { docs: {}, captures: { cap_1: { artifact_id: 'art_new000000000', chat_id: CHAT, created_at: 1 } } });
  assert.deepEqual(out, [
    { id: 'd1', title: 'Meeting', format: 'markdown', captureId: 'cap_1', updatedAt: 1, artifactId: 'art_new000000000', artifactChatId: CHAT },
    { id: 'd2', title: 'Gone', format: 'text', updatedAt: 1 },
  ]);
  assert.equal(withArtifactRefs(docs, null), docs);
});

test('lookup: chat ids reach clients as parley:<uuid> (a bare id opened a look-alike chat whose sends started a stray session, 2026-12-18)', async () => {
  assert.equal(clientChatId(CHAT), `parley:${CHAT}`);
  assert.equal(clientChatId(`parley:${CHAT}`), `parley:${CHAT}`);
  assert.equal(clientChatId('telegram:123'), 'telegram:123');
  assert.equal(clientChatId(''), '');
  __setArtifactCallerForTests(async () => ({ status: 200, body: {
    docs: { aaaa: { artifact_id: 'art_0000000000aa', chat_id: CHAT, created_at: 1 } },
    captures: { cap_1: { artifact_id: 'art_0000000000bb', chat_id: `parley:${OTHER}`, created_at: 1 } },
  } }));
  const found = await lookupArtifacts({ docIds: ['aaaa'], captureIds: ['cap_1'] });
  assert.equal(found?.docs.aaaa.chat_id, `parley:${CHAT}`);
  assert.equal(found?.captures.cap_1.chat_id, `parley:${OTHER}`);
});
