/**
 * Live voice calls as captures (kind 'live-call'): capture.ts's kind
 * routing + frames + live notes, captureLive.ts's lines / transcript /
 * chat rows / finish, liveRows.ts's append contract, and the guarantees
 * that the meeting pipeline never runs for a call while meetings behave
 * exactly as before. Module-level against a tmp dir. Strip-only TS.
 */
import { test, beforeEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  initCapture, createCapture, activateCapture, putSegment, stopCapture, getCapture, listCaptures,
  setCaptureHooks, putFrame, listFrames, framePath, recordLiveNote, purgeCaptureAudio,
  captureArtifactState, CaptureError, __setStallNotifierForTest, discardCapture, sweepCaptures,
  type CaptureManifest,
} from '../capture.ts';
import {
  initLiveCallCaptures, appendLines, readLines, __resetLiveCallsForTests,
} from '../captureLive.ts';
import { appendLiveRows, cleanRows, __setLiveRowsCallerForTests } from '../liveRows.ts';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7), Buffer.from([0xff, 0xd9])]);

let dir = '';
let meetingHookCalls: string[] = [];
let pushed: any[] = [];
let rowCalls: { chat: string; rows: any[] }[] = [];

async function until(pred: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-live-capture-'));
  initCapture({ dir });
  __setStallNotifierForTest(async () => ({ lane: 'test', delivered: 0 }));
  meetingHookCalls = [];
  pushed = [];
  rowCalls = [];
  // The MEETING pipeline's hooks, as spies: a live call must never reach them.
  setCaptureHooks({
    onCreated: (m) => { meetingHookCalls.push(`created:${m.id}`); },
    onActivated: (m) => { meetingHookCalls.push(`activated:${m.id}`); },
    onSegmentStored: (m) => { meetingHookCalls.push(`segment:${m.id}`); },
    onStopRequested: (m) => { meetingHookCalls.push(`stop:${m.id}`); return false; },
    onPatched: (m) => { meetingHookCalls.push(`patched:${m.id}`); },
  });
  __resetLiveCallsForTests();
  initLiveCallCaptures({
    appendRowsFn: async (chat, rows) => { rowCalls.push({ chat, rows }); return rows; },
  });
});

async function liveCall(chat: string | null = 'parley:chat-1'): Promise<CaptureManifest> {
  const c = await createCapture({ kind: 'live-call', linkedChat: chat });
  return activateCapture(c.id);
}

test('kind: default meeting, summaries always say which, live calls get their own title and no diarize', async () => {
  const meeting = await createCapture({ title: 'Standup' });
  assert.equal(meeting.kind, undefined);                    // old manifests look like this
  const call = await createCapture({ kind: 'live-call', linkedChat: 'parley:c' });
  assert.equal(call.kind, 'live-call');
  assert.equal(call.diarize, false);
  assert.match(call.title, /^Live call \d{4}-\d{2}-\d{2}$/);
  const rows = await listCaptures();
  assert.deepEqual(rows.map((r) => [r.id, r.kind]).sort(), [[call.id, 'live-call'], [meeting.id, 'meeting']].sort());
});

test('one-active rule is about meetings: a call records beside a meeting, neither blocks the other', async () => {
  const meeting = await activateCapture((await createCapture({})).id);
  const call = await liveCall();                             // no 409
  assert.equal(call.status, 'recording');
  await stopCapture(meeting.id);
  // A meeting can start while a call records…
  const meeting2 = await createCapture({});
  assert.equal(meeting2.status, 'pending');
  await activateCapture(meeting2.id);
  // …and a second meeting still cannot.
  await assert.rejects(createCapture({}), (e: unknown) => e instanceof CaptureError && e.status === 409);
  // A meeting's create does not supersede a call's placeholder (only meetings').
  await stopCapture(meeting2.id);
  const pendingCall = await createCapture({ kind: 'live-call', linkedChat: 'parley:x' });
  await createCapture({});
  assert.equal((await getCapture(pendingCall.id)).status, 'pending');
});

test('the meeting pipeline never sees a live call; a meeting still gets every hook', async () => {
  const call = await liveCall();
  const seg = Buffer.from('call-audio');
  await putSegment(call.id, 0, seg, { t0Ms: 0, mime: 'audio/mp4' });
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  assert.deepEqual(meetingHookCalls, []);

  const meeting = await createCapture({ linkedChat: 'parley:m' });
  await activateCapture(meeting.id);
  await putSegment(meeting.id, 0, seg, { t0Ms: 0, mime: 'audio/mp4' });
  await stopCapture(meeting.id);
  assert.deepEqual(meetingHookCalls, [
    `created:${meeting.id}`, `activated:${meeting.id}`, `segment:${meeting.id}`, `stop:${meeting.id}`,
  ]);
  assert.equal((await getCapture(meeting.id)).status, 'complete');   // spy declined the claim
});

