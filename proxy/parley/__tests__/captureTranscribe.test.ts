/**
 * Rolling-transcription pipeline tests (capture plan §Phase 2 gate):
 * segment → bridge → seg/<seq>.txt → ordered transcript.md with
 * [MARK]s, out-of-order completion, permanent-failure markers, the
 * stop→transcribing→complete claim flow, ingest dispatch, and boot
 * recovery. Fake bridge fetch + tmp dir; dispatch recorded via the
 * injectable seam. Strip-only TS.
 */
import { test, beforeEach, afterEach } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import {
  initCapture, createCapture, activateCapture, putSegment, stopCapture,
  patchCapture, getCapture, setCaptureHooks, listCaptures, sweepCaptures,
} from '../capture.ts';
import {
  initCaptureTranscription, recoverPendingTranscriptions, rebuildTranscript, appendMeetingReplies,
} from '../captureTranscribe.ts';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-captx-test-'));
  initCapture({ dir });
});

afterEach(() => {
  setCaptureHooks(null);
});

/** A recording made before the "mark this moment" button was removed
 *  (2026-12-25): its manifest carries marks. Nothing writes them any
 *  more, so the fixture writes the manifest directly — before the
 *  pipeline touches it. The transcript must still place them. */
async function legacyMarks(id: string, marks: number[]): Promise<void> {
  const mp = path.join(dir, id, 'manifest.json');
  const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
  raw.marks = marks.map(t_ms => ({ t_ms }));
  await fs.writeFile(mp, JSON.stringify(raw));
}

