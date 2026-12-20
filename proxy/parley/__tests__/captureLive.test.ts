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
  initLiveCallCaptures, appendLines, readLines, renderLiveTranscript, __resetLiveCallsForTests,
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
    pushFn: (env) => { pushed.push(env); },
    appendRowsFn: async (chat, rows) => { rowCalls.push({ chat, rows }); return rows; },
    pushDebounceMs: 0,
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
  const meeting = await activateCapture((await createCapture({})).id);
  await assert.rejects(putFrame(meeting.id, 0, JPEG), (e: unknown) => (e as CaptureError).status === 409);
  await stopCapture(call.id);
  await until(async () => (await getCapture(call.id)).status === 'complete');
  await assert.rejects(putFrame(call.id, 4000, JPEG), /frozen/);
});

test('lines: idempotent on item id, time-ordered transcript.md with speakers, chat rows for the new ones only', async () => {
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
  const md = await fs.readFile(path.join(dir, call.id, 'transcript.md'), 'utf8');
  const body = md.split('\n').filter((l) => l.startsWith('**[+'));
  assert.deepEqual(body, [
    '**[+0:00]** **You:** Um.',
    '**[+0:01]** **You:** Hello there',
    '**[+0:02]** **Voice:** Hi, how can I help? _(cut off)_',
  ]);
  assert.match(md, /_Live call — in progress/);
  // Chat rows: first post's two, then only the new one.
  assert.equal(rowCalls.length, 2);
  assert.equal(rowCalls[0].chat, 'parley:chat-7');
  assert.deepEqual(rowCalls[0].rows, [
    { item_id: 'item_u1', role: 'user', text: 'Hello there', at: at0 + 1200, capture_id: call.id },
    { item_id: 'item_a1', role: 'assistant', text: 'Hi, how can I help?', at: at0 + 2500, capture_id: call.id, interrupted: true },
  ]);
  assert.deepEqual(rowCalls[1].rows.map((r) => r.item_id), ['item_u0']);
  assert.equal((await getCapture(call.id)).live?.lines, 3);
  // The doc went to the shelf as a capture doc of kind live-call.
  await until(() => pushed.some((e) => e.type === 'doc_show'));
  const doc = pushed.filter((e) => e.type === 'doc_show').at(-1);
  assert.equal(doc.source, 'capture');
  assert.equal(doc.capture_kind, 'live-call');
  assert.equal(doc.capture_id, call.id);
  assert.equal(doc.live, true);
  // Lines are for live calls only.
  const meeting = await activateCapture((await createCapture({})).id);
  await assert.rejects(appendLines(meeting.id, [{ item_id: 'a', role: 'user', text: 'x', t_ms: 0 }]),
    (e: unknown) => (e as CaptureError).status === 409);
});

test('a call without a chat keeps its transcript and makes no chat rows', async () => {
  const call = await liveCall(null);
  await appendLines(call.id, [{ item_id: 'i1', role: 'user', text: 'Note to self', t_ms: 10 }]);
  assert.equal(rowCalls.length, 0);
  assert.match(await fs.readFile(path.join(dir, call.id, 'transcript.md'), 'utf8'), /Note to self/);
});

test('stop: final transcript says how long, video or not, and how it ended; card state names the call', async () => {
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
  await until(() => pushed.some((e) => e.type === 'doc_show' && e.live === false));
  const m = await getCapture(call.id);
  assert.deepEqual(m.live, {
    reconnects: [{ t_ms: 4000, connection: 2 }],
    counters: { frames_forwarded: 3, frames_dropped_model: 1 },
    ended: { t_ms: 6000, reason: 'the live voice server is not reachable' },
    lines: 2,
  });
  const md = await fs.readFile(path.join(dir, call.id, 'transcript.md'), 'utf8');
  assert.match(md, /_Live call · Recorded .* · camera on \(1 frame\)_/);
  assert.match(md, /Before[\s\S]*the voice service reconnected[\s\S]*After the reconnect/);
  assert.match(md, /_Ended: the live voice server is not reachable_/);
  const card = captureArtifactState(m, 'completed')!;
  assert.equal(card.present, true);
  assert.equal(card.live, false);
  assert.equal(card.capture_kind, 'live-call');
  assert.equal(card.video, true);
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
  assert.match(await fs.readFile(path.join(dir, call.id, 'transcript.md'), 'utf8'), /Keep me/);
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

test('discarded call refuses lines; renderLiveTranscript is pure', async () => {
  const call = await liveCall();
  await discardCapture(call.id);
  await assert.rejects(appendLines(call.id, [{ item_id: 'u', role: 'user', text: 'x', t_ms: 0 }]), /discarded/);
  const md = renderLiveTranscript({ ...call, status: 'complete', ended_at: call.started_at + 65_000 } as CaptureManifest, []);
  assert.match(md, /1:05 · audio only/);
  assert.match(md, /_Nothing was said._/);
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