test('meeting frames share the audio lifecycle without activating or converting the meeting', async () => {
  const { id } = await createCapture({});
  await putFrame(id, 0, JPEG);
  assert.equal((await getCapture(id)).status, 'pending');
  await activateCapture(id);
  await putSegment(id, 0, Buffer.from('aud'), { t0Ms: 0, mime: 'audio/webm' });
  await putFrame(id, 1000, JPEG);
  assert.equal((await putFrame(id, 1000, JPEG)).duplicate, true);
  assert.deepEqual((await listFrames(id)).map(f => f.t_ms), [0, 1000]);
  assert.equal((await getCapture(id)).frames?.bytes, JPEG.length * 2);
  await stopCapture(id);
  await until(async () => (await getCapture(id)).status === 'complete');
  await assert.rejects(putFrame(id, 2000, JPEG), /frozen/);
  await purgeCaptureAudio(id);
  assert.deepEqual(await listFrames(id), []);
  await assert.rejects(fs.access(framePath(id, 0)));
});

test('frames: stored as frames/<t_ms>.jpg, counted, listed, idempotent, JPEG only, frozen after the call', async () => {
  const call = await liveCall();
  assert.deepEqual(await putFrame(call.id, 1000, JPEG), { t_ms: 1000, duplicate: false });
  assert.deepEqual(await putFrame(call.id, 1000, JPEG), { t_ms: 1000, duplicate: true });
  const other = Buffer.concat([JPEG, Buffer.from([1])]);
  assert.deepEqual(await putFrame(call.id, 1000, other), { t_ms: 1001, duplicate: false });   // same ms, different frame
  await putFrame(call.id, 2000, JPEG);
  assert.deepEqual(await listFrames(call.id), [
    { t_ms: 1000, bytes: JPEG.length }, { t_ms: 1001, bytes: other.length }, { t_ms: 2000, bytes: JPEG.length },
  ]);
  assert.deepEqual(await fs.readFile(framePath(call.id, 2000)), JPEG);
  const m = await getCapture(call.id);
  assert.deepEqual(m.frames, { count: 3, bytes: JPEG.length * 2 + other.length, first_t_ms: 1000, last_t_ms: 2000 });
  assert.equal((await listCaptures()).find((r) => r.id === call.id)!.frame_count, 3);
  await assert.rejects(putFrame(call.id, 3000, Buffer.from('not a jpeg')), (e: unknown) => (e as CaptureError).status === 400);

  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  await assert.rejects(putFrame(call.id, 4000, JPEG), /frozen/);
});

test('lines: idempotent on item id, no transcript document, chat rows for the new ones only', async () => {
  const call = await liveCall('parley:chat-7');
  const at0 = call.started_at;
  assert.deepEqual(await appendLines(call.id, [
    { item_id: 'item_u1', role: 'user', text: ' Hello there ', t_ms: 1200 },
    { item_id: 'item_a1', role: 'assistant', text: 'Hi, how can I help?', t_ms: 2500, interrupted: true },
  ]), { added: 2, total: 2 });
  // The same lines again (a retried upload), plus one said earlier that
  // arrived late, plus junk.
  assert.deepEqual(await appendLines(call.id, [
    { item_id: 'item_u1', role: 'user', text: 'Hello there', t_ms: 1200 },
    { item_id: 'item_u0', role: 'user', text: 'Um.', t_ms: 300 },
    { item_id: '', role: 'user', text: 'no id', t_ms: 1 },
    { item_id: 'x', role: 'system', text: 'bad role', t_ms: 1 },
    { item_id: 'y', role: 'user', text: '   ', t_ms: 1 },
  ]), { added: 1, total: 3 });
  assert.equal((await readLines(call.id)).length, 3);
  await assert.rejects(fs.access(path.join(dir, call.id, 'transcript.md')), { code: 'ENOENT' });
  // Chat rows: first post's two, then only the new one.
  assert.equal(rowCalls.length, 2);
  assert.equal(rowCalls[0].chat, 'parley:chat-7');
  assert.deepEqual(rowCalls[0].rows, [
    { item_id: 'item_u1', role: 'user', text: 'Hello there', at: at0 + 1200, capture_id: call.id },
    { item_id: 'item_a1', role: 'assistant', text: 'Hi, how can I help?', at: at0 + 2500, capture_id: call.id, interrupted: true },
  ]);
  assert.deepEqual(rowCalls[1].rows.map((r) => r.item_id), ['item_u0']);
  assert.equal((await getCapture(call.id)).live?.lines, 3);
  // A call is not a document (owner, box round 1): nothing went to the shelf.
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(!pushed.some((e) => e.type === 'doc_show'), 'no doc_show for a live call');
  // Its lines are served to the call player, time-ordered.
  const { r: lr, done: ld } = res();
  await handleCaptureLinesGet({ url: `/api/parley/captures/${call.id}/lines`, method: 'GET', headers: {} } as any, lr, call.id);
  const got = await ld;
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.lines.map((l: any) => l.item_id), ['item_u0', 'item_u1', 'item_a1']);
  // Call-style appends are for live calls only.
  const meeting = await activateCapture((await createCapture({})).id);
  await assert.rejects(appendLines(meeting.id, [{ item_id: 'a', role: 'user', text: 'x', t_ms: 0 }]),
    (e: unknown) => (e as CaptureError).status === 409);
  const { r: mr, done: md2 } = res();
  await handleCaptureLinesGet({ url: '', method: 'GET', headers: {} } as any, mr, meeting.id);
  assert.deepEqual((await md2).body.lines, []);
});