function fakeBridge(textFor: (seq: number) => string | { status: number }, opts?: { delayMsFor?: (seq: number) => number }) {
  const calls: number[] = [];
  const bodyBySeq = new Map<number, string>();
  let counter = 0;
  const fn = async (_url: any, init?: any): Promise<Response> => {
    // The bridge sees raw audio bytes; our test segments embed their
    // seq as the body text so the fake can route responses.
    const seq = Number(Buffer.from(init.body).toString('utf8').replace('audio-', ''));
    calls.push(seq);
    counter += 1;
    if (opts?.delayMsFor) await new Promise((r) => setTimeout(r, opts.delayMsFor!(seq)));
    const out = textFor(seq);
    if (typeof out === 'object') {
      return new Response(JSON.stringify({ error: 'bridge sad' }), { status: out.status });
    }
    bodyBySeq.set(seq, out);
    return new Response(JSON.stringify({ ok: true, transcript: out }), { status: 200 });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

function wire(bridgeFn: typeof fetch, extra: Record<string, unknown> = {}) {
  const sent: { chatId: string; text: string }[] = [];
  initCaptureTranscription({
    bridgeUrl: 'http://bridge.test',
    fetchFn: bridgeFn,
    pushDebounceMs: 5,
    retryDelayMs: 1,
    dispatchFn: (chatId, text) => { sent.push({ chatId, text }); return true; },
    ...extra,
  });
  return sent;
}

async function seg(id: string, seq: number, t0Ms: number): Promise<void> {
  await putSegment(id, seq, Buffer.from(`audio-${seq}`), { t0Ms, mime: 'audio/mp4' });
}

async function waitFor(cond: () => Promise<boolean>, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timeout');
}

for (const activation of ['explicit', 'first-segment'] as const) {
  test(`recording start is silent (${activation}) while live context remains available`, async () => {
    const { fn } = fakeBridge(() => 'Live meeting words.');
    const pushed: Record<string, any>[] = [];
    const sent = wire(fn, { pushFn: (env: Record<string, unknown>) => pushed.push(env) });
    const m = await createCapture({ title: 'Silent start', linkedChat: 'parley:silent', diarize: false });
    assert.deepEqual(sent, []);
    if (activation === 'explicit') {
      await activateCapture(m.id);
      await activateCapture(m.id); // retries must also remain silent
      await waitFor(async () => pushed.length > 0);
      assert.deepEqual(sent, [], 'activation must not request an agent turn (ack, reply or TTS)');
    }
    await seg(m.id, 0, 0);
    await waitFor(async () => pushed.some((env) => String(env.content).includes('Live meeting words.')));
    assert.deepEqual(sent, [], 'first audio must not request an agent turn');
    assert.equal((await getCapture(m.id)).status, 'recording');
    assert.equal((await listCaptures()).some((cap) => cap.id === m.id && cap.linked_chat === 'parley:silent'), true);
    assert.ok(pushed.every((env) => env.type === 'doc_show'));
    assert.equal(pushed[0].capture_id, m.id);
    assert.match(await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8'), /Live meeting words/);
    await stopCapture(m.id);
    await waitFor(async () => sent.length > 0);
    assert.equal(sent.length, 1, 'finish still dispatches exactly one ingest turn');
    assert.equal(sent[0].chatId, 'parley:silent');
    assert.match(sent[0].text, /finished/);
    assert.match(sent[0].text, /meeting-transcript-ingest/);
  });
}

test('segments → ordered transcript with legacy marks; stop claims, drains, completes, ingests', async () => {
  const { fn } = fakeBridge((seq) => `words of segment ${seq}.`);
  const sent = wire(fn);

  const m = await createCapture({ title: 'Standup', linkedChat: 'parley:mtg', diarize: false });
  await legacyMarks(m.id, [50_000]);
  // NO start-message at create (2026-08-18 postmortem): a pending
  // capture is not a recording — announcing here is the exact false
  // success that hid a 21-minute dead mic.
  assert.equal(sent.length, 0);
  await activateCapture(m.id);
  // Activation retains the live doc without asking the agent to reply.
  assert.equal(sent.length, 0);

  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  await seg(m.id, 2, 90_000);

  await waitFor(async () => {
    try {
      const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
      return t.includes('segment 2');
    } catch { return false; }
  });
  const live = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(live, /recording in progress/);
  const idx = (s: string) => live.indexOf(s);
  assert.ok(idx('segment 0') < idx('segment 1'), 'seq order');
  assert.ok(idx('segment 1') < idx('[MARK 0:50]'), 'mark after covering segment');
  assert.ok(idx('[MARK 0:50]') < idx('segment 2'), 'mark before next segment');
  assert.match(live, /\*\*\[\+0:45\]\*\*/);

  const stopped = await stopCapture(m.id);
  assert.equal(stopped.status, 'transcribing');   // pipeline claimed finalization
  // Wait on the INGEST DISPATCH, not just status: finalize flips
  // 'complete' before the dispatch (rebuild + doc push in between),
  // so polling status alone races under load (flaked in the full
  // suite 2026-07-09).
  await waitFor(async () => sent.length >= 1);
  assert.equal((await getCapture(m.id)).status, 'complete');
  const final = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.doesNotMatch(final, /recording in progress/);
  assert.match(final, /Recorded /);
  // Ingest turn dispatched into the linked chat.
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /finished/);
  assert.match(sent[0].text, /meeting-transcript-ingest/);
});

test('out-of-order bridge completion still yields seq-ordered transcript', async () => {
  // seq 0 is SLOW — finishes long after 1 and 2.
  const { fn } = fakeBridge((seq) => `block ${seq}.`, { delayMsFor: (seq) => (seq === 0 ? 250 : 1) });
  wire(fn);
  const m = await createCapture({ title: 'OOO', diarize: false });
  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  await seg(m.id, 2, 90_000);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.ok(t.indexOf('block 0') < t.indexOf('block 1'));
  assert.ok(t.indexOf('block 1') < t.indexOf('block 2'));
});

test('permanent bridge failure renders a marker and the pipeline moves on', async () => {
  const { fn, calls } = fakeBridge((seq) => (seq === 1 ? { status: 500 } : `fine ${seq}.`));
  wire(fn, { maxAttempts: 2 });
  const m = await createCapture({ title: 'Flaky', diarize: false });
  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  await seg(m.id, 2, 90_000);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /fine 0\./);
  assert.match(t, /transcription failed for this segment/);
  assert.match(t, /fine 2\./);
  assert.equal(calls.filter((s) => s === 1).length, 2);   // maxAttempts respected
});

test('no linked chat → no dispatches; autoIngest=false → no ingest turn', async () => {
  const { fn } = fakeBridge((seq) => `t${seq}`);
  const sent = wire(fn, { autoIngest: false });
  const m = await createCapture({ title: 'Solo', diarize: false });   // linkedChat null
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  assert.equal(sent.length, 0);
});

test('boot recovery: untranscribed segments + parked transcribing capture resume', async () => {
  // Phase 1-style run: NO pipeline hooks — segments stored, then the
  // "proxy restarts" and the pipeline comes up cold.
  const m = await createCapture({ title: 'Resumed', diarize: false });
  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  const stopped = await stopCapture(m.id);
  assert.equal(stopped.status, 'complete');   // no hooks → completed immediately

  // Park it back to 'transcribing' to simulate a restart mid-pipeline.
  const manifestPath = path.join(dir, m.id, 'manifest.json');
  const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  raw.status = 'transcribing';
  await fs.writeFile(manifestPath, JSON.stringify(raw));

  const { fn } = fakeBridge((seq) => `recovered ${seq}.`);
  wire(fn);
  await recoverPendingTranscriptions(listCaptures);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /recovered 0\./);
  assert.match(t, /recovered 1\./);
});

