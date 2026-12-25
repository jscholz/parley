/**
 * Capture store contract tests (plan §Phase 1 gate: manifest
 * lifecycle, sha mismatch → 409, idempotent re-upload, PATCH
 * rename/link, atomic index, stale-recording auto-heal, the retired
 * marks route).
 *
 * Module-level tests against a tmp dir — no HTTP rig; the handlers
 * are thin wrappers over these functions. Strip-only TS: no enums /
 * parameter properties (the whole file aborts at load otherwise).
 */
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';

import {
  initCapture, createCapture, activateCapture, putSegment, stopCapture,
  patchCapture, getCapture, listCaptures, discardCapture,
  purgeCapture, CaptureError, sweepCaptures, __setStallNotifierForTest, recordHealth,
} from '../capture.ts';

import { readCaptureAudit } from '../captureAudit.ts';

let dir = '';
const warnings: Promise<void>[] = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-capture-test-'));
  initCapture({ dir });
  // A scratch capture directory does not isolate the notification transport:
  // the production default can still load real push credentials/subscriptions.
  __setStallNotifierForTest(async () => ({ lane: 'test', delivered: 0 }), warnings);
});

afterEach(async () => {
  // Finish work against this test's notifier and directory before swapping either.
  await Promise.all(warnings);
  warnings.length = 0;
  await readCaptureAudit();
  __setStallNotifierForTest(null);
});