test('a call without a chat keeps its transcript and makes no chat rows', async () => {
  const call = await liveCall(null);
  await appendLines(call.id, [{ item_id: 'i1', role: 'user', text: 'Note to self', t_ms: 10 }]);
  assert.equal(rowCalls.length, 0);
  assert.equal((await readLines(call.id))[0].text, 'Note to self');
});

test('stop: no transcript document; card state names the call', async () => {
  const call = await liveCall();
  await putFrame(call.id, 500, JPEG);
  await recordLiveNote(call.id, { reconnect: { t_ms: 4000, connection: 2 } });
  await appendLines(call.id, [
    { item_id: 'u1', role: 'user', text: 'Before', t_ms: 1000 },
    { item_id: 'u2', role: 'user', text: 'After the reconnect', t_ms: 5000 },
  ]);
  await recordLiveNote(call.id, { counters: { frames_forwarded: 3, frames_dropped_model: 1, 'BAD KEY': 4, s: 'x' as any } });
  await recordLiveNote(call.id, { ended: { t_ms: 6000, reason: 'the live voice server is not reachable' } });
  await recordLiveNote(call.id, { ended: { t_ms: 9999, reason: 'second end is ignored' } });
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  assert.ok(!pushed.some((e) => e.type === 'doc_show'), 'the finished call is not pushed as a document either');
  const m = await getCapture(call.id);
  assert.deepEqual(m.live, {
    reconnects: [{ t_ms: 4000, connection: 2 }],
    counters: { frames_forwarded: 3, frames_dropped_model: 1 },
    ended: { t_ms: 6000, reason: 'the live voice server is not reachable' },
    lines: 2,
  });
  await assert.rejects(fs.access(path.join(dir, call.id, 'transcript.md')), { code: 'ENOENT' });
  const card = captureArtifactState(m, 'completed')!;
  assert.equal(card.present, true);
  assert.equal(card.live, false);
  assert.equal(card.capture_kind, 'live-call');
  assert.equal(card.video, true);
  assert.equal(card.path, undefined);
  assert.equal(typeof card.duration_ms, 'number');
  // A meeting's card carries none of it.
  const meeting = await activateCapture((await createCapture({ linkedChat: 'parley:m' })).id);
  const mcard = captureArtifactState(meeting, 'activated')!;
  assert.equal(mcard.capture_kind, undefined);
  assert.equal(mcard.video, undefined);
});

test('audio purge (storage policy) removes the frames with the audio; the transcript stays', async () => {
  const call = await liveCall();
  await putFrame(call.id, 100, JPEG);
  await putSegment(call.id, 0, Buffer.from('aud'), { t0Ms: 0, mime: 'audio/mp4' });
  await appendLines(call.id, [{ item_id: 'u', role: 'user', text: 'Keep me', t_ms: 0 }]);
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  await purgeCaptureAudio(call.id);
  assert.deepEqual(await listFrames(call.id), []);
  await assert.rejects(fs.access(path.join(dir, call.id, 'frames')));
  assert.equal((await readLines(call.id))[0].text, 'Keep me');
});