test('rebuildTranscript is idempotent and skips missing tails', async () => {
  const { fn } = fakeBridge((seq) => `x${seq}`);
  wire(fn);
  const m = await createCapture({ title: 'Idem', diarize: false });
  await seg(m.id, 0, 0);
  await waitFor(async () => {
    try { await fs.access(path.join(dir, m.id, 'seg', '0.txt')); return true; }
    catch { return false; }
  });
  const a = await rebuildTranscript(m.id);
  const b = await rebuildTranscript(m.id);
  assert.equal(a, b);
  await stopCapture(m.id);
  // Wait on the ARTIFACT (final header), not status: finalize's tail
  // rebuild runs after 'complete' lands, and a test ending mid-tail
  // races the next test's tmpdir (unhandledRejection flake 2026-07-10).
  await waitFor(async () => {
    try {
      return !/recording in progress/.test(
        await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8'));
    } catch { return false; }
  });
});

// ── Phase 3: diarize pass ──────────────────────────────────────────────

function diarizedBridge(utterances: { speaker: number; start: number; text: string }[] | { status: number }) {
  const calls: string[] = [];
  const fn = async (url: any, init?: any): Promise<Response> => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/v1/transcribe-diarized')) {
      if (!Array.isArray(utterances)) {
        return new Response(JSON.stringify({ error: 'diarize sad' }), { status: utterances.status });
      }
      return new Response(JSON.stringify({ ok: true, utterances }), { status: 200 });
    }
    // Rolling path: echo the segment seq.
    const seq = Number(Buffer.from(init.body).toString('utf8').replace('audio-', ''));
    return new Response(JSON.stringify({ ok: true, transcript: `plain ${seq}.` }), { status: 200 });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

test('diarize=true: stitched audio → speaker-turn transcript REPLACES transcript.md; plain preserved', async () => {
  const { fn, calls } = diarizedBridge([
    { speaker: 0, start: 0.5, text: 'Morning everyone.' },
    { speaker: 0, start: 3.0, text: 'Let us start.' },
    { speaker: 1, start: 6.2, text: 'I have the numbers.' },
    { speaker: 0, start: 61.0, text: 'Great.' },
  ]);
  const stitched: string[][] = [];
  wire(fn, {
    stitchFn: async (files: string[], out: string) => {
      stitched.push(files);
      const { promises: f } = await import('node:fs');
      await f.writeFile(out, 'fake-wav');
      return out;
    },
  });
  const m = await createCapture({ title: 'Diarized', linkedChat: 'parley:d', diarize: true });
  await legacyMarks(m.id, [5_000]);
  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');

  assert.equal(stitched.length, 1);
  assert.equal(stitched[0].length, 2);         // both segments stitched
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /· diarized \(2 speakers\)_/);   // speaker count in the meta line (2026-10-09)
  assert.match(t, /\*\*Speaker 0\*\* \[0:00\]: Morning everyone\. Let us start\./);  // same-speaker turns grouped
  assert.match(t, /\*\*Speaker 1\*\* \[0:06\]: I have the numbers\./);
  assert.ok(t.indexOf('[MARK 0:05]') < t.indexOf('Speaker 1'), 'mark interleaved by time');
  const plain = await fs.readFile(path.join(dir, m.id, 'transcript.plain.md'), 'utf8');
  assert.equal(await rebuildTranscript(m.id), t, 'late rebuild preserves diarized transcript');
  await patchCapture(m.id, { speaker_names: { 0: 'Alex' } });
  assert.match(await rebuildTranscript(m.id), /Alex \(Speaker 0\)/);
  await patchCapture(m.id, { speaker_names: { 0: '' } });
  assert.equal(await rebuildTranscript(m.id), t);
  assert.match(plain, /plain 0\./);            // stitched version preserved
  assert.ok(calls.some((u) => u.includes('/v1/transcribe-diarized')));
});