function sha(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('lifecycle: create → activate → segments → stop → complete manifest + index', async () => {
  const created = await createCapture({ title: 'Standup', linkedChat: 'parley:abc' });
  assert.match(created.id, /^cap_\d+_[0-9a-f]{6}$/);
  // Two-phase (2026-08-18 postmortem): create is a PENDING placeholder;
  // only /activate — after the client proved a running recorder —
  // makes it 'recording'.
  assert.equal(created.status, 'pending');
  assert.equal(created.diarize, true);      // default ON for meetings
  const m = await activateCapture(created.id);
  assert.equal(m.status, 'recording');

  const seg0 = Buffer.from('segment-zero-bytes');
  const seg1 = Buffer.from('segment-one-bytes!');
  await putSegment(m.id, 0, seg0, { t0Ms: 0, mime: 'audio/mp4', sha256: sha(seg0) });
  await putSegment(m.id, 1, seg1, { t0Ms: 45_000, mime: 'audio/mp4', sha256: sha(seg1) });

  const stopped = await stopCapture(m.id);
  assert.equal(stopped.status, 'complete');
  assert.ok(stopped.ended_at! >= stopped.started_at);
  assert.equal(stopped.segments.length, 2);
  assert.deepEqual(stopped.segments.map((s) => s.seq), [0, 1]);

  // Segment bytes on disk, named by seq + mime ext.
  const segDir = path.join(dir, m.id, 'seg');
  const files = (await fs.readdir(segDir)).sort();
  assert.deepEqual(files, ['0.m4a', '1.m4a']);

  // index.json mirrors the manifests.
  const idx = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'));
  assert.equal(idx.captures.length, 1);
  assert.equal(idx.captures[0].id, m.id);
  assert.equal(idx.captures[0].segment_count, 2);
  assert.equal(idx.captures[0].total_bytes, seg0.length + seg1.length);
});

test('sha mismatch → 409, nothing persisted', async () => {
  const m = await createCapture({});
  await assert.rejects(
    () => putSegment(m.id, 0, Buffer.from('real bytes'), {
      t0Ms: 0, mime: 'audio/mp4', sha256: 'deadbeef'.repeat(8),
    }),
    (e: CaptureError) => e.status === 409 && e.code === 'sha_mismatch',
  );
  const after = await getCapture(m.id);
  assert.equal(after.segments.length, 0);
});

test('idempotent re-upload: same bytes ack as duplicate, different bytes 409', async () => {
  const m = await createCapture({});
  const body = Buffer.from('the-same-bytes');
  const first = await putSegment(m.id, 3, body, { t0Ms: 0, mime: 'audio/webm' });
  assert.equal(first.duplicate, false);
  const again = await putSegment(m.id, 3, body, { t0Ms: 0, mime: 'audio/webm' });
  assert.equal(again.duplicate, true);
  assert.equal((await getCapture(m.id)).segments.length, 1);

  await assert.rejects(
    () => putSegment(m.id, 3, Buffer.from('DIFFERENT bytes'), { t0Ms: 0, mime: 'audio/webm' }),
    (e: CaptureError) => e.status === 409 && e.code === 'sequence_conflict',
  );
});

test('segments still accepted after stop is requested… but not after terminal state', async () => {
  // Resumable-uploader contract: an outage during the meeting means
  // tail segments arrive late. Terminal states freeze the capture.
  const m = await createCapture({});
  await activateCapture(m.id);
  await stopCapture(m.id);   // Phase 1 goes straight to 'complete'
  await assert.rejects(
    () => putSegment(m.id, 0, Buffer.from('late'), { t0Ms: 0, mime: 'audio/mp4' }),
    (e: CaptureError) => e.status === 409 && e.code === 'frozen',
  );
});

test('one active capture at a time; stale recording auto-heals', async () => {
  const a = await createCapture({ title: 'A' });
  await activateCapture(a.id);
  await assert.rejects(() => createCapture({ title: 'B' }),
    (e: CaptureError) => e.status === 409);

  // Age the active capture past the stale window: the activity clock
  // is the manifest FILE MTIME (arrival time — audit 2026-07-09 #11),
  // so backdate both the stamp and the mtime.
  const manifestPath = path.join(dir, a.id, 'manifest.json');
  const m = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  m.started_at = Date.now() - 11 * 60 * 1000;
  await fs.writeFile(manifestPath, JSON.stringify(m));
  const old = new Date(Date.now() - 11 * 60 * 1000);
  await fs.utimes(manifestPath, old, old);

  const b = await createCapture({ title: 'B' });   // heals A, starts B
  assert.equal(b.status, 'pending');
  // Segment-less husk → 'failed' (a capture WITH audio heals to
  // 'complete' instead — see the dedicated test below).
  assert.equal((await getCapture(a.id)).status, 'failed');
});

test('patch: rename, re-link, diarize toggle; diarize frozen after finish', async () => {
  const m = await createCapture({ title: 'Meeting 2026-07-08' });
  await activateCapture(m.id);
  const p1 = await patchCapture(m.id, { title: 'Q7 fundraise sync', linkedChat: 'parley:xyz' });
  assert.equal(p1.title, 'Q7 fundraise sync');
  assert.equal(p1.linked_chat, 'parley:xyz');
  const p2 = await patchCapture(m.id, { diarize: false });
  assert.equal(p2.diarize, false);

  await stopCapture(m.id);
  await assert.rejects(() => patchCapture(m.id, { diarize: true }),
    (e: CaptureError) => e.status === 409);
  // Rename after finish stays allowed (annotate-later covers history).
  const p3 = await patchCapture(m.id, { title: 'Renamed later' });
  assert.equal(p3.title, 'Renamed later');
});

// The "mark this moment" button was removed (2026-12-25). An iPhone app
// built before that still drains marks it queued, and reads any 4xx as
// terminal ("Meeting sync paused"), which would strand the meeting's
// /stop. So the retired route must answer 200 in every state, store
// nothing, and leave old recordings' marks alone.
test('retired POST /marks: an old client is answered 200, nothing is stored', async () => {
  const { handleCaptureMark } = await import('../capture.ts');
  const { Readable } = await import('node:stream');
  const mkReq = (body: string) => {
    const r: any = Readable.from([Buffer.from(body)]);
    r.headers = { 'content-type': 'application/json', 'x-parley-client': 'native-recorder' };
    return r;
  };
  const mkRes = () => {
    let status = 0; let payload = '';
    return {
      writeHead(code: number) { status = code; return this; },
      end(b?: string) { payload = b || ''; },
      get status() { return status; },
      get body() { return payload ? JSON.parse(payload) : null; },
    } as any;
  };
  const post = async (id: string, body = '{"t_ms":61500}') => {
    const res = mkRes();
    await handleCaptureMark(mkReq(body), res, id);
    return res;
  };
  const m = await createCapture({});
  assert.equal(m.marks, undefined, 'new captures carry no marks field');
  for (const step of ['pending', 'recording', 'stopped']) {
    if (step === 'recording') await activateCapture(m.id);
    if (step === 'stopped') await stopCapture(m.id);
    const res = await post(m.id);
    assert.equal(res.status, 200, `${step}: an old client's mark must not be refused`);
    assert.deepEqual(res.body, { ok: true, ignored: true });
    assert.equal((await getCapture(m.id)).marks, undefined, `${step}: nothing is stored`);
  }
  assert.equal((await post(m.id, 'not json')).status, 200, 'even a malformed body is tolerated');

  // A recording made before the removal keeps its marks untouched.
  const old = await createCapture({});
  const mp = path.join(dir, old.id, 'manifest.json');
  const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
  raw.marks = [{ t_ms: 5000 }];
  await fs.writeFile(mp, JSON.stringify(raw));
  await post(old.id, '{"t_ms":9000}');
  assert.deepEqual((await getCapture(old.id)).marks, [{ t_ms: 5000 }]);
});

test('id validation rejects traversal shapes', async () => {
  await assert.rejects(() => getCapture('../../etc/passwd' as any),
    (e: CaptureError) => e.status === 400);
  await assert.rejects(() => getCapture('cap_123_zzzzzz'),
    (e: CaptureError) => e.status === 400);
});

test('list: newest-first, torn manifest skipped not fatal', async () => {
  const a = await createCapture({ title: 'first' });
  await stopCapture(a.id);
  await new Promise((r) => setTimeout(r, 5));
  const b = await createCapture({ title: 'second' });
  await stopCapture(b.id);

  // Torn manifest: directory exists, manifest unreadable.
  const tornId = `cap_${Date.now()}_aaaaaa`;
  await fs.mkdir(path.join(dir, tornId), { recursive: true });
  await fs.writeFile(path.join(dir, tornId, 'manifest.json'), '{not json');

  const rows = await listCaptures();
  assert.deepEqual(rows.map((r) => r.title), ['second', 'first']);
});

test('stop is idempotent', async () => {
  const m = await createCapture({});
  const s1 = await stopCapture(m.id);
  const s2 = await stopCapture(m.id);
  assert.equal(s1.ended_at, s2.ended_at);
});

test('deleteCapture refuses segment-bearing captures; discard → purge is the removal lane', async () => {
  const a = await createCapture({ title: 'Keep' });
  await activateCapture(a.id);
  await stopCapture(a.id);
  const b = await createCapture({ title: 'Discard' });
  await putSegment(b.id, 0, Buffer.from('bytes'), { t0Ms: 0, mime: 'audio/mp4' });

  const { deleteCapture } = await import('../capture.ts');
  // Hard delete of real audio is impossible (2026-08-18 postmortem) —
  // this exact call erased a 20-minute meeting. Legacy DELETE is
  // safety-mapped to the soft discard: tombstone, audio intact.
  await deleteCapture(b.id);
  assert.equal((await getCapture(b.id)).status, 'discarded');
  await fs.access(path.join(dir, b.id, 'seg', '0.m4a'));

  // The deliberate second step removes it for real.
  await purgeCapture(b.id, { reason: 'test cleanup' });
  await assert.rejects(() => getCapture(b.id), (e: CaptureError) => e.status === 404);
  await assert.rejects(
    () => putSegment(b.id, 1, Buffer.from('late'), { t0Ms: 45_000, mime: 'audio/mp4' }),
    (e: CaptureError) => e.status === 404,
  );
  const rows = await listCaptures();
  assert.deepEqual(rows.map((r) => r.title), ['Keep']);
  await assert.rejects(() => fs.access(path.join(dir, b.id)), 'directory must be gone');
});

// ── Audit 2026-07-09 regressions ───────────────────────────────────────

test('concurrent putSegment: every segment lands in the manifest (per-id lock)', async () => {
  const m = await createCapture({ title: 'Parallel' });
  // Five parallel uploads — pre-lock, read-modify-write lost entries.
  await Promise.all([0, 1, 2, 3, 4].map((seq) =>
    putSegment(m.id, seq, Buffer.from(`bytes-${seq}`), { t0Ms: seq * 45_000, mime: 'audio/mp4' })));
  const after = await getCapture(m.id);
  assert.deepEqual(after.segments.map((s) => s.seq), [0, 1, 2, 3, 4]);
});

test('concurrent createCapture: one-active rule holds (global lock + supersede)', async () => {
  // Two-phase semantics: both creates mint PENDING placeholders (the
  // serialized second one supersedes the first — failed in place), so
  // at most ONE can ever activate into a real recording.
  const results = await Promise.allSettled([
    createCapture({ title: 'X' }), createCapture({ title: 'Y' }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled')
    .map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof createCapture>>>).value);
  assert.equal(ok.length, 2);
  const activations = await Promise.allSettled(ok.map((m) => activateCapture(m.id)));
  const activated = activations.filter((r) => r.status === 'fulfilled');
  const refused = activations.filter((r) => r.status === 'rejected');
  assert.equal(activated.length, 1);
  assert.equal(refused.length, 1);
  // And a fresh create is now blocked by the one that activated.
  await assert.rejects(() => createCapture({ title: 'Z' }),
    (e: CaptureError) => e.status === 409);
});

test('stale heal COMPLETES a segment-bearing capture (audio is a meeting, not a failure)', async () => {
  const a = await createCapture({ title: 'CrashMid' });
  await putSegment(a.id, 0, Buffer.from('real audio'), { t0Ms: 0, mime: 'audio/mp4' });
  // Age it: stale-heal reads the manifest mtime, so backdate the file.
  const mp = path.join(dir, a.id, 'manifest.json');
  const old = new Date(Date.now() - 11 * 60 * 1000);
  await fs.utimes(mp, old, old);
  const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
  raw.started_at = Date.now() - 12 * 60 * 1000;
  await fs.writeFile(mp, JSON.stringify(raw));
  await fs.utimes(mp, old, old);

  const b = await createCapture({ title: 'Next' });
  assert.equal(b.status, 'pending');
  assert.equal((await getCapture(a.id)).status, 'complete');   // NOT 'failed'
});

test('capture_control rejects unknown actions with 400 (no default-to-start)', async () => {
  const { handleCaptureControl } = await import('../capture.ts');
  const { Readable } = await import('node:stream');
  const mkReq = (body: string) => {
    const r: any = Readable.from([Buffer.from(body)]);
    r.headers = {};
    return r;
  };
  const mkRes = () => {
    let status = 0; let payload = '';
    return {
      writeHead(code: number) { status = code; return this; },
      end(b?: string) { payload = b || ''; },
      get status() { return status; },
      get body() { return payload; },
    } as any;
  };
  const bad = mkRes();
  await handleCaptureControl(mkReq('{}'), bad);
  assert.equal(bad.status, 400);

  const typo = mkRes();
  await handleCaptureControl(mkReq('{"action":"begin"}'), typo);
  assert.equal(typo.status, 400);

  const good = mkRes();
  await handleCaptureControl(mkReq('{"action":"stop"}'), good);
  assert.equal(good.status, 202);
});

// ── Segment-upload headers are genuinely read ──────────────────────────
//
// x-parley-t0-ms places the segment on the capture timeline (a 0
// fallback would stack every segment at capture start, scrambling
// transcript timing + mark alignment) and x-parley-sha256 is a real
// integrity check, not merely tolerated.
test('segment upload reads x-parley-* headers', async () => {
  const { handleCaptureSegment } = await import('../capture.ts');
  const { Readable } = await import('node:stream');
  const mkRes = () => {
    let status = 0;
    let body: unknown;
    return {
      writeHead(code: number) { status = code; return this; },
      setHeader() { /* noop */ },
      end(data: string) { body = JSON.parse(data); },
      get body() { return body; },
      get status() { return status; },
    } as any;
  };
  const mkReq = (body: Buffer, headers: Record<string, string>) => {
    const r: any = Readable.from([body]);
    r.headers = { 'content-type': 'audio/mp4', ...headers };
    return r;
  };

  const cap = await createCapture({ title: 'Header client', linkedChat: null });
  await activateCapture(cap.id);

  const bytes = Buffer.from('bundle-segment');
  const res = mkRes();
  await handleCaptureSegment(
    mkReq(bytes, {
      'x-parley-t0-ms': '45000',
      'x-parley-sha256': sha(bytes),
    }),
    res, cap.id, '0',
  );
  assert.equal(res.status, 200);
  const after = await getCapture(cap.id);
  assert.equal(after.segments[0].t0_ms, 45_000,
    'x-parley-t0-ms must survive — a 0 fallback scrambles transcript timing');
  assert.equal(after.segments[0].sha256, sha(bytes));

  // A sha256 that does NOT match must be rejected (409) — proving the
  // header is genuinely read, not merely tolerated.
  const mismatch = mkRes();
  await handleCaptureSegment(
    mkReq(Buffer.from('other-bytes'), { 'x-parley-sha256': sha(Buffer.from('not-these')) }),
    mismatch, cap.id, '1',
  );
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, 'sha_mismatch');
  assert.match(mismatch.body.message, /sha256 mismatch/);
  assert.equal(mismatch.body.error, mismatch.body.message);

  const replay = mkRes();
  await handleCaptureSegment(mkReq(bytes, {}), replay, cap.id, '0');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.code, 'duplicate');
  assert.equal(replay.body.duplicate, true);

  await stopCapture(cap.id);
  const frozen = mkRes();
  await handleCaptureSegment(mkReq(bytes, {}), frozen, cap.id, '1');
  assert.equal(frozen.status, 409);
  assert.equal(frozen.body.code, 'frozen');
  assert.match(frozen.body.error, /frozen/);
  assert.equal(frozen.body.message, frozen.body.error);
});