test('a call whose bridge died is healed through the live pipeline, with no stall push', async () => {
  let stallPushes = 0;
  __setStallNotifierForTest(async () => { stallPushes += 1; return { lane: 'test', delivered: 0 }; });
  const call = await liveCall();
  await putSegment(call.id, 0, Buffer.from('a'), { t0Ms: 0, mime: 'audio/mp4' });
  // Age the capture past the stale window.
  const mf = path.join(dir, call.id, 'manifest.json');
  const m = JSON.parse(await fs.readFile(mf, 'utf8'));
  m.last_segment_at = Date.now() - 60 * 60_000;
  m.started_at = Date.now() - 70 * 60_000;
  m.activated_at = m.started_at;
  await fs.writeFile(mf, JSON.stringify(m));
  const old = new Date(Date.now() - 60 * 60_000);
  await fs.utimes(mf, old, old);
  await sweepCaptures();
  await until(async () => (await getCapture(call.id)).status === 'complete');
  assert.equal(stallPushes, 0);
  assert.deepEqual(meetingHookCalls, []);
});

test('discarded call refuses lines', async () => {
  const call = await liveCall();
  await discardCapture(call.id);
  await assert.rejects(appendLines(call.id, [{ item_id: 'u', role: 'user', text: 'x', t_ms: 0 }]), /discarded/);
});

// ── liveRows.ts: the proxy's side of the agent's append route ─────────

test('cleanRows validates, caps and time-orders', () => {
  const rows = cleanRows([
    { item_id: 'b', role: 'assistant', text: ' two ', at: 2000 },
    { item_id: 'a', role: 'user', text: 'one', at: 1000, capture_id: 'cap_1_abcdef', interrupted: true },
    { item_id: 'c', role: 'tool', text: 'x', at: 3 },
    { item_id: 'd', role: 'user', text: 'x', at: -1 },
    null,
  ]);
  assert.deepEqual(rows, [
    { item_id: 'a', role: 'user', text: 'one', at: 1000, capture_id: 'cap_1_abcdef', interrupted: true },
    { item_id: 'b', role: 'assistant', text: 'two', at: 2000 },
  ]);
  assert.deepEqual(cleanRows('nope'), []);
});

test('appendLiveRows: announces only newly created rows as one live_rows envelope; a store without the route → null', async () => {
  const envs: any[] = [];
  const bodies: any[] = [];
  __setLiveRowsCallerForTests(async (p, body: any) => {
    bodies.push({ p, body });
    return { status: 200, body: { rows: body.rows.map((r: any, i: number) => ({
      item_id: r.item_id, parley_id: `live_${r.item_id}`, created: i === 0, created_at: r.at / 1000,
    })) } };
  }, (e) => envs.push(e));
  const stored = await appendLiveRows('abc-chat', [
    { item_id: 'u1', role: 'user', text: 'hi', at: 1797000000000 },
    { item_id: 'a1', role: 'assistant', text: 'hello', at: 1797000001000, interrupted: true },
  ]);
  assert.equal(bodies[0].p, '/v1/live-rows');
  assert.equal(bodies[0].body.chat_id, 'abc-chat');
  assert.equal(stored!.length, 2);
  assert.equal(envs.length, 1);
  assert.equal(envs[0].type, 'live_rows');
  assert.equal(envs[0].chat_id, 'parley:abc-chat');           // clients know chats by their parley: id
  assert.deepEqual(envs[0].rows, [{
    parley_id: 'live_u1', item_id: 'u1', role: 'user', content: 'hi', created_at: 1797000000,
    origin: 'live', kind: 'live',
  }]);
  __setLiveRowsCallerForTests(async () => ({ status: 404, body: null }), (e) => envs.push(e));
  assert.equal(await appendLiveRows('abc-chat', [{ item_id: 'x', role: 'user', text: 'y', at: 1 }]), null);
  assert.equal(envs.length, 1);
  __setLiveRowsCallerForTests(null);
});

// ── live calls are not listed as meetings (owner, 2026-12-20) ─────────

import { captureListKind, filterCapturesByKind, handleCaptureList, liveCallCaptureIds, __resetLiveCallIdsCacheForTests } from '../capture.ts';
import { withoutHiddenCaptures } from '../docShelf.ts';