test('diarize failure falls back to the stitched transcript — meeting never lost', async () => {
  const { fn } = diarizedBridge({ status: 500 });
  wire(fn, {
    stitchFn: async (_files: string[], out: string) => {
      const { promises: f } = await import('node:fs');
      await f.writeFile(out, 'fake-wav');
      return out;
    },
  });
  const m = await createCapture({ title: 'Fallback', diarize: true });
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  // Wait on the ARTIFACT, not status: 'complete' lands one await
  // before finalize's final-header re-render (flaked under suite load
  // 2026-07-09 — same race family as the ingest-dispatch wait above).
  await waitFor(async () => {
    try {
      return !/recording in progress/.test(
        await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8'));
    } catch { return false; }
  });
  assert.equal((await getCapture(m.id)).status, 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /plain 0\./);                // stitched content survived
  assert.doesNotMatch(t, /diarized_/);
});

test('single-speaker render says so in the meta line', async () => {
  const { fn } = diarizedBridge([
    { speaker: 0, start: 0.5, text: 'Just me.' },
    { speaker: 0, start: 3.0, text: 'Talking to myself.' },
  ]);
  wire(fn, {
    stitchFn: async (_files: string[], out: string) => {
      const { promises: f } = await import('node:fs');
      await f.writeFile(out, 'fake-wav');
      return out;
    },
  });
  const m = await createCapture({ title: 'Memo', diarize: true });
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /· diarized \(1 speaker\)_/);
});

// ── Offline meeting: the first "finished" was partial (2026-10-09) ─────
//
// Phone on the table, conference-room network gone: the stale sweep
// healed the capture at 33 segments, the ingest turn summarised 25 of
// 63 minutes, the phone then flushed 47 more segments and the client's
// real /stop re-ran the speaker pass — but the second finalize was
// silent by design, so the agent never learned the rest existed.

async function ageOut(id: string): Promise<void> {
  const mp = path.join(dir, id, 'manifest.json');
  const old = new Date(Date.now() - 11 * 60 * 1000);
  const raw = JSON.parse(await fs.readFile(mp, 'utf8'));
  raw.started_at = Date.now() - 12 * 60 * 1000;
  await fs.writeFile(mp, JSON.stringify(raw));
  await fs.utimes(mp, old, old);
}

test('reopen after a stale heal: the second finalize re-runs the speaker pass over everything and sends a re-ingest turn', async () => {
  const { fn } = diarizedBridge([
    { speaker: 0, start: 0.5, text: 'Morning.' },
    { speaker: 1, start: 50.0, text: 'Afternoon.' },
  ]);
  const stitched: number[] = [];
  const sent = wire(fn, {
    stitchFn: async (files: string[], out: string) => {
      stitched.push(files.length);
      const { promises: f } = await import('node:fs');
      await f.writeFile(out, 'fake-wav');
      return out;
    },
  });
  const m = await createCapture({ title: 'Workshop', linkedChat: 'parley:f', diarize: true });
  await activateCapture(m.id);
  await seg(m.id, 0, 0);
  await ageOut(m.id);
  await sweepCaptures();                           // stale heal → pipeline → finalize #1
  // The first turn is the finish ingest; activation is silent.
  await waitFor(async () => sent.length === 1 && (await getCapture(m.id)).status === 'complete');
  assert.match(sent[0].text, /finished \([0-9:]+, 1 segment\)/);
  let man = await getCapture(m.id);
  assert.equal(man.ingested_segments, 1);
  assert.equal(man.healed_by_sweep, true);

  // The phone comes back with the rest of the meeting, then really stops.
  await seg(m.id, 1, 45_000);
  assert.equal((await getCapture(m.id)).status, 'recording');   // reopened
  await waitFor(async () => { try { await fs.access(path.join(dir, m.id, 'seg', '1.txt')); return true; } catch { return false; } });
  // The diarized transcript stays on the shelf while reopened (no rolling clobber).
  assert.match(await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8'), /diarized \(2 speakers\)/);
  await stopCapture(m.id);
  await waitFor(async () => sent.length === 2);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');

  assert.deepEqual(stitched, [1, 2]);              // second pass covered BOTH segments
  assert.match(sent[1].text, /has now finished for real \([0-9:]+, 2 segments\)/);
  assert.match(sent[1].text, /earlier "finished" at [0-9:]+ \/ 1 segment was partial/);
  assert.match(sent[1].text, /Re-ingest it/);
  assert.equal(sent[1].chatId, 'parley:f');
  man = await getCapture(m.id);
  assert.equal(man.ingested_segments, 2);
  assert.match(await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8'), /diarized \(2 speakers\)/);
});

test('heal then stop over the SAME segments is silent (nothing grew, no second summary)', async () => {
  const { fn } = diarizedBridge([{ speaker: 0, start: 0.5, text: 'Hi.' }]);
  const sent = wire(fn, {
    stitchFn: async (_files: string[], out: string) => {
      const { promises: f } = await import('node:fs');
      await f.writeFile(out, 'fake-wav');
      return out;
    },
  });
  const m = await createCapture({ title: 'Quiet', linkedChat: 'parley:q', diarize: true });
  await activateCapture(m.id);
  await seg(m.id, 0, 0);
  await ageOut(m.id);
  await sweepCaptures();
  await waitFor(async () => sent.length === 1 && (await getCapture(m.id)).status === 'complete');   // finished only
  await stopCapture(m.id);                         // idempotent on a complete capture
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 1);
});

test('stitch failure (no ffmpeg / bad audio) also falls back cleanly', async () => {
  const { fn } = diarizedBridge([]);
  wire(fn, {
    stitchFn: async () => { throw new Error('ffmpeg exploded'); },
  });
  const m = await createCapture({ title: 'StitchFail', diarize: true });
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  await waitFor(async () => (await getCapture(m.id)).status === 'complete');
  const t = await fs.readFile(path.join(dir, m.id, 'transcript.md'), 'utf8');
  assert.match(t, /plain 0\./);
});

// ── Meeting titling (meeting-polish #25) ───────────────────────────────
//
// Start: a MINTED session gets the capture's placeholder title (retry-
// tolerant — the rename can race the upstream's lazy session create);
// an existing session's title is left alone at start. End: finalize
// re-titles topically from the FULL transcript, before the ingest turn,
// and NEVER over a user-set title (isUserTitledFn seam → userTitles
// marker in production). All via the injectable renameFn seam.

function titledWire(
  bridgeFn: typeof fetch,
  extra: Record<string, unknown> = {},
) {
  const renames: { chatId: string; title: string }[] = [];
  const sent = wire(bridgeFn, {
    renameFn: async (chatId: string, title: string) => { renames.push({ chatId, title }); return true; },
    renameRetryDelayMs: 1,
    ...extra,
  });
  return { renames, sent };
}

// Enough content-word volume (>= 25 words) with a repeated phrase so
// the topical heuristic has a clear winner.
const TOPICAL_LINE = 'the transcript migration plan needs deterministic links and the '
  + 'transcript migration rollout lands friday once deterministic links pass review with the team';

test('titling: minted session gets the placeholder start-title', async () => {
  const { fn } = fakeBridge(() => 'hi.');
  const { renames } = titledWire(fn);
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:minted-1',
    mintedSession: true, diarize: false,
  });
  await activateCapture(m.id);   // start-title fires on activation, not create
  await waitFor(async () => renames.length >= 1);
  assert.deepEqual(renames[0], { chatId: 'parley:minted-1', title: 'Meeting 2026-08-10' });
  await stopCapture(m.id);
});