// ── GET /captures/{id}/transcript — the stale-doc heal path ───────────
//
// The finished doc_show push is a ONE-SHOT SSE envelope: a client not
// connected when the meeting ended misses it and its persisted shelf
// doc stays "(live)" forever ("Meeting 2026-08-24 (live)" regression
// 2026-08-26 — same missed-envelope class as the answered-question
// replay bug fixed 2026-08-25). This endpoint is the pull-based truth
// clients reconcile against.

test('transcript endpoint: content for finished captures, 404s, discarded tombstone shape', async () => {
  const { handleCaptureTranscript, transcriptFilePath } = await import('../capture.ts');
  const mkRes = () => {
    let status = 0; let payload = '';
    return {
      writeHead(code: number) { status = code; return this; },
      end(b?: string) { payload = b || ''; },
      get status() { return status; },
      get body() { return JSON.parse(payload || '{}'); },
    } as any;
  };
  const req = {} as any;   // handler ignores the request

  // Unknown capture → 404 (never a torn 200 the client would trust).
  const unknown = mkRes();
  await handleCaptureTranscript(req, unknown, 'cap_1_ffffff');
  assert.equal(unknown.status, 404);

  const cap = await createCapture({ title: 'Meeting 2026-08-24', linkedChat: null });
  await activateCapture(cap.id);
  await putSegment(cap.id, 0, Buffer.from('audio'), { t0Ms: 0, mime: 'audio/mp4' });

  // Finished capture but transcript.md never landed (transcription-less
  // install) → 404: the client drops its shelf entry rather than keep a
  // "(live)" lie pointing at nothing.
  await stopCapture(cap.id);
  const noFile = mkRes();
  await handleCaptureTranscript(req, noFile, cap.id);
  assert.equal(noFile.status, 404);

  // Transcript on disk → the full heal payload.
  const body = '# Meeting 2026-08-24\n\n**[+0:00]** final words.';
  await fs.writeFile(transcriptFilePath(cap.id), body);
  const ok = mkRes();
  await handleCaptureTranscript(req, ok, cap.id);
  assert.equal(ok.status, 200);
  // duration_ms rides along (meeting length without loading audio,
  // 2026-09-19) — wall-clock derived, so assert its type, not its value.
  // path / chat_id / started_at ride along too (reopen support,
  // 2026-10-09): assert them by shape, the rest exactly. The placeholder
  // title comes back time-suffixed (displayTitle) so same-day meetings
  // are distinguishable on the shelf.
  const { duration_ms: okDurationMs, path: okPath, chat_id: okChat, started_at: okStart, ...okBody } = ok.body;
  assert.equal(typeof okDurationMs, 'number');
  assert.equal(okPath, transcriptFilePath(cap.id));
  assert.equal(okChat, null);
  assert.equal(typeof okStart, 'number');
  assert.deepEqual(okBody, {
    capture_id: cap.id,
    status: 'complete',
    title: `Meeting 2026-08-24 ${String(new Date(cap.started_at).getHours()).padStart(2, '0')}:${String(new Date(cap.started_at).getMinutes()).padStart(2, '0')}`,
    format: 'markdown',
    content: body,
  });

  // Discarded (Recently Deleted) → status + title WITHOUT content: the
  // client should drop the doc, not resurrect deleted words.
  await discardCapture(cap.id);
  const gone = mkRes();
  await handleCaptureTranscript(req, gone, cap.id);
  assert.equal(gone.status, 200);
  assert.equal(gone.body.status, 'discarded');
  assert.equal(gone.body.content, undefined);
});