test('list kind: default and unknown values are meetings only; tools opt in with ?kind=', () => {
  assert.equal(captureListKind('/api/parley/captures'), 'meeting');
  assert.equal(captureListKind('/api/parley/captures?include=discarded'), 'meeting');
  assert.equal(captureListKind('/api/parley/captures?kind=live-call'), 'live-call');
  assert.equal(captureListKind('/api/parley/captures?include=discarded&kind=all'), 'all');
  assert.equal(captureListKind('/api/parley/captures?kind=everything'), 'meeting');
  assert.equal(captureListKind(undefined), 'meeting');
  const rows = [{ id: 'a', kind: 'meeting' }, { id: 'b', kind: 'live-call' }, { id: 'c' }];
  assert.deepEqual(filterCapturesByKind(rows, 'meeting').map((r) => r.id), ['a', 'c']);
  assert.deepEqual(filterCapturesByKind(rows, 'live-call').map((r) => r.id), ['b']);
  assert.deepEqual(filterCapturesByKind(rows, 'all').map((r) => r.id), ['a', 'b', 'c']);
});

test('GET /captures leaves live calls out unless asked; the iPhone and web lists read this route', async () => {
  const meeting = await createCapture({ title: 'Standup' });
  const call = await liveCall();
  const get = async (url: string) => {
    let body = '';
    let status = 0;
    const res: any = {
      writeHead: (s: number) => { status = s; return res; },
      setHeader: () => res,
      end: (b: string) => { body = b; },
    };
    await handleCaptureList({ url } as any, res);
    assert.equal(status, 200);
    return (JSON.parse(body).captures as any[]).map((c) => c.id).sort();
  };
  assert.deepEqual(await get('/api/parley/captures'), [meeting.id]);
  assert.deepEqual(await get('/api/parley/captures?limit=500'), [meeting.id]);
  assert.deepEqual(await get('/api/parley/captures?kind=live-call'), [call.id]);
  assert.deepEqual(await get('/api/parley/captures?kind=all'), [meeting.id, call.id].sort());
  // The capture itself is untouched: recorded, and kept for backups.
  assert.equal((await listCaptures()).length, 2);
});

test('the shelf and artifact search drop a live call known only by its capture id', async () => {
  const meeting = await createCapture({ title: 'Standup' });
  const call = await liveCall();
  __resetLiveCallIdsCacheForTests();
  const ids = await liveCallCaptureIds();
  assert.deepEqual([...ids], [call.id]);
  const closed = [
    { id: 'd1', title: 'Notes', format: 'markdown' },
    { id: 'd2', title: 'Standup', format: 'markdown', source: 'capture', captureId: meeting.id },
    { id: 'd3', title: 'Live call', format: 'markdown', source: 'capture', captureId: call.id },
    { id: 'd4', title: 'Live call', format: 'markdown', source: 'capture', capture_id: call.id },
  ];
  assert.deepEqual((await withoutHiddenCaptures(closed)).map((d) => d.id), ['d1', 'd2']);
  // Nothing capture-shaped: returned as is, no lookup.
  const plain = [{ id: 'x', title: 'x' }];
  assert.equal(await withoutHiddenCaptures(plain), plain);
});

// ── review fixes, 2026-12-20 ("live #N" recording review, "duplex #N") ──

import { Readable } from 'node:stream';
import { handleCaptureFrame, parseFrameTime, validFrameTime, MAX_FRAME_T_MS } from '../capture.ts';
import { handleCaptureLines, handleCaptureLinesGet } from '../captureLive.ts';
import { readJsonBody, handleLiveRowsPost } from '../liveRows.ts';
import { handleShelfPut, setDocShelfRootForTests, readShelf } from '../docShelf.ts';
import { searchArtifacts, __setArtifactIndexForTests } from '../artifactSearch.ts';

/** A request whose body arrives in the given chunks (Buffers split anywhere). */
function req(url: string, chunks: Buffer[]): any {
  const r: any = Readable.from(chunks);
  r.url = url;
  r.method = 'POST';
  r.headers = {};
  return r;
}
function res(): { r: any; done: Promise<{ status: number; body: any }> } {
  let resolve!: (v: { status: number; body: any }) => void;
  const done = new Promise<{ status: number; body: any }>((ok) => { resolve = ok; });
  let status = 0;
  const r: any = {
    writeHead: (s: number) => { status = s; return r; },
    setHeader: () => r,
    end: (b?: string) => { resolve({ status, body: b ? JSON.parse(b) : null }); },
  };
  return { r, done };
}