test('titling: existing session is NOT touched at start', async () => {
  const { fn } = fakeBridge(() => 'hi.');
  const { renames } = titledWire(fn);
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:existing-1', diarize: false,
  });
  // Give a would-be start rename ample time to fire, then assert none did.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(renames.length, 0, 'start must not rename an existing session');
  await stopCapture(m.id);
});

test('titling: finalize re-titles topically from the transcript, before the ingest turn', async () => {
  const { fn } = fakeBridge(() => TOPICAL_LINE + '.');
  const order: string[] = [];
  const renames: { chatId: string; title: string }[] = [];
  wire(fn, {
    renameFn: async (chatId: string, title: string) => {
      order.push('rename');
      renames.push({ chatId, title });
      return true;
    },
    renameRetryDelayMs: 1,
    dispatchFn: (_chatId: string, text: string) => {
      order.push(text.includes('finished') ? 'ingest' : 'start');
      return true;
    },
  });
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:topical-1', diarize: false,
  });
  await seg(m.id, 0, 0);
  await seg(m.id, 1, 45_000);
  await stopCapture(m.id);
  await waitFor(async () => order.includes('ingest'));
  assert.equal(renames.length, 1, 'exactly one end-of-meeting rename');
  assert.equal(renames[0].chatId, 'parley:topical-1');
  assert.match(renames[0].title, /^Meeting: /);
  assert.match(renames[0].title, /transcript migration/i);
  // Rename must land BEFORE the ingest dispatch so the agent sees the
  // titled session.
  assert.deepEqual(order, ['rename', 'ingest']);
});

test('titling: never clobbers a user-set title (marker seam)', async () => {
  const { fn } = fakeBridge(() => TOPICAL_LINE + '.');
  const { renames, sent } = titledWire(fn, {
    isUserTitledFn: async () => true,
  });
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:usernamed-1', diarize: false,
  });
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  await waitFor(async () => sent.some((s) => /finished/.test(s.text)));
  assert.equal(renames.length, 0, 'user-titled chat must never be re-titled');
});