// ── Stall detection (incident 2026-08-27) ─────────────────────────────
// An hour-long meeting produced ZERO segments. The server could see at
// 14:10 that no audio had ever arrived; it stayed silent until the
// 10-minute heal at 14:18 and told the user nothing at all, so the phone
// showed a healthy running timer until 15:30 and the meeting was lost.
// The sweep now warns — minutes earlier, and out loud — WITHOUT taking
// the terminal decision away from the existing heal.

async function readManifestRaw(d: string, id: string): Promise<any> {
  return JSON.parse(await fs.readFile(path.join(d, id, 'manifest.json'), 'utf8'));
}

/** Backdate ONLY the audio clock, leaving the manifest mtime fresh.
 *  That combination is the incident: a capture whose file keeps being
 *  touched while no sound arrives. */
async function backdateAudio(d: string, id: string, ms: number): Promise<void> {
  const file = path.join(d, id, 'manifest.json');
  const m = JSON.parse(await fs.readFile(file, 'utf8'));
  m.activated_at = Date.now() - ms;
  if (m.last_segment_at) m.last_segment_at = Date.now() - ms;
  await fs.writeFile(file, JSON.stringify(m));
}

test('stall: a live recording with no audio for 2m is flagged, audited and left recording', async () => {
  const c = await createCapture({ title: 'Silent meeting' });
  await activateCapture(c.id);
  await backdateAudio(dir, c.id, 3 * 60 * 1000);

  await sweepCaptures();

  const m = await readManifestRaw(dir, c.id);
  assert.ok(m.stalled_since, 'stalled_since should be set by the sweep');
  // Warn, never fail: recovery is still possible and the 10-minute heal
  // owns the terminal verdict. Failing here would destroy a meeting that
  // was about to reconnect.
  assert.equal(m.status, 'recording');

  const audit = await auditRows(c.id);
  assert.ok(audit.some(e => e.action === 'stall-warn'), 'the stall must be audited');
  const delivery = audit.find(e => e.action === 'stall-push');
  assert.equal(delivery?.detail.lane, 'test', 'stall tests must never use the real push transport');
  assert.equal(delivery?.detail.delivered, 0);
});

test('stall: warning is edge-triggered — a second sweep does not re-flag', async () => {
  const c = await createCapture({ title: 'Silent meeting' });
  await activateCapture(c.id);
  await backdateAudio(dir, c.id, 3 * 60 * 1000);

  await sweepCaptures();
  const first = (await readManifestRaw(dir, c.id)).stalled_since;
  await sweepCaptures();
  const second = (await readManifestRaw(dir, c.id)).stalled_since;

  assert.equal(first, second, 'stalled_since must not be rewritten on every sweep');
  const actions = await auditActions(c.id);
  assert.equal(actions.filter(action => action === 'stall-warn').length, 1, 'exactly one stall-warn, not one per sweep');
});

test('stall: an arriving segment clears the flag so a later stall warns again', async () => {
  const c = await createCapture({ title: 'Recovering meeting' });
  await activateCapture(c.id);
  await backdateAudio(dir, c.id, 3 * 60 * 1000);
  await sweepCaptures();
  assert.ok((await readManifestRaw(dir, c.id)).stalled_since);

  const seg = Buffer.from('audio-is-back');
  await putSegment(c.id, 0, seg, { t0Ms: 0, mime: 'audio/mp4', sha256: sha(seg) });
  assert.equal((await readManifestRaw(dir, c.id)).stalled_since, undefined,
    'a segment must clear the stall flag');

  // ...and a NEW stall must be able to warn again.
  await backdateAudio(dir, c.id, 3 * 60 * 1000);
  await sweepCaptures();
  assert.ok((await readManifestRaw(dir, c.id)).stalled_since, 'a second stall must re-warn');
  const actions = await auditActions(c.id);
  assert.equal(actions.filter(action => action === 'stall-warn').length, 2);
});