test('live #3: frame time is validated; no unbounded slot search; a missing t_ms is a 400, not 0', async () => {
  assert.ok(Number.isNaN(parseFrameTime(null)));
  assert.ok(Number.isNaN(parseFrameTime('')));
  assert.ok(Number.isNaN(parseFrameTime('  ')));
  assert.ok(Number.isNaN(parseFrameTime('1e21')));
  assert.ok(Number.isNaN(parseFrameTime('-5')));
  assert.equal(parseFrameTime('1200'), 1200);
  assert.ok(validFrameTime(0) && validFrameTime(MAX_FRAME_T_MS));
  assert.ok(!validFrameTime(2 ** 53) && !validFrameTime(1e21) && !validFrameTime(-1) && !validFrameTime(NaN));
  const call = await liveCall();
  const other = Buffer.concat([JPEG, Buffer.from([1])]);
  // The values that used to spin forever under the capture lock answer at once.
  await assert.rejects(putFrame(call.id, 2 ** 53, JPEG), (e: unknown) => (e as CaptureError).status === 400);
  await assert.rejects(putFrame(call.id, 1e21, other), (e: unknown) => (e as CaptureError).status === 400);
  for (const url of [`/api/parley/captures/${call.id}/frames`, `/api/parley/captures/${call.id}/frames?t_ms=`]) {
    const { r, done } = res();
    await handleCaptureFrame(req(url, [JPEG]), r, call.id);
    assert.equal((await done).status, 400, url);
  }
  assert.deepEqual(await listFrames(call.id), []);           // nothing landed at 0.jpg
  const { r, done } = res();
  await handleCaptureFrame(req(`/api/parley/captures/${call.id}/frames?t_ms=1500`, [JPEG]), r, call.id);
  assert.deepEqual((await done), { status: 200, body: { ok: true, t_ms: 1500, duplicate: false } });
  // The lock is free: the call stops normally.
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
});

test('live #9: line bodies are decoded once, so UTF-8 split across chunks survives', async () => {
  const call = await liveCall();
  const text = 'Café — 東京で会いましょう 👋';
  const raw = Buffer.from(JSON.stringify({ lines: [{ item_id: 'u1', role: 'user', text, t_ms: 5 }] }), 'utf8');
  // Split inside the multi-byte characters, one byte at a time around them.
  const cut = raw.indexOf(Buffer.from('東', 'utf8')) + 1;
  const { r, done } = res();
  await handleCaptureLines(req('/x', [raw.subarray(0, cut), raw.subarray(cut, cut + 1), raw.subarray(cut + 1)]), r, call.id);
  assert.equal((await done).status, 200);
  assert.equal((await readLines(call.id))[0].text, text);
  // Over the limit: a 413 that reaches the client.
  const big = await readJsonBody(req('/x', [Buffer.alloc(3000, 0x20)]), 1000);
  assert.deepEqual(big, { status: 413, error: 'body too large' });
  const ok = await readJsonBody(req('/x', [Buffer.from('{"a":'), Buffer.from('"é"}')]));
  assert.deepEqual(ok, { body: { a: 'é' } });
  // The proxy's own live-rows route reads the same way.
  __setLiveRowsCallerForTests(async (_path: string, body: any) => ({ status: 200, body: { rows: body.rows.map((x: any) => ({ item_id: x.item_id, parley_id: 'p1', created: true, created_at: 1 })) } }), () => {});
  const rowsBody = Buffer.from(JSON.stringify({ rows: [{ item_id: 'i', role: 'user', text: '東京', at: 1797000000000 }] }), 'utf8');
  const at = rowsBody.indexOf(Buffer.from('東', 'utf8')) + 2;
  const out = res();
  await handleLiveRowsPost(req('/x', [rowsBody.subarray(0, at), rowsBody.subarray(at)]), out.r, 'parley:chat-1');
  const answer = await out.done;
  __setLiveRowsCallerForTests(null);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
});

test('live #10: a finished or failed call takes no more lines (frozen like frames)', async () => {
  const call = await liveCall();
  await appendLines(call.id, [{ item_id: 'u1', role: 'user', text: 'In time', t_ms: 1 }]);
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  await assert.rejects(appendLines(call.id, [{ item_id: 'u2', role: 'user', text: 'Late', t_ms: 2 }]),
    (e: unknown) => (e as CaptureError).status === 409);
  assert.deepEqual((await readLines(call.id)).map((l) => l.text), ['In time']);
  const before = rowCalls.length;
  const failed = await liveCall();
  const mf = path.join(dir, failed.id, 'manifest.json');
  const m = JSON.parse(await fs.readFile(mf, 'utf8'));
  m.status = 'failed';
  await fs.writeFile(mf, JSON.stringify(m));
  await assert.rejects(appendLines(failed.id, [{ item_id: 'u', role: 'user', text: 'x', t_ms: 0 }]), /frozen/);
  assert.equal(rowCalls.length, before, 'no chat rows for a refused line');
});