test('titling: near-empty transcript keeps the placeholder (no re-title)', async () => {
  const { fn } = fakeBridge(() => 'okay thanks.');
  const { renames, sent } = titledWire(fn);
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:tiny-1', diarize: false,
  });
  await seg(m.id, 0, 0);
  await stopCapture(m.id);
  await waitFor(async () => sent.some((s) => /finished/.test(s.text)));
  assert.equal(renames.length, 0, 'no topical title from a near-empty transcript');
});

test('titling: transient rename failure retries and lands', async () => {
  const { fn } = fakeBridge(() => 'hi.');
  const attempts: string[] = [];
  wire(fn, {
    renameFn: async (_chatId: string, title: string) => {
      attempts.push(title);
      if (attempts.length < 3) throw new Error('session not materialized yet');
      return true;
    },
    renameRetryDelayMs: 1,
    renameMaxAttempts: 4,
  });
  const m = await createCapture({
    title: 'Meeting 2026-08-10', linkedChat: 'parley:retry-1',
    mintedSession: true, diarize: false,
  });
  await activateCapture(m.id);   // start-title fires on activation
  await waitFor(async () => attempts.length >= 3);
  assert.equal(attempts.length, 3, 'succeeded on the third attempt — no further retries');
  await stopCapture(m.id);
});

test('activation pushes the live transcript doc at once — empty, honest, then filled by the first chunk', async () => {
  const { fn } = fakeBridge((seq) => `words of segment ${seq}.`);
  const pushed: Record<string, any>[] = [];
  wire(fn, { pushFn: (env: Record<string, unknown>) => { pushed.push(env); } });

  const m = await createCapture({ title: 'Standup', linkedChat: 'parley:mtg', diarize: false });
  assert.equal(pushed.length, 0, 'a pending capture is not a recording: nothing on the shelf');
  await activateCapture(m.id);
  await waitFor(async () => pushed.length >= 1);
  const first = pushed[0];
  assert.equal(first.type, 'doc_show');
  assert.equal(first.title, 'Standup (live)');
  assert.equal(first.source, 'capture');
  assert.equal(first.capture_id, m.id);
  assert.match(String(first.content), /recording in progress/);
  assert.match(String(first.content), /first words land after audio uploads/);
  assert.doesNotMatch(String(first.content), /words of segment/);

  await seg(m.id, 0, 0);
  await waitFor(async () => pushed.some((p) => /words of segment 0/.test(String(p.content))));
  const filled = pushed[pushed.length - 1];
  assert.match(String(filled.content), /recording in progress/);
  assert.doesNotMatch(String(filled.content), /first words land/);
});

test('liveParagraphs: short paragraphs, every word kept, in order', async () => {
  const { liveParagraphs } = await import('../captureTranscribe.ts');
  const text = 'So this is the line. It feeds the press. Then it goes to QA. After QA it ships. Questions? Yes, one.';
  const paras = liveParagraphs(text);
  assert.ok(paras.length >= 2, 'more than one paragraph');
  assert.equal(paras.join(' '), text, 'nothing changed, dropped or reordered');
  assert.ok(paras.every((p) => p.split(/(?<=[.!?])\s+/).length <= 3));
  assert.deepEqual(liveParagraphs('no punctuation at all here'), ['no punctuation at all here']);
  const long = Array.from({ length: 90 }, (_, i) => `w${i}`).join(' ') + '. Next.';
  assert.equal(liveParagraphs(long).join(' '), long);
});

test('boot recovery and retro-diarize leave live calls alone (their text comes from the call)', async () => {
  const call = await createCapture({ kind: 'live-call', linkedChat: 'parley:c' });
  await activateCapture(call.id);
  await seg(call.id, 0, 0);
  const { fn, calls } = fakeBridge((s) => `never ${s}`);
  wire(fn);
  await recoverPendingTranscriptions(listCaptures);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(calls, []);
  await assert.rejects(fs.access(path.join(dir, call.id, 'seg', '0.txt')));
  const { retroDiarize } = await import('../captureTranscribe.ts');
  await assert.rejects(retroDiarize(call.id), /live call/);
});