test('stall: a chatty-but-silent client cannot mask the stall by touching the manifest', async () => {
  // THE TRAP. lastActivityMs() reads the manifest MTIME, which
  // patches and health pings all move. Keying the stall detector on that
  // would let a client that is talking to the server while producing no
  // sound look perfectly healthy — which is the exact failure being
  // detected. The detector reads last_segment_at instead; this test is
  // what stops someone "simplifying" it back.
  const c = await createCapture({ title: 'Chatty but silent' });
  await activateCapture(c.id);
  await backdateAudio(dir, c.id, 3 * 60 * 1000);

  // Non-audio traffic: two renames. Both rewrite the
  // manifest, so its mtime is now fresh while no audio has EVER arrived.
  await patchCapture(c.id, { title: 'Chatty but silent (renamed)' });
  await patchCapture(c.id, { title: 'Chatty but silent (renamed twice)' });
  await backdateAudio(dir, c.id, 3 * 60 * 1000);   // keep audio clock old

  await sweepCaptures();

  const m = await readManifestRaw(dir, c.id);
  assert.ok(m.stalled_since,
    'manifest activity is NOT audio — a renamed, silent capture must still stall');
  assert.equal(m.segments.length, 0);
});

test('stall: healthy audio never trips the detector', async () => {
  const c = await createCapture({ title: 'Healthy meeting' });
  await activateCapture(c.id);
  const seg = Buffer.from('fresh-audio');
  await putSegment(c.id, 0, seg, { t0Ms: 0, mime: 'audio/mp4', sha256: sha(seg) });

  await sweepCaptures();

  const m = await readManifestRaw(dir, c.id);
  assert.equal(m.stalled_since, undefined, 'recent audio must not be flagged');
  assert.equal(m.status, 'recording');
});

// ── offline-first meeting mode (2026-10-05) ───────────────────────────

test('client-minted id: create adopts it verbatim; a replay returns the same capture (created=false)', async () => {
  const { createOrGetCapture } = await import('../capture.ts');
  const first = await createOrGetCapture({ id: 'cap_1700000000000_abcdef', title: 'Room with no wifi', linkedChat: 'parley:x', mintedSession: true });
  assert.equal(first.created, true);
  assert.equal(first.manifest.id, 'cap_1700000000000_abcdef');
  assert.equal(first.manifest.minted_session, true);
  await activateCapture(first.manifest.id);
  const again = await createOrGetCapture({ id: 'cap_1700000000000_abcdef', title: 'ignored' });
  assert.equal(again.created, false);
  assert.equal(again.manifest.status, 'recording');       // untouched by the replay
  assert.equal(again.manifest.title, 'Room with no wifi');
  // The one-active rule does not fire on the replay of the active capture itself.
  await assert.rejects(createCapture({ title: 'Someone else' }), (e: any) => e.status === 409);
});

test('client-minted id must have the server shape (path safety)', async () => {
  const { createOrGetCapture } = await import('../capture.ts');
  await assert.rejects(createOrGetCapture({ id: '../etc' }), (e: any) => e.status === 400);
  await assert.rejects(createOrGetCapture({ id: 'cap_x_zz' }), (e: any) => e.status === 400);
});

async function ageOut(id: string): Promise<void> {
  const mp = path.join(dir, id, 'manifest.json');
  const old = new Date(Date.now() - 11 * 60 * 1000);
  const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
  raw.started_at = Date.now() - 12 * 60 * 1000;
  await fs.writeFile(mp, JSON.stringify(raw));
  await fs.utimes(mp, old, old);
}