test('duplex #8: the shelf PUT answers without live calls, and they never take a Recently closed slot', async () => {
  const shelfDir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-shelf-live-'));
  setDocShelfRootForTests(() => shelfDir);
  try {
    const call = await liveCall();
    __resetLiveCallIdsCacheForTests();
    const put = async (body: any) => {
      const { r, done } = res();
      await handleShelfPut(req('/api/parley/docs/shelf', [Buffer.from(JSON.stringify(body))]), r);
      return (await done).body;
    };
    const docs = [
      { id: 'live1', title: 'Live call', format: 'markdown', updatedAt: 1, source: 'capture', captureId: call.id },
      ...Array.from({ length: 10 }, (_, i) => ({ id: `d${i}`, title: `Doc ${i}`, format: 'markdown', updatedAt: 1 })),
    ];
    const v1 = await put({ base_version: 0, by: 'a', order: docs.map((d) => d.id), docs });
    assert.equal(v1.version, 1);
    // Close everything: ten documents and the call.
    const v2 = await put({ base_version: 1, by: 'a', order: [], docs: [] });
    assert.deepEqual(v2.closed.map((c: any) => c.id).sort(), docs.slice(1).map((d) => d.id).sort());
    assert.ok(!(await readShelf()).closed.some((c) => c.captureId === call.id), 'not stored either');
  } finally {
    await fs.rm(shelfDir, { recursive: true, force: true });
  }
});

test('duplex #11: live-call transcripts are left out before ranking, so documents still fill the page', async () => {
  const call = await liveCall();
  __resetLiveCallIdsCacheForTests();
  const docs = [
    ...Array.from({ length: 12 }, (_, i) => ({ id: `c${i}`, title: `Budget call ${i}`, content: 'budget budget', format: 'markdown',
      source: 'capture', capture_id: call.id, displayed_at: 100 + i })),
    { id: 'doc1', title: 'Notes', content: 'the budget for next year', format: 'markdown', displayed_at: 1 },
  ];
  __setArtifactIndexForTests(docs as any);
  try {
    const hits = await searchArtifacts('budget', 8);
    assert.deepEqual(hits.map((h) => h.id), ['doc1']);
  } finally {
    __setArtifactIndexForTests(null);
  }
});

// ── box round 1: a live call is never a document ─────────────────────

import { handleShelfGet, handleDocGet, cacheDocShow } from '../docShelf.ts';
import { labelLiveCallCards, shapeHistoryItem } from '../history.ts';
import { liveCallFacts } from '../capture.ts';

test('box #4: a live call open on the shelf (from before) is left out of GET and PUT; its cached doc reads 404; nothing new is cached', async () => {
  const shelfDir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-shelf-open-live-'));
  setDocShelfRootForTests(() => shelfDir);
  try {
    const call = await liveCall();
    __resetLiveCallIdsCacheForTests();
    // A shelf written before calls stopped being documents: the call is an open tab.
    await fs.writeFile(path.join(shelfDir, 'doc-shelf.json'), JSON.stringify({
      version: 3, updatedAt: 1, by: 'old', order: ['live1', 'n1'], closed: [],
      docs: {
        live1: { id: 'live1', title: 'Live call', format: 'markdown', updatedAt: 1, source: 'capture', captureId: call.id },
        n1: { id: 'n1', title: 'Notes', format: 'markdown', updatedAt: 1 },
      },
    }));
    const { r, done } = res();
    await handleShelfGet({} as any, r);
    const got = (await done).body;
    assert.deepEqual(Object.keys(got.docs), ['n1']);
    assert.deepEqual(got.order, ['n1']);
    // A device still holding the call contributes it back: refused, and not "closed" either.
    const { r: pr, done: pd } = res();
    await handleShelfPut(req('/api/parley/docs/shelf', [Buffer.from(JSON.stringify({ base_version: 0, by: 'b', order: ['live1', 'n1'], docs: got.docs && {
      live1: { id: 'live1', title: 'Live call', format: 'markdown', updatedAt: 9, source: 'capture', captureId: call.id }, n1: got.docs.n1 } }))]), pr);
    const put = (await pd).body;
    assert.deepEqual(Object.keys(put.docs), ['n1']);
    assert.ok(!put.closed.some((c: any) => c.captureId === call.id));
    assert.ok(!Object.values((await readShelf()).docs).some((d) => d.captureId === call.id), 'not stored');
    // Its transcript cached as a doc by an older build: not served.
    await fs.mkdir(path.join(shelfDir, 'docs'), { recursive: true });
    await fs.writeFile(path.join(shelfDir, 'docs', 'abc123.json'), JSON.stringify({ id: 'abc123', title: 'Live call', content: 'x', format: 'markdown', source: 'capture', capture_id: call.id }));
    const { r: gr, done: gd } = res();
    await handleDocGet({} as any, gr, 'abc123');
    assert.equal((await gd).status, 404);
    // And a live-call doc_show (none is sent any more) is never cached.
    cacheDocShow({ type: 'doc_show', title: 'Live call x', path: '/tmp/x/transcript.md', content: 'x', capture_kind: 'live-call', capture_id: call.id });
    await new Promise((ok) => setTimeout(ok, 30));
    assert.deepEqual((await fs.readdir(path.join(shelfDir, 'docs'))).sort(), ['abc123.json']);
  } finally {
    await fs.rm(shelfDir, { recursive: true, force: true });
  }
});