test('offline burst drains once, corrects settled spans by overlap and preserves final', async () => {
  const { meetingLines } = await import('../meetingLines.ts');
  const calls: number[] = [];
  const batches: number[] = [];
  const docs: any[] = [];
  let offline = true;
  wire(async (url, init) => {
    const body = String(init?.body);
    if (String(url).endsWith('/self-speech')) {
      if (offline) throw new Error('filter offline');
      const { lines, spans } = JSON.parse(body);
      if (spans[0].text !== 'Checking') return new Response(null, { status: 400 });
      return Response.json({ lines: lines.map((l: any) => ({
        'audio-0': 'Live cleaned', First: 'Window cleaned', 'Full recording': 'Final cleaned',
      } as Record<string, string>)[l.text] ?? l.text) });
    }
    if (String(url).includes('transcribe-diarized')) {
      batches.push(Number(body));
      const utterances = body === '15' ? [{ speaker: 0, start: 0, text: 'Full recording' }, { speaker: 1, start: 20, text: 'End' }]
        : batches.length === 1 ? [
          { speaker: 8, start: 0, text: 'First' }, { speaker: 1, start: 20, text: 'Second' },
        ] : [
          { speaker: 4, start: 0, text: 'Context only' }, { speaker: 9, start: 20, text: 'Second' },
          { speaker: 9, start: 31, text: 'Same voice' },
          { speaker: 1, start: 36, text: 'New voice' },
        ];
      return Response.json({ utterances });
    }
    calls.push(Number(body.slice(6)));
    return Response.json({ transcript: body });
  }, {
    pushFn: (doc: any) => docs.push(doc),
    stitchFn: async (files: string[], out: string, _format: string, context?: number) => {
      if (batches.length === 1) assert.equal(context, 30000);
      await fs.writeFile(out, String(files.length));
      return out;
    },
  });
  const { id } = await createCapture({ diarize: true, autoIngest: false, linkedChat: 'room' });
  for (let n = 0; n < 8; n++) await seg(id, n, 123 + n * 5000);
  await waitFor(async () => (await meetingLines(id)).length === 8);
  assert.deepEqual(batches, []);
  assert.deepEqual((await meetingLines(id)).map(l => l.t_ms), calls.map(n => 123 + n * 5000));
  const reply = { chat_id: 'room', lines: [{ item_id: 'voice', name: 'Atlas', text: 'Checking',
    t_ms: 9000, end_ms: 9800, interrupted: true }] };
  await appendMeetingReplies(id, reply);
  assert.match(await rebuildTranscript(id), /audio-0/);
  offline = false;
  await appendMeetingReplies(id, reply);
  assert.match(await rebuildTranscript(id), /Live cleaned[\s\S]*Atlas \(Agent\).*Checking \(cut off\)/);
  for (let n = 8; n < 15; n++) await seg(id, n, 123 + n * 5000);
  await seg(id, 14, 70123);
  await waitFor(async () => (await meetingLines(id)).some(l => l.text === 'Same voice'));
  assert.deepEqual(calls, Array.from({ length: 15 }, (_, n) => n));
  assert.equal((await meetingLines(id)).filter(l => l.source === 'agent').length, 1);
  assert.deepEqual((await meetingLines(id)).filter(l => l.source === 'mic').map(l => [l.text, l.speaker]), [
    ['First', 1], ['Second', 2], ['Same voice', 2], ['New voice', 3],
    ['audio-12', undefined], ['audio-13', undefined], ['audio-14', undefined],
  ]);
  await patchCapture(id, { speaker_names: { 1: 'Kim' } });
  assert.match(await rebuildTranscript(id), /Kim \(Speaker 1\).*Window cleaned/);
  await stopCapture(id);
  await waitFor(async () => docs.at(-1)?.live === false);
  assert.deepEqual(batches, [6, 12, 15]);
  assert.match(await rebuildTranscript(id), /Kim \(Speaker 1\).*Final cleaned[\s\S]*Atlas \(Agent\).*Checking \(cut off\)[\s\S]*End/);
});

test('legacy 45 second uploads use recorder spans and cached text survives restart', async () => {
  const { meetingLines } = await import('../meetingLines.ts');
  const { calls, fn } = fakeBridge(n => 'legacy ' + n);
  wire(fn);
  const { id } = await createCapture({ diarize: false });
  await seg(id, 0, 91);
  await seg(id, 1, 45098);
  await waitFor(async () => (await meetingLines(id)).length === 2);
  await fs.unlink(path.join(dir, id, 'meeting-lines.json'));
  await recoverPendingTranscriptions(listCaptures);
  await waitFor(async () => (await meetingLines(id)).length === 2);
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual((await meetingLines(id)).map(l => l.t_ms), [91, 45098]);
  await stopCapture(id);
  await waitFor(async () => (await getCapture(id)).status === 'complete');
});

test('an out-of-order upload waits for its predecessor and duplicate acks do not run STT', async () => {
  const { fn, calls } = fakeBridge(n => 'words ' + n);
  wire(fn);
  const { id } = await createCapture({ diarize: false });
  for (const n of [2, 0, 2, 1]) await seg(id, n, n * 5000);
  await waitFor(async () => calls.length === 3);
  assert.deepEqual(calls, [0, 1, 2]);
  await stopCapture(id);
  await waitFor(async () => (await getCapture(id)).status === 'complete');
});