test('offline meeting: stale-heal marks healed_by_sweep; a late segment REOPENS instead of freezing; stop closes it', async () => {
  const a = await createCapture({ title: 'Conference room' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('first 45s'), { t0Ms: 0, mime: 'audio/mp4' });
  await ageOut(a.id);
  await sweepCaptures();
  let m = await getCapture(a.id);
  assert.equal(m.status, 'complete');
  assert.equal(m.healed_by_sweep, true);

  // The phone comes back online an hour later with the rest of the meeting.
  await putSegment(a.id, 1, Buffer.from('second 45s'), { t0Ms: 45_000, mime: 'audio/mp4' });
  m = await getCapture(a.id);
  assert.equal(m.status, 'recording');
  assert.equal(m.ended_at, null);
  assert.equal(m.healed_by_sweep, undefined);
  assert.equal(m.segments.length, 2);

  // The client's deferred /stop lands → a real, client-decided completion.
  const stopped = await stopCapture(a.id);
  assert.equal(stopped.status, 'complete');
  assert.equal(stopped.healed_by_sweep, undefined);
  // …after which late segments ARE frozen (the user said stop).
  await assert.rejects(
    putSegment(a.id, 2, Buffer.from('tail'), { t0Ms: 90_000, mime: 'audio/mp4' }),
    (e: any) => e.status === 409 && /frozen/.test(e.message),
  );
});

test('zero segments on the server but audio on the device (health) → stale heal keeps the capture reopenable, never failed', async () => {
  // Regression: 83 segments sealed on the phone over 63 minutes, none
  // reached the server. The old heal failed the "husk"; the phone's late
  // uploads would then have been frozen out (409) and parked for good.
  const a = await createCapture({ title: 'Cellular meeting' });
  await activateCapture(a.id);
  // The field's last ping: the user had stopped, the recorder was gone,
  // 83 segments sealed on the device, none delivered.
  await recordHealth(a.id, { phase: 'finishing', recorder_state: 'none', chunks: 37268, sealed_segments: 83, pending_uploads: 82 });
  await ageOut(a.id);
  await sweepCaptures();
  let m = await getCapture(a.id);
  assert.equal(m.status, 'complete', 'provisionally complete, not failed');
  assert.equal(m.healed_by_sweep, true);
  // The phone reaches WiFi an hour later and drains.
  await putSegment(a.id, 0, Buffer.from('first 45s'), { t0Ms: 0, mime: 'audio/mp4' });
  m = await getCapture(a.id);
  assert.equal(m.status, 'recording');
  assert.equal(m.segments.length, 1);
});

test('a truly empty husk (no audio anywhere) still fails — and even that reopens if audio turns up', async () => {
  const a = await createCapture({ title: 'Never recorded' });
  await activateCapture(a.id);
  await ageOut(a.id);
  await sweepCaptures();
  let m = await getCapture(a.id);
  assert.equal(m.status, 'failed');
  assert.equal(m.healed_by_sweep, true);
  await putSegment(a.id, 0, Buffer.from('surprise'), { t0Ms: 0, mime: 'audio/mp4' });
  m = await getCapture(a.id);
  assert.equal(m.status, 'recording');
  assert.equal(m.failed_reason, undefined);
});

test('a capture the USER stopped stays frozen — reopen is only for the sweep verdict', async () => {
  const a = await createCapture({ title: 'Normal' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('x'), { t0Ms: 0, mime: 'audio/mp4' });
  await stopCapture(a.id);
  await assert.rejects(
    putSegment(a.id, 1, Buffer.from('y'), { t0Ms: 45_000, mime: 'audio/mp4' }),
    (e: any) => e.status === 409 && /frozen/.test(e.message),
  );
});

// ── transcript reopen / naming (2026-10-09) ───────────────────────────

function fakeRes() {
  const chunks: Buffer[] = [];
  let statusCode = 0;
  let headers: Record<string, unknown> = {};
  let resolveDone: () => void;
  const done = new Promise<void>((r) => { resolveDone = r; });
  const res: any = {
    writeHead(code: number, h: Record<string, unknown>) { statusCode = code; headers = h || {}; return res; },
    write(c: any) { chunks.push(Buffer.from(c)); return true; },
    end(c?: any) { if (c) chunks.push(Buffer.from(c)); resolveDone(); },
    on() { return res; }, once() { return res; }, emit() { return false; },
    get status() { return statusCode; },
    get headers() { return headers; },
    get body() { return Buffer.concat(chunks); },
    done,
  };
  return res;
}

test('displayTitle: a placeholder gets its start time; a real title is untouched', async () => {
  const { displayTitle } = await import('../capture.ts');
  const at = new Date(2026, 9, 8, 15, 3).getTime();
  assert.equal(displayTitle({ title: 'Meeting 2026-10-08', started_at: at }), 'Meeting 2026-10-08 15:03');
  assert.equal(displayTitle({ title: 'NEA IC prep', started_at: at }), 'NEA IC prep');
  assert.equal(displayTitle({ title: '', started_at: at }), 'Meeting');
});

test('patch fires onPatched; the transcript endpoint carries path/chat_id for reopen', async () => {
  const { patchCapture, setCaptureHooks, handleCaptureTranscript, transcriptFilePath } = await import('../capture.ts');
  const patched: string[] = [];
  setCaptureHooks({ onPatched(m) { patched.push(m.title); } });
  const c = await createCapture({ title: 'Meeting 2026-10-08', linkedChat: 'parley:abc' });
  await activateCapture(c.id);
  await putSegment(c.id, 0, Buffer.from('x'), { t0Ms: 0, mime: 'audio/mp4' });
  await patchCapture(c.id, { title: 'Sample project call' });
  assert.deepEqual(patched, ['Sample project call']);
  await fs.mkdir(path.dirname(transcriptFilePath(c.id)), { recursive: true });
  await fs.writeFile(transcriptFilePath(c.id), '# Sample project call\n\nwords');
  const res = fakeRes();
  await handleCaptureTranscript({} as any, res, c.id);
  await res.done;
  const body = JSON.parse(res.body.toString());
  assert.equal(body.title, 'Sample project call');
  assert.equal(body.path, transcriptFilePath(c.id));
  assert.equal(body.chat_id, 'parley:abc');
  assert.equal(typeof body.started_at, 'number');
  setCaptureHooks(null);
});

test('PATCH rename_session renames the linked chat through the seam', async () => {
  const { handleCapturePatch, __setRenameSessionForTests } = await import('../capture.ts');
  const renames: [string, string][] = [];
  __setRenameSessionForTests(async (chatId, title) => { renames.push([chatId, title]); return true; });
  const c = await createCapture({ title: 'Meeting 2026-10-08', linkedChat: 'parley:abc' });
  const { Readable } = await import('node:stream');
  const req: any = Readable.from([Buffer.from(JSON.stringify({ title: 'Squarepeg IC', rename_session: true }))]);
  req.headers = {};
  const res = fakeRes();
  await handleCapturePatch(req, res, c.id);
  await res.done;
  const body = JSON.parse(res.body.toString());
  assert.equal(body.capture.title, 'Squarepeg IC');
  assert.equal(body.session_titled, true);
  assert.deepEqual(renames, [['parley:abc', 'Squarepeg IC']]);
});

// ── stale heal goes through the pipeline; reopen keeps a speaker pass (2026-10-09) ──

test('stale heal of a segment-bearing capture claims the pipeline (transcribing → finalize), not a bare complete', async () => {
  const { setCaptureHooks, finalizeCapture } = await import('../capture.ts');
  const events: string[] = [];
  setCaptureHooks({
    onStopRequested(m: CaptureManifest) { events.push(`claim:${m.status}`); return true; },
    onStopCommitted(m: CaptureManifest) { events.push(`committed:${m.status}`); void finalizeCapture(m.id); },
  });
  const a = await createCapture({ title: 'Stalled' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('x'), { t0Ms: 0, mime: 'audio/mp4' });
  await ageOut(a.id);
  await sweepCaptures();
  assert.deepEqual(events, ['claim:recording', 'committed:transcribing']);
  // The hook's finalize waits for the sweep to release the capture lock
  // (fire-and-forget, like the real pipeline) — poll for it.
  let m = await getCapture(a.id);
  for (let i = 0; i < 50 && m.status !== 'complete'; i++) {
    await new Promise((r) => setTimeout(r, 10));
    m = await getCapture(a.id);
  }
  assert.equal(m.status, 'complete');          // the (test) pipeline finalized it
  assert.equal(m.healed_by_sweep, true);       // late segments may still reopen it
  setCaptureHooks(null);
});

test('markCapture stamps and clears diarized_at / ingested_at', async () => {
  const { markCapture } = await import('../capture.ts');
  const a = await createCapture({ title: 'Marks' });
  let m = await markCapture(a.id, { diarized_at: 123, ingested_at: 456 });
  assert.equal(m.diarized_at, 123); assert.equal(m.ingested_at, 456);
  m = await markCapture(a.id, { diarized_at: null });
  assert.equal(m.diarized_at, undefined); assert.equal(m.ingested_at, 456);
  // Ingest coverage stamps (2026-10-09 re-ingest after an offline reopen).
  m = await markCapture(a.id, { ingested_segments: 33, ingested_duration_ms: 1_485_000 });
  assert.equal(m.ingested_segments, 33); assert.equal(m.ingested_duration_ms, 1_485_000);
  m = await markCapture(a.id, { ingested_segments: null });
  assert.equal(m.ingested_segments, undefined); assert.equal(m.ingested_duration_ms, 1_485_000);
});

test('endedAtFor: a stalled capture ends at its last AUDIO (t0-based), a normal stop ends now', async () => {
  const { endedAtFor } = await import('../capture.ts');
  const now = 10_000_000;
  const segs = (...t0s: number[]) => t0s.map((t0_ms, seq) => ({ seq, t0_ms, bytes: 1, mime: 'audio/mp4', sha256: '' })) as any;
  // Started at 1,000,000; audio through t0=2,700,000 (+45s) → ends 3,745,000, however late it arrived.
  assert.equal(endedAtFor({ started_at: 1_000_000, stalled_since: 5_000_000, segments: segs(0, 2_700_000) }, now), 3_745_000);
  assert.equal(endedAtFor({ started_at: 9_990_000, stalled_since: 9_995_000, segments: segs(0) }, now), now);   // never in the future
  assert.equal(endedAtFor({ started_at: 1_000_000, segments: segs(0, 2_700_000) }, now), now);                   // no stall → stop time
  assert.equal(endedAtFor({ started_at: 1_000_000, stalled_since: 2_000_000, segments: [] }, now), now);        // nothing recorded
});

// ── upload backlog is not a dead phone (slow upload) ────────────
// The phone recorded all 63 minutes; the uplink fell 12 then 26 minutes
// behind; the sweep, trusting only the server's audio clock, healed the
// capture at 24:45 and the ingest summarised a quarter of the meeting.

function healthPing(chunks: number, extra: Record<string, unknown> = {}) {
  return {
    phase: 'recording', recorder_state: 'recording', track_ready_state: 'live',
    track_muted: false, track_enabled: true, chunks, last_chunk_age_ms: 200,
    pending_uploads: 12, sealed_segments: 20, mime: 'audio/mp4', ...extra,
  };
}

async function auditRows(id: string) {
  await Promise.all(warnings);
  return (await readCaptureAudit()).filter(e => e.capture_id === id);
}

async function auditActions(id: string): Promise<string[]> {
  return (await auditRows(id)).map(e => e.action);
}

test('backlogged but recording: a fresh ping with a moving chunk counter blocks both the stall warning and the heal', async () => {
  const { recordHealth } = await import('../capture.ts');
  const a = await createCapture({ title: 'Workshop' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('first 45s'), { t0Ms: 0, mime: 'audio/mp4' });
  await ageOut(a.id);                       // no audio reached us for 11 minutes
  {
    // …on the AUDIO clock too (ageOut only ages the manifest mtime).
    const mp = path.join(dir, a.id, 'manifest.json');
    const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
    raw.last_segment_at = Date.now() - 11 * 60 * 1000;
    const old = new Date(Date.now() - 11 * 60 * 1000);
    await fs.writeFile(mp, JSON.stringify(raw));
    await fs.utimes(mp, old, old);
  }
  await recordHealth(a.id, healthPing(100) as any);
  await recordHealth(a.id, healthPing(140) as any);   // counter moved: audio is being captured
  await sweepCaptures();
  const m = await getCapture(a.id);
  assert.equal(m.status, 'recording', 'must not heal a phone that is still recording');
  assert.equal(m.stalled_since, undefined, 'must not warn "may not be recording"');
  const actions = await auditActions(a.id);
  assert.ok(actions.includes('heal-deferred'));
  assert.ok(!actions.includes('stale-heal') && !actions.includes('stall-warn'));
  // The deferral is audited once, not every sweep.
  await recordHealth(a.id, healthPing(180) as any);
  await sweepCaptures();
  assert.equal((await auditActions(a.id)).filter((x) => x === 'heal-deferred').length, 1);
});

test('a frozen chunk counter is not proof: a stuck-but-pinging client still heals', async () => {
  const { recordHealth } = await import('../capture.ts');
  const a = await createCapture({ title: 'Stuck recorder' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('x'), { t0Ms: 0, mime: 'audio/mp4' });
  await recordHealth(a.id, healthPing(100) as any);
  // Backdate "advanced" past the proof window, then ping again with the SAME count.
  const hp = path.join(dir, a.id, 'health.json');
  const h = JSON.parse(await fs.readFile(hp, 'utf8'));
  h.chunks_advanced_at = Date.now() - 5 * 60 * 1000;
  await fs.writeFile(hp, JSON.stringify(h));
  await recordHealth(a.id, healthPing(100) as any);
  await ageOut(a.id);
  await sweepCaptures();
  assert.equal((await getCapture(a.id)).status, 'complete', 'a recorder that is not producing audio is the case the heal exists for');
});

test('no pings, a stale ping, or a stopped recorder all fall back to the audio-clock heal', async () => {
  const { recordHealth, clientProvablyRecording } = await import('../capture.ts');
  const a = await createCapture({ title: 'Phone died' });
  await activateCapture(a.id);
  await putSegment(a.id, 0, Buffer.from('x'), { t0Ms: 0, mime: 'audio/mp4' });
  assert.equal(await clientProvablyRecording(a.id), false, 'no health file');
  await recordHealth(a.id, healthPing(10) as any);
  await recordHealth(a.id, healthPing(20) as any);
  assert.equal(await clientProvablyRecording(a.id), true);
  assert.equal(await clientProvablyRecording(a.id, Date.now() + 120_000), false, 'pings stopped two minutes ago');
  await recordHealth(a.id, healthPing(30, { recorder_state: 'inactive' }) as any);
  assert.equal(await clientProvablyRecording(a.id), false, 'recorder not running');
  await recordHealth(a.id, healthPing(40, { track_ready_state: 'ended' }) as any);
  assert.equal(await clientProvablyRecording(a.id), false, 'mic track ended');
  await ageOut(a.id);
  await sweepCaptures();
  assert.equal((await getCapture(a.id)).status, 'complete');
});

test('stall: the warning is handed to the push lane naming the meeting, and its delivery is audited', async () => {
  const sent: any[] = [];
  __setStallNotifierForTest(async (payload) => { sent.push(payload); return { lane: 'test', delivered: 1, native: 1 }; }, warnings);
  const c = await createCapture({ title: 'Board meeting' });
  await activateCapture(c.id);
  await patchCapture(c.id, { linkedChat: 'parley:chat-stall' });
  await backdateAudio(dir, c.id, 3 * 60 * 1000);
  await sweepCaptures();
  const rows = await auditRows(c.id);
  assert.equal(sent.length, 1, 'exactly one warning per stall');
  assert.match(sent[0].title, /Board meeting/);
  assert.match(sent[0].title, /may not be recording/);
  assert.match(sent[0].body, /No audio has reached the server/);
  assert.equal(sent[0].chat_id, 'parley:chat-stall');
  assert.equal(sent[0].tag, `capture-stall-${c.id}`);
  const line = rows.find(e => e.action === 'stall-push');
  assert.ok(line, 'delivery must be audited');
  assert.equal(line.detail.lane, 'test');
  assert.equal(line.detail.native, 1);
});

test('stall: a push lane that throws is audited as a miss, and the stall itself still stands', async () => {
  __setStallNotifierForTest(async () => { throw new Error('upstream down'); }, warnings);
  const c = await createCapture({ title: 'Quiet room' });
  await activateCapture(c.id);
  await backdateAudio(dir, c.id, 3 * 60 * 1000);
  await sweepCaptures();
  const m = await readManifestRaw(dir, c.id);
  assert.ok(m.stalled_since, 'the stall is recorded regardless of the push');
  const line = (await auditRows(c.id)).find(e => e.action === 'stall-push');
  assert.ok(line, 'the miss is audited');
  assert.match(String(line.error), /upstream down/);
});

// ── a recording with a hole in it says so (2026-12-09) ──────────────────
// The two real ledgers of that day: a 39:21 meeting whose audio stops at
// 19:25, and a 1 h 47 breakfast holding two short segments an hour and
// three quarters apart. Both finalized as complete, with a wall-clock
// duration, and the agent discovered the hole by reading the transcript.
test('captureCoverage: finds the missing stretches of the two 2026-12-09 recordings, none in a whole one', async () => {
  const { captureCoverage } = await import('../capture.ts');
  const segs = (...t0s: number[]) => t0s.map((t0_ms, seq) => ({ seq, t0_ms, bytes: 1, mime: 'audio/mp4', sha256: '' })) as any;
  // Two speakers: 26 segments, t0 1 s … 1120 s (one early seal at 361→400), stopped at 2361 s.
  const timelineSample = [1, 46, 91, 136, 181, 226, 271, 316, 361, 400, 445, 490, 535, 580, 625, 670, 715, 760, 805, 850, 895, 940, 985, 1030, 1075, 1120].map((s) => s * 1000);
  const a = captureCoverage({ started_at: 1_000_000, ended_at: 1_000_000 + 2_361_266, segments: segs(...timelineSample) });
  assert.equal(a.gaps.length, 1);
  assert.equal(a.gaps[0].from_ms, 1_165_000);                       // last segment can reach 1120 s + 45 s
  assert.equal(a.gaps[0].to_ms, 2_361_266);
  assert.ok(a.missing_ms > 19 * 60_000 && a.missing_ms < 20 * 60_000, `missing ${a.missing_ms}`);
  // Breakfast: a segment at 0.2 s and one at 6410 s, ended at 6455 s.
  const b = captureCoverage({ started_at: 5_000_000, ended_at: 5_000_000 + 6_455_356, segments: segs(185, 6_410_356) });
  assert.equal(b.gaps.length, 1);
  assert.deepEqual(b.gaps[0], { from_ms: 45_185, to_ms: 6_410_356 });
  assert.ok(b.missing_ms > 105 * 60_000);
  // A whole 5-minute recording: segments every 45 s, stopped 20 s into the last.
  const whole = captureCoverage({ started_at: 0, ended_at: 290_000, segments: segs(100, 45_100, 90_100, 135_100, 180_100, 225_100, 270_100) });
  assert.deepEqual(whole.gaps, []);
  assert.equal(whole.missing_ms, 0);
  // Nothing recorded at all is one gap, the whole meeting.
  const none = captureCoverage({ started_at: 0, ended_at: 600_000, segments: [] });
  assert.deepEqual(none.gaps, [{ from_ms: 0, to_ms: 600_000 }]);
});

test('recordJournal: the native recorder\'s lines are kept verbatim and the turning points reach the audit trail', async () => {
  const { createCapture, recordJournal, readJournal } = await import('../capture.ts');
  const m = await createCapture({ title: 'journal test' } as any);
  const n = await recordJournal(m.id, [
    '2026-12-09T16:47:11.900Z +80ms started rate=48000 ch=1 | cat=AVAudioSessionCategoryPlayAndRecord opts=40 in=MicrophoneBuiltIn out=Speaker app=active',
    '2026-12-09T17:06:15.100Z +1144000ms INTERRUPTED: iOS audio interruption reason=1 | cat=AVAudioSessionCategoryPlayAndRecord opts=40 in=none out=Speaker app=background',
    "2026-12-09T17:06:16.200Z +1145100ms re-acquire failed (retry, attempt 1): The operation couldn’t be completed. [NSOSStatusErrorDomain 561145187 '!rec'] | cat=AVAudioSessionCategoryPlayAndRecord opts=40 in=none out=Speaker app=background",
    '',
    42 as any,
  ]);
  assert.equal(n, 3);
  const lines = await readJournal(m.id);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /INTERRUPTED: iOS audio interruption/);
  const rows = (await readCaptureAudit()).filter((r: any) => r.capture_id === m.id && r.action === 'recorder');
  assert.equal(rows.length, 2, 'the interruption and the failed re-acquire are audit rows; the start line is not');
  assert.match(String(rows[0].reason), /INTERRUPTED/);
});

test('a lost segment acknowledgement replays once, even after stop', async () => {
  const { id } = await createCapture({});
  await activateCapture(id);
  const send = () => putSegment(id, 0, Buffer.from('same'), { mime: 'audio/mp4', t0Ms: 0 });
  await send();
  await stopCapture(id);
  assert.equal((await send()).duplicate, true);
  const { purgeCaptureAudio } = await import('../capture.ts');
  await purgeCaptureAudio(id);
  await assert.rejects(send, { status: 409, code: 'frozen' });
});

test('only one transcribing completion wins, including a failed result', async () => {
  const { setCaptureHooks, finalizeCapture } = await import('../capture.ts');
  setCaptureHooks({ onStopRequested: () => true });
  try {
    const { id } = await createCapture({});
    await activateCapture(id);
    assert.equal(await finalizeCapture(id), false);
    await stopCapture(id);
    assert.equal(await finalizeCapture(id, { failed: true }), true);
    assert.equal(await finalizeCapture(id), false);
    assert.equal((await getCapture(id)).status, 'failed');
  } finally { setCaptureHooks(null); }
});