test('box #4: a call card reads "live call" with its length and video; the store\'s facts pass through, missing ones come from the capture; meetings untouched', async () => {
  const call = await liveCall();
  await putFrame(call.id, 500, JPEG);
  const meeting = await activateCapture((await createCapture({ linkedChat: 'parley:m' })).id);
  __resetLiveCallIdsCacheForTests();
  const card = (capture_id: string, extra: Record<string, unknown> = {}) => shapeHistoryItem({
    id: 1, role: 'notification', kind: 'artifact', content: 'x',
    artifact: { doc_id: 'd', title: 't', format: 'markdown', source: 'capture', capture_id, live: false, ...extra },
  });
  // From the store, with its facts: passed through (they were dropped before).
  const withFacts = card(call.id, { capture_kind: 'live-call', duration_ms: 65000, video: false, junk: 1 });
  assert.deepEqual(withFacts.artifact, { doc_id: 'd', title: 't', format: 'markdown', source: 'capture', capture_id: call.id, live: false, capture_kind: 'live-call', duration_ms: 65000, video: false });
  // Without them (the box's cards from before): named from the capture at read time.
  const legacy = card(call.id);
  const meet = card(meeting.id);
  await labelLiveCallCards([withFacts, legacy, meet], liveCallFacts);
  assert.equal((legacy.artifact as any).capture_kind, 'live-call');
  assert.equal((legacy.artifact as any).video, true);
  assert.equal(typeof (legacy.artifact as any).duration_ms, 'number');
  assert.equal((withFacts.artifact as any).duration_ms, 65000, 'the store\'s own facts win');
  assert.equal((meet.artifact as any).capture_kind, undefined, 'a meeting card is never relabelled');
});

test('text-only calls keep lines and card metadata but refuse media', async () => {
  const c = await createCapture({ kind: 'live-call', linkedChat: 'parley:c', text_only: true });
  await activateCapture(c.id);
  await assert.rejects(putSegment(c.id, 0, Buffer.from('aud'), { t0Ms: 0, mime: 'audio/mp4' }), /Text-only/);
  await assert.rejects(putFrame(c.id, 0, Buffer.from('jpg')), /Text-only/);
  await appendLines(c.id, [{ item_id: 'a', role: 'user', text: 'Hello' }]);
  await stopCapture(c.id);
  await until(async () => (await getCapture(c.id)).status === 'complete');
  assert.equal(captureArtifactState(await getCapture(c.id), 'completed')?.text_only, true);
  assert.equal((await listCaptures())[0].text_only, true);
  assert.equal((await readLines(c.id))[0].text, 'Hello');
  assert.equal(rowCalls.length, 1);
  assert.deepEqual(meetingHookCalls, []);
});

test('late live completion cannot revive a discarded call', async () => {
  const { finalizeCapture } = await import('../capture.ts');
  const call = await liveCall();
  await stopCapture(call.id);
  await discardCapture(call.id);
  assert.equal(await finalizeCapture(call.id), false);
  assert.equal((await getCapture(call.id)).status, 'discarded');
});