test('late correction cannot replace the full recording, even when the provider ignores stop', async () => {
  const { meetingLines } = await import('../meetingLines.ts');
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started = false;
  let returned = false;
  wire(async (url, init) => {
    if (!String(url).includes('transcribe-diarized')) return Response.json({ transcript: 'raw' });
    const live = String(init?.body) === '6';
    if (live) {
      started = true;
      await blocked;
      returned = true;
    }
    return Response.json({ utterances: [{ speaker: 0, start: 0, text: live ? 'Too late' : 'Canonical' }] });
  }, {
    stitchFn: async (files: string[], out: string) => {
      await fs.writeFile(out, String(files.length));
      return out;
    },
  });
  const { id } = await createCapture({ diarize: true, autoIngest: false });
  for (let n = 0; n < 9; n++) await seg(id, n, n * 5000);
  await waitFor(async () => started);
  await stopCapture(id);
  await waitFor(async () => (await getCapture(id)).status === 'complete');
  release();
  await waitFor(async () => returned && !(await fs.readdir(path.join(dir, id))).some(f => f.startsWith('window-')));
  assert.ok((await meetingLines(id)).every(l => !l.settled));
  const doc = await fs.readFile(path.join(dir, id, 'transcript.md'), 'utf8');
  assert.match(doc, /Canonical/);
  assert.doesNotMatch(doc, /Too late/);
});

test('web seam metadata survives replay and trims only with a matching successor', async () => {
  const { seamLimits } = await import('../captureStitch.ts');
  const { id } = await createCapture({});
  const bytes = Buffer.from('audio-0');
  const meta = { mime: 'audio/webm', t0Ms: 95, nextT0Ms: 5101 };
  await putSegment(id, 0, bytes, meta);
  assert.equal((await putSegment(id, 0, bytes, meta)).duplicate, true);
  const [first] = (await getCapture(id)).segments;
  assert.equal(first.next_t0_ms, 5101);
  assert.deepEqual(seamLimits([first]), [undefined]);
  await seg(id, 1, 5101);
  await seg(id, 2, 10101);
  const units = (await getCapture(id)).segments;
  assert.deepEqual(seamLimits(units), [5006, undefined, undefined]);
  assert.deepEqual(seamLimits([first, units[2]]), [undefined, undefined]);
});

test('two returning voices use majority overlap despite shuffled IDs and a new participant', async () => {
  const { correctedLines } = await import('../meetingWindow.ts');
  const row = (speaker: number, t_ms: number, end_ms: number) =>
    ({ peer: 'recorder', settled: true, first: 0, stop: 6, speaker, t_ms, end_ms, text: 'old' });
  const turns = [[7, 0], [4, 9], [7, 21], [4, 31], [7, 37], [2, 41]]
    .map(([speaker, start]) => ({ speaker, start, text: 'words' }));
  const result = correctedLines(turns, [row(1, 0, 10000), row(2, 10000, 20000), row(1, 20000, 30000)],
    30000, 60000, 0);
  assert.deepEqual(result.map(r => [r.t_ms, r.speaker]), [[30000, 2], [36000, 1], [40000, 3]]);
});

test('discard during diarization preserves the transcript and suppresses completion', async () => {
  const { discardCapture, restoreCapture, finalizeCapture } = await import('../capture.ts');
  const { fn } = diarizedBridge([{ speaker: 1, start: 0, text: 'late text' }]);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  const pushes: unknown[] = [];
  const sent = wire(fn, {
    pushFn: (event: unknown) => pushes.push(event),
    stitchFn: async (_files: string[], out: string) => {
      waiting = true;
      await paused;
      await fs.writeFile(out, 'audio');
      return out;
    },
  });
  const { id } = await createCapture({ linkedChat: 'parley:late', diarize: true });
  await seg(id, 0, 0);
  await stopCapture(id);
  await waitFor(async () => waiting);
  const file = path.join(dir, id, 'transcript.md');
  const before = await fs.readFile(file, 'utf8');
  await discardCapture(id);
  pushes.length = 0;
  release();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await finalizeCapture(id), false);
  const after = await getCapture(id);
  assert.equal(after.status, 'discarded');
  assert.equal(after.diarized_at, undefined);
  assert.deepEqual(pushes, []);
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.deepEqual(sent, []);
  assert.equal((await restoreCapture(id)).status, 'complete');
});
