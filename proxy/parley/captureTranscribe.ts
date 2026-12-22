// Recorder uploads → cached batch text → durable lines → shared document.
// Settled windows replace whole sequence spans. Final STT owns the document
// after diarized_at. The cache also imports pre-upgrade recordings on boot.
import { correctedLines, speakerLabels, type Turn } from './meetingWindow.ts';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  getCapture, commitTranscript, finalizeCapture, segmentPath, setCaptureHooks, captureDirPath, captureDurationMs,
  transcriptFilePath, sendJson, sendError, patchCapture, displayTitle, markCapture,
  type CaptureManifest, type SegmentMeta,
  captureCoverage, readJournal, captureKind, CaptureError,
} from './capture.ts';
import { type MeetingLine, storeSelfSpeechSpans, meetingLines, serializeTranscript, storeMeetingSpan } from './meetingLines.ts';
import { pushEnvelope } from './stream.ts';
import { ffmpegStitch, passOneAudio, seamLimits } from './captureStitch.ts';
import { playbackFileFor } from './captureAudio.ts';
import { dispatchInternalMessage } from './messages.ts';
import { topicalTitleFromTranscript } from './meetingTitles.ts';
import { isUserTitled } from './userTitles.ts';
import { getUpstream } from './index.ts';

export interface TranscribeConfig {
  /** audio-bridge base URL (server.ts's AUDIO_BRIDGE_UPSTREAM). */
  bridgeUrl: string;
  fetchFn?: typeof fetch;
  /** doc_show push debounce. Segments arrive ~5s apart, so the
   *  default pushes essentially per-segment while coalescing the
   *  catch-up burst after an outage. Tests shrink it. */
  pushDebounceMs?: number;
  /** Per-segment transcription retry ceiling before the block is
   *  rendered as a failure marker and the pipeline moves on. */
  maxAttempts?: number;
  retryDelayMs?: number;
  /** Post-stop ingest turn into the linked chat (default on;
   *  the `captureAutoIngest` setting maps here). */
  autoIngest?: boolean;
  /** Where doc_show pushes go (default: the event stream). Tests
   *  observe the shelf traffic through this, as they do dispatches. */
  pushFn?: (env: Record<string, unknown>) => void;
  /** Message dispatch seam — production default is messages.ts
   *  dispatchInternalMessage; tests inject a recorder. */
  dispatchFn?: (chatId: string, text: string) => boolean;
  /** Segment-stitch seam — production default is captureStitch.ts's
   *  ffmpeg (format passed EXPLICITLY at every call site; audit 2.3).
   *  Tests inject a stub. Returns the stitched file's path. */
  stitchFn?: typeof ffmpegStitch;
  /** STT vocabulary biasing (capture plan §Phase 4b): terms appended
   *  as repeated ?keyterms= on BOTH bridge calls — same biasing the
   *  memo/dictate paths get. server.ts wires its config seed list;
   *  live so yaml reloads apply. */
  keytermsFn?: () => string[];
  /** Session-rename seam (meeting-polish #25 titling). Production
   *  default forwards to the upstream's renameConversation; tests
   *  inject a recorder. Return true on success. */
  renameFn?: (chatId: string, title: string) => Promise<boolean>;
  /** Never-clobber guard seam — default is userTitles.isUserTitled
   *  (chats the user manually renamed via PATCH /sessions). */
  isUserTitledFn?: (chatId: string) => Promise<boolean>;
  /** Rename retries tolerate transient upstream failures. Backends with
   *  lazy session creation may not have a chat row until the user's first
   *  message or finish ingest; capture metadata/doc remain available. */
  renameMaxAttempts?: number;
  renameRetryDelayMs?: number;
}

function keytermsQuery(): string {
  const terms = cfg?.keytermsFn?.() ?? [];
  if (!terms.length) return '';
  return '?' + terms.map((t) => `keyterms=${encodeURIComponent(t)}`).join('&');
}

interface CaptureJob {
  queue: SegmentMeta[];
  windowStart: number; // next sequence eligible for correction
  gapTimer?: ReturnType<typeof setTimeout>;
  ready: number; // highest sequence drained, including silence
  recovered?: Set<number>;
  correcting?: boolean;
  running: boolean;
  stopped: boolean;          // user stopped; finalize when queue drains
  /** finalize() single-run latch — a tail segment arriving during the
   *  minutes-long diarize pass re-enters drain() and must not start a
   *  SECOND finalize (double stitch + duplicate ingest turn; audit
   *  2026-07-09 #3). */
  finalizing: boolean;
  pushTimer: ReturnType<typeof setTimeout> | null;
  lastPushAt: number;
}

let cfg: TranscribeConfig | null = null;
let tmpCounter = 0;   // unique tmp names — concurrent writers must never share one
const jobs = new Map<string, CaptureJob>();

function job(id: string): CaptureJob {
  let j = jobs.get(id);
  if (!j) {
    j = { queue: [], windowStart: 0, ready: -1, running: false, stopped: false, finalizing: false, pushTimer: null, lastPushAt: 0 };
    jobs.set(id, j);
  }
  return j;
}

function transcriptPath(m: CaptureManifest): string {
  // Storage owns the layout fact (capture.ts.transcriptFilePath) so the
  // transcript GET endpoint and this pipeline can never disagree on
  // where the file lives.
  return transcriptFilePath(m.id);
}

function segTextPath(m: CaptureManifest, seq: number): string {
  return path.join(captureDirPath(m.id), 'seg', `${seq}.txt`);
}

function segs(n: number): string { return `${n} segment${n === 1 ? '' : 's'}`; }

export function fmtOffset(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0
    ? `${h}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${mm}:${String(ss).padStart(2, '0')}`;
}

// ── Meeting titling (meeting-polish #25) ───────────────────────────────
//
// Two rename moments:
//   * capture created with a MINTED session → title the session with
//     the capture's placeholder title ("Meeting YYYY-MM-DD") so the
//     drawer never shows a bare "New chat" row for a live meeting.
//     Existing sessions are left alone at start — their title is
//     whatever the chat was already about.
//   * finalize → topical re-title from the FULL transcript content
//     (deterministic salience heuristic — meetingTitles.ts), for both
//     minted and existing sessions.
// Both defer to the never-clobber rule: a chat the user manually
// renamed (userTitles marker, fed by PATCH /api/parley/sessions) is
// never touched.

async function defaultRename(chatId: string, title: string): Promise<boolean> {
  const upstream = getUpstream();
  if (!upstream) return false;
  await upstream.renameConversation(chatId, title);
  return true;
}

/** Retry-wrapped rename. The start-title rename can land BEFORE the
 *  upstream lazily materialized the session (start message is
 *  dispatched fire-and-forget), so spaced retries are load-bearing.
 *  Failures end in a warn, never a throw — titling is decoration on
 *  top of a durable capture. */
async function renameWithRetry(captureId: string, chatId: string, title: string): Promise<boolean> {
  const maxAttempts = cfg?.renameMaxAttempts ?? 4;
  const delay = cfg?.renameRetryDelayMs ?? 2000;
  const rename = cfg?.renameFn ?? defaultRename;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // `false` = rename unsupported here (no upstream configured) —
      // PERMANENT; retrying would only stall finalize on
      // transcription-only installs. Throws are transient (the
      // start-title rename legitimately races the upstream's lazy
      // session creation) and get the spaced retries.
      if (await rename(chatId, title)) {
        console.log(`[capture-transcribe] ${captureId}: session ${chatId} titled "${title}"`);
        return true;
      }
      return false;
    } catch { /* transient — fall through to retry */ }
    if (attempt < maxAttempts) await new Promise((r) => setTimeout(r, delay * attempt));
  }
  console.warn(`[capture-transcribe] ${captureId}: session title "${title}" not applied after ${maxAttempts} attempts`);
  return false;
}

/** End-of-meeting topical re-title from the final transcript. */
async function retitleFromTranscript(m: CaptureManifest): Promise<void> {
  if (!m.linked_chat || !m.segments.length) return;
  try {
    if (await (cfg?.isUserTitledFn ?? isUserTitled)(m.linked_chat)) {
      console.log(`[capture-transcribe] ${m.id}: skip re-title — user named ${m.linked_chat}`);
      return;
    }
    const transcript = await fs.readFile(transcriptPath(m), 'utf8');
    const title = topicalTitleFromTranscript(transcript);
    if (!title) return;   // not enough content — keep the placeholder
    await renameWithRetry(m.id, m.linked_chat, title);
    // The CAPTURE keeps the same name (2026-10-09): until now only the
    // session was re-titled and every shelf tab still read "Meeting
    // 2026-10-08". onPatched re-pushes the doc under the new title.
    await patchCapture(m.id, { title });
  } catch (e) {
    console.warn(`[capture-transcribe] ${m.id}: end-of-meeting re-title failed: ${String(e)}`);
  }
}

// ── Transcript assembly (stored lines and manifest) ────────

/** One line saying where the recording has no audio, or null when it is
 *  whole (2026-12-09: a 39-minute meeting with 19 minutes of audio read as
 *  a complete transcript until the agent noticed the discussion stopped).
 *  Short gaps are not worth a banner; a minute is. */
export function coverageNote(m: CaptureManifest): string | null {
  const c = captureCoverage(m);
  if (c.missing_ms < 60_000) return null;
  const span = (g: { from_ms: number; to_ms: number }) => `${fmtOffset(g.from_ms)}–${fmtOffset(g.to_ms)}`;
  const shown = c.gaps.filter((g) => g.to_ms - g.from_ms >= 20_000).slice(0, 4).map(span).join(', ');
  const more = c.gaps.length > 4 ? ', …' : '';
  return `⚠ **Incomplete recording — no audio for ${fmtOffset(c.missing_ms)} of ${fmtOffset(c.wall_ms)}** (${shown}${more}). Nothing said in those stretches is in this transcript.`;
}

/** Why, in the recorder's own words, when the phone reported it. */
export async function coverageCause(m: CaptureManifest): Promise<string | null> {
  const lines = await readJournal(m.id);
  const hit = lines.filter((l) => /INTERRUPTED: /.test(l)).map((l) => (/INTERRUPTED: ([^|]*)/.exec(l)?.[1] || '').trim()).filter(Boolean);
  if (!hit.length) return null;
  return [...new Set(hit)].slice(0, 3).join('; ');
}

/** "2026-10-23 18:53" in the server's LOCAL time zone. The header used
 *  toISOString() and printed UTC — a meeting recorded at 18:53 BST read
 *  "Recorded 17:53" in the doc (field 2026-10-23). */
export function fmtLocalStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Cut one segment's text into readable paragraphs: sentences grouped up to
 *  three at a time or about 60 words, whichever comes first. Words are
 *  never changed, dropped or reordered. */
export function liveParagraphs(text: string): string[] {
  const sentences = text.trim().split(/(?<=[.!?…])\s+(?=["“'(\[]?[A-Z0-9])/).filter(Boolean);
  const out: string[] = [];
  let cur: string[] = [];
  let words = 0;
  for (const s of sentences) {
    const n = s.split(/\s+/).length;
    if (cur.length && (cur.length >= 3 || words + n > 60)) { out.push(cur.join(' ')); cur = []; words = 0; }
    cur.push(s);
    words += n;
  }
  if (cur.length) out.push(cur.join(' '));
  return out.length ? out : [text.trim()];
}

export function rebuildTranscript(id: string): Promise<string> {
  return serializeTranscript(id, () => renderTranscript(id));
}

export async function appendMeetingReplies(id: string, body: unknown) {
  const count = await serializeTranscript(id, async () => {
    const count = await storeSelfSpeechSpans(id, body);
    await renderTranscript(id);
    return count;
  });
  await pushDoc(id);
  return count;
}

function agentTurn(line: MeetingLine) {
  return `**${line.name} (Agent)** [${fmtOffset(line.t_ms)}]: ${line.text.replace(/\s+/g, ' ')}${line.interrupted ? ' (cut off)' : ''}`;
}

function speakerLabel(m: CaptureManifest, id: number): string {
  const name = m.speaker_names?.[id];
  return name ? `${name} (Speaker ${id})` : `Speaker ${id}`;
}

type TimedText = Pick<MeetingLine, 'text' | 't_ms' | 'end_ms'>;

async function cleanMic<T extends { text: string }>(
  mic: T[], agents: MeetingLine[], timing: (line: T) => TimedText,
): Promise<T[]> {
  if (!cfg || !agents.length || !mic.length) return mic;
  const timed = ({ text, t_ms, end_ms }: TimedText) => ({ text, t_ms, end_ms });
  try {
    const res = await (cfg.fetchFn ?? fetch)(new URL('/v1/self-speech', cfg.bridgeUrl).toString(), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ lines: mic.map(timing).map(timed), spans: agents.map(timed) }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return mic;
    const { lines } = await res.json() as { lines: string[] };
    if (!Array.isArray(lines) || lines.length !== mic.length || lines.some(t => typeof t !== 'string')) return mic;
    return mic.flatMap((line, i) => lines[i].trim() ? [{ ...line, text: lines[i] }] : []);
  } catch { return mic; }
}

async function renderTranscript(id: string): Promise<string> {
  const m = await getCapture(id);
  if (m.diarized_at) return fs.readFile(transcriptPath(m), 'utf8');
  const rows = await meetingLines(id);
  const agents = rows.filter(l => l.source === 'agent');
  const captions = (await cleanMic(rows.filter(l => l.peer === 'recorder'), agents, l => l)).concat(agents);
  const live = m.status === 'recording' || m.status === 'transcribing';
  const lines: string[] = [`# ${m.title}`, '', '', ''];
  const marks = [...m.marks].sort((a, b) => a.t_ms - b.t_ms);
  let markIdx = 0;
  const entries = captions.map(l => ({
    time: l.t_ms,
    body: l.source === 'agent' ? agentTurn(l) : l.speaker ? `**${speakerLabel(m, l.speaker)}** [${fmtOffset(l.t_ms)}]: ${l.text}`
      : `**[+${fmtOffset(l.t_ms)}]** ${liveParagraphs(l.text).join('\n\n')}`,
  }));
  for (const entry of entries.sort((a, b) => a.time - b.time)) {
    while (markIdx < marks.length && marks[markIdx].t_ms <= entry.time) {
      lines.push(`**[MARK ${fmtOffset(marks[markIdx++].t_ms)}]**`, '');
    }
    lines.push(entry.body, '');
  }
  while (markIdx < marks.length) {
    lines.push(`**[MARK ${fmtOffset(marks[markIdx].t_ms)}]**`, '');
    markIdx += 1;
  }
  // The meta line. The doc exists from the moment the recording goes
  // live (field 2026-11-02: "when I start recording I should get a
  // transcript immediately"), so before the first chunk lands it says
  // honestly what it is waiting for instead of showing a bare title.
  lines[2] = live
    ? (captions.length ? '_Live transcript — recording in progress._' : '_Live transcript — recording in progress — the first words land after audio uploads._')
    : `_Recorded ${fmtLocalStamp(m.started_at)} · ${fmtOffset((m.ended_at ?? m.started_at) - m.started_at)}_`;
  const note = live ? null : coverageNote(m);
  if (note) lines.splice(4, 0, note, '');
  const body = lines.join('\n');
  const file = transcriptPath(m);
  const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
  await commitTranscript(id, m.status, async () => {
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, file);
  });
  return body;
}

/** Push the transcript into the Docs shelf. Path identity means the
 *  same shelf entry refreshes in place (doc shelf v2 semantics); the
 *  proxy clock stamps displayed_at so timestamps hold across devices
 *  and ring replays. */
async function pushDoc(id: string, opts?: { immediate?: boolean }): Promise<void> {
  if (!cfg) return;
  const j = job(id);
  // Segments land every ~5 s, so this only coalesces bursts (a backlog
  // flushing after a dropout); a single new segment shows within seconds.
  const debounce = cfg.pushDebounceMs ?? 500;
  const due = Date.now() - j.lastPushAt >= debounce;
  if (!opts?.immediate && !due) {
    if (j.pushTimer == null) {
      j.pushTimer = setTimeout(() => {
        j.pushTimer = null;
        void pushDoc(id, { immediate: true });
      }, debounce - (Date.now() - j.lastPushAt));
    }
    return;
  }
  if (j.pushTimer != null) { clearTimeout(j.pushTimer); j.pushTimer = null; }
  j.lastPushAt = Date.now();
  try {
    const m = await getCapture(id);
    if (m.status === 'discarded' || m.status === 'failed') return;
    const content = await fs.readFile(transcriptPath(m), 'utf8');
    const live = m.status === 'recording' || m.status === 'transcribing';
    (cfg.pushFn ?? pushEnvelope)({
      type: 'doc_show',
      chat_id: m.linked_chat || '',
      title: live ? `${displayTitle(m)} (live)` : displayTitle(m),
      content,
      format: 'markdown',
      path: transcriptPath(m),
      displayed_at: Date.now(),
      // Replay of a mid-meeting push shouldn't yank drawers on boot —
      // the doc-shelf handler already treats pushes gently, but marking
      // capture pushes lets clients special-case later if needed.
      source: 'capture',
      // The player strip resolves its audio URL from this (§3.6).
      capture_id: m.id,
      // Meeting length without loading audio (field 2026-09-19).
      duration_ms: captureDurationMs(m),
      // Transcript card (docs/ARTIFACTS.md): still being written, and
      // when the meeting began — where its card sits in the chat.
      live,
      started_at: m.started_at,
    } as any);
  } catch (e) {
    console.warn(`[capture-transcribe] doc push failed for ${id}: ${String(e)}`);
  }
}

// ── Bridge transcription ───────────────────────────────────────────────

async function transcribeSegment(m: CaptureManifest, seg: SegmentMeta): Promise<void> {
  if (!cfg) return;
  const fetchFn = cfg.fetchFn ?? fetch;
  let input: Awaited<ReturnType<typeof passOneAudio>> | undefined;
  const maxAttempts = cfg.maxAttempts ?? 4;
  for (let attempt = 1; ; attempt++) {
    try {
      input ??= await passOneAudio(segmentPath(m.id, seg), seg);
      const res = await fetchFn(new URL('/v1/transcribe' + keytermsQuery(), cfg.bridgeUrl).toString(), {
        method: 'POST',
        headers: { 'content-type': input.mime },
        body: input.audio,
        signal: AbortSignal.timeout(120_000),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || data?.error || `bridge ${res.status}`);
      const text = String(data?.transcript ?? '').trim();
      await fs.writeFile(segTextPath(m, seg.seq), text);
      return;
    } catch (e) {
      if (attempt >= maxAttempts) {
        // Render an explicit failure marker rather than silently
        // dropping part of a meeting — the raw audio persists, so a
        // retro re-transcription can always fill the hole.
        await fs.writeFile(
          segTextPath(m, seg.seq),
          `*(transcription failed for this segment — raw audio retained: seg/${seg.seq})*`,
        );
        console.error(`[capture-transcribe] segment ${m.id}:${seg.seq} failed permanently: ${String(e)}`);
        return;
      }
      await new Promise((r) => setTimeout(r, (cfg.retryDelayMs ?? 3000) * attempt));
    }
  }
}

// A separate serial worker so slow diarization never holds up pass one
// or stop. Only commit while this very recording is still active.
async function correctWindows(id: string, j: CaptureJob): Promise<void> {
  j.correcting = true;
  try {
    while (cfg && !j.stopped && jobs.get(id) === j) {
      const m = await getCapture(id);
      if (m.status !== 'recording' || m.diarized_at) return;
      const units = m.segments;
      const newest = units.find(s => s.seq === j.ready);
      const first = units.findIndex(s => s.seq >= j.windowStart);
      if (!newest || !units[first]) return;
      const start = units[first].t0_ms;
      let stop = first + 1;
      while (units[stop] && units[stop].t0_ms - start < 29_000) stop++;
      if (!units[stop] || units[stop].t0_ms + 10_000 > newest.t0_ms) return;
      const end = units[stop].t0_ms;
      j.windowStart = units[stop].seq;
      // Long legacy files and clock discontinuities stay on pass one.
      if (end - start > 36_000 || units[stop].seq - units[first].seq !== stop - first ||
          units.slice(first, stop).some((s, i) => units[first + i + 1].t0_ms - s.t0_ms > 7500)) continue;
      const rows = await meetingLines(id);
      if (rows.some(l => l.peer === 'recorder' && l.settled && l.first === units[first].seq)) continue;
      let from = first;
      while (from > 0 && start - units[from - 1].t0_ms <= 150_000
        && units[from].seq === units[from - 1].seq + 1
        && units[from].t0_ms - units[from - 1].t0_ms <= 7500) from--;
      const origin = units[from].t0_ms;
      const tmp = path.join(captureDirPath(id), `window-${tmpCounter++}.m4a`);
      try {
        const out = await (cfg.stitchFn ?? ffmpegStitch)(
          units.slice(from, stop).map(s => segmentPath(id, s)), tmp, 'm4a',
          start - origin, seamLimits(units.slice(from, stop + 1)).slice(0, -1));
        const res = await (cfg.fetchFn ?? fetch)(new URL('/v1/transcribe-diarized' + keytermsQuery(), cfg.bridgeUrl).toString(), {
          method: 'POST', headers: { 'content-type': 'audio/mp4' },
          body: await fs.readFile(out), signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw new Error(`diarization HTTP ${res.status}`);
        const { utterances } = await res.json() as { utterances: Turn[] };
        if (!Array.isArray(utterances) || utterances.some(t => !Number.isFinite(t.start) || !Number.isInteger(t.speaker))) continue;
        const lines = correctedLines(utterances, rows, start, end, origin);
        if (!lines.length) continue;
        await serializeTranscript(id, async () => {
          if (j.stopped || jobs.get(id) !== j) return;
          await storeMeetingSpan(id, { peer: 'recorder', replace: true,
            first: units[first].seq, stop: units[stop].seq, lines });
          await renderTranscript(id);
          void pushDoc(id);
        });
      } catch (e) {
        console.warn(`[capture-transcribe] retaining first pass for ${id} at ${start}: ${e}`);
      } finally {
        await fs.rm(tmp, { force: true });
      }
    }
  } catch (e) {
    console.warn(`[capture-transcribe] window drain ${id}: ${e}`);
  } finally {
    j.correcting = false;
  }
}

// The uploaders are serial, but retries and background transfers can race.
// Give a missing predecessor a chance to arrive. Never block later audio
// indefinitely on a lost file, and flush every available unit on stop.
async function drain(id: string, skipGap = false): Promise<void> {
  const j = job(id);
  if (j.running) return;
  if (j.gapTimer && !skipGap && !j.stopped && j.queue[0]?.seq > j.ready + 1) return;
  if (j.gapTimer) clearTimeout(j.gapTimer);
  j.gapTimer = undefined;
  j.running = true;
  try {
    while (j.queue.length) {
      if (!skipGap && !j.stopped && j.queue[0].seq > j.ready + 1) {
        j.gapTimer = setTimeout(() => {
          if (jobs.get(id) === j) void drain(id, true);
        }, 5000);
        return;
      }
      skipGap = false;
      const seg = j.queue.shift()!;
      if (j.recovered?.delete(seg.seq)) {
        j.ready = Math.max(j.ready, seg.seq);
        continue;
      }
      const m = await getCapture(id);
      const cache = segTextPath(m, seg.seq);
      try { await fs.access(cache); }
      catch { await transcribeSegment(m, seg); }
      j.ready = Math.max(j.ready, seg.seq);
      if (jobs.get(id) !== j) return;
      if (m.diarized_at) continue;
      const text = (await fs.readFile(cache, 'utf8')).trim();
      await serializeTranscript(id, async () => {
        if (text) await storeMeetingSpan(id, {
          peer: 'recorder', first: seg.seq, stop: seg.seq + 1,
          lines: [{ t_ms: seg.t0_ms, end_ms: seg.next_t0_ms ?? seg.t0_ms + 5000, text }],
        });
        await renderTranscript(id);
      });
      void pushDoc(id);
      if (m.diarize && !j.correcting && !j.stopped) void correctWindows(id, j);
    }
    if (j.recovered) {
      j.recovered = undefined;
      const m = await getCapture(id);
      if (m.diarize && !j.correcting && !j.stopped) void correctWindows(id, j);
    }
  } catch (e) {
    console.error(`[capture-transcribe] drain error for ${id}: ${String(e)}`);
  } finally {
    j.running = false;
    // Segments enqueued while finalizing/looping — re-enter.
    if (j.queue.length && !j.gapTimer && jobs.get(id) === j) void drain(id);
    else if (j.stopped && !j.finalizing && jobs.get(id) === j) void finalize(id);
  }
}

// ── Diarize pass (Phase 3) ─────────────────────────────────────────────
//
// One full-audio batch call with diarize_model=v2 (batch-ONLY — plan
// finding #5; per-segment speaker ids can't be correlated, which is
// the entire reason this pass exists). The diarized render REPLACES
// transcript.md — one canonical path for the shelf entry and the
// agent — and the plain stitched version is kept as
// transcript.plain.md. Any failure falls back to the stitched
// transcript: a meeting must never be lost to diarization, and raw
// segments keep it retro-diarizable (plan §Phase 4g).

export function distinctSpeakers(utterances: { speaker: number }[]): number {
  return new Set(utterances.map((u) => u.speaker)).size;
}

/** A single speaker over this much audio is the diarizer failing, not a
 *  monologue — logged loudly so the next report is a grep. */
const SINGLE_SPEAKER_SUSPECT_MS = 3 * 60 * 1000;

function renderDiarized(
  m: CaptureManifest,
  utterances: { speaker: number; start: number; text: string }[],
  agents: MeetingLine[],
): string {
  // The speaker COUNT rides in the meta line: a one-speaker render of an
  // hour-long meeting is the diarizer's failure mode (2026-10-09), and
  // the reader subtitle + the agent's first read should say so instead
  // of leaving him to discover one giant Speaker 0 paragraph.
  const n = distinctSpeakers(utterances);
  const lines: string[] = [
    `# ${m.title}`,
    '',
    `_Recorded ${fmtLocalStamp(m.started_at)} · ${fmtOffset((m.ended_at ?? m.started_at) - m.started_at)} · diarized (${n} speaker${n === 1 ? '' : 's'})_`,
    '',
  ];
  // Speaker turns below are timed against the STITCHED audio, so after a
  // hole every stamp is earlier than the meeting clock by the hole's length.
  const note = coverageNote(m);
  if (note) lines.push(note + ' Times below are positions in the audio that exists, not meeting clock time.', '');
  const marks = [...m.marks].sort((a, b) => a.t_ms - b.t_ms);
  let markIdx = 0;
  // Group consecutive same-speaker utterances into one turn.
  let curSpeaker = -1;
  let turn: string[] = [];
  let turnStart = 0;
  const flush = () => {
    if (turn.length) lines.push(`**${speakerLabel(m, curSpeaker)}** [${fmtOffset(turnStart * 1000)}]: ${turn.join(' ')}`, '');
    turn = [];
  };
  const timeline = [...utterances, ...agents.map(agent => ({ start: agent.t_ms / 1000, agent }))];
  for (const u of timeline.sort((a, b) => a.start - b.start)) {
    while (markIdx < marks.length && marks[markIdx].t_ms <= u.start * 1000) {
      flush();
      lines.push(`**[MARK ${fmtOffset(marks[markIdx].t_ms)}]**`, '');
      markIdx += 1;
    }
    if ('agent' in u) {
      flush();
      lines.push(agentTurn(u.agent), '');
      continue;
    }
    if (u.speaker !== curSpeaker || turn.length >= 3 || Math.floor(u.start / 60) !== Math.floor(turnStart / 60)) {
      flush();
      curSpeaker = u.speaker;
    }
    if (!turn.length) turnStart = u.start;
    turn.push(u.text);
  }
  flush();
  while (markIdx < marks.length) {
    lines.push(`**[MARK ${fmtOffset(marks[markIdx].t_ms)}]**`, '');
    markIdx += 1;
  }
  return lines.join('\n');
}

async function runDiarizePass(id: string, expected: 'complete' | 'transcribing' = 'transcribing'): Promise<boolean> {
  if (!cfg) return false;
  const m = await getCapture(id);
  if (m.status !== expected || !m.segments.length) return false;
  try {
    const stitch = cfg.stitchFn ?? ffmpegStitch;
    // m4a, not wav (audit 2026-07-09 #5): 16k mono wav is ~115MB/hour
    // — over the bridge's body cap for any meeting >13min, so
    // diarization silently fell back on exactly the meetings it exists
    // for. Mono AAC is ~22MB/hour and Deepgram ingests it natively.
    // Same file the playback endpoint serves (segment-count-keyed), so
    // the first play after a meeting is pre-warmed.
    const out = await stitch(
      m.segments.map((s) => segmentPath(m.id, s)),
      playbackFileFor(m.id, m.segments.length),
      'm4a', undefined, seamLimits(m.segments),
    );
    const audio = await fs.readFile(out);
    const fetchFn = cfg.fetchFn ?? fetch;
    const res = await fetchFn(new URL('/v1/transcribe-diarized' + keytermsQuery(), cfg.bridgeUrl).toString(), {
      method: 'POST',
      headers: { 'content-type': 'audio/mp4' },
      body: audio,
      signal: AbortSignal.timeout(900_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || data?.error || `bridge ${res.status}`);
    const utterances = Array.isArray(data?.utterances) ? data.utterances : [];
    if (!utterances.length) throw new Error('diarize pass returned no utterances');
    const speakers = distinctSpeakers(utterances);
    const durationMs = captureDurationMs(m);
    console.log(`[capture-transcribe] ${id}: diarize pass ${utterances.length} utterances, ${speakers} speaker(s), `
      + `${fmtOffset(durationMs)} audio, ${m.segments.length} segments${data?.diarizer ? `, diarizer=${data.diarizer}` : ''}`);
    if (speakers <= 1 && durationMs >= SINGLE_SPEAKER_SUSPECT_MS) {
      console.warn(`[capture-transcribe] ${id}: diarize pass found ONE speaker over ${fmtOffset(durationMs)} — `
        + 'suspect (quiet audio collapses the v2 diarizer); transcript.plain.md keeps the stitched text; '
        + `retro-diarize with POST /api/parley/captures/${id}/diarize`);
    }
    // Preserve the stitched plain version, then make the diarized
    // render THE transcript (same path = same shelf entry, same path
    // the start-message promised the agent).
    return await serializeTranscript(id, async () => {
      const file = transcriptPath(m);
      const rows = await meetingLines(id);
      const labels = speakerLabels(utterances, rows, 0, Infinity);
      const agents = rows.filter(l => l.source === 'agent');
      const mic = await cleanMic<Turn>(utterances, agents, u => ({
        text: u.text, t_ms: Math.round(u.start * 1000), end_ms: Math.round((u.end ?? u.start + 1) * 1000),
      }));
      const body = renderDiarized(await getCapture(id), mic.map(u =>
        ({ ...u, speaker: labels.get(u.speaker) ?? u.speaker })), agents);
      const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
      return commitTranscript(id, expected, async () => {
        await fs.copyFile(file, path.join(captureDirPath(m.id), 'transcript.plain.md')).catch(() => { /* first render may not exist */ });
        await fs.writeFile(tmp, body);
        await fs.rename(tmp, file);
      }, true);
    });
  } catch (e) {
    console.error(`[capture-transcribe] diarize pass failed for ${id} — completing with the stitched transcript: ${String(e)}`);
    return false;
  }
}

async function finalize(id: string): Promise<void> {
  const j = job(id);
  if (j.finalizing) return;   // single-run latch (audit #3)
  j.finalizing = true;
  try {
    await finalizeInner(id);
  } catch (e) {
    // Every call site is fire-and-forget (`void finalize(id)`), so a
    // throw here becomes an unhandledRejection — surfaced by the test
    // runner 2026-07-10 (post-completion rebuild raced a temp-dir
    // teardown). Log; the capture's own state is already durable.
    console.error(`[capture-transcribe] finalize tail failed for ${id}: ${String(e)}`);
  } finally {
    j.finalizing = false;
  }
}

async function finalizeInner(id: string): Promise<void> {
  const m = await getCapture(id);
  if (m.status !== 'transcribing') return;
  await rebuildTranscript(id);
  let diarized = false;
  if (m.diarize && m.segments.length) diarized = await runDiarizePass(id);
  if (!await finalizeCapture(id)) return;
  // Final-header re-render — ONLY for the stitched path: a diarized
  // pass already replaced transcript.md and a rebuild here would
  // clobber it back to the plain version.
  if (!diarized) await rebuildTranscript(id);
  await pushDoc(id, { immediate: true });
  const done = await getCapture(id);
  if (done.ingested_at) {
    // Second finalize (reopen → heal/stop): transcript + speakers were
    // refreshed above; the chat already has its summary and title.
    // But if the capture GREW since that summary — the stale heal fired
    // while an offline phone still held the rest of the meeting, and
    // the flush reopened it — the summary covers a fraction of the
    // meeting and nobody told the agent (2026-10-09: 25 of 63 minutes).
    await reingestIfGrown(done);
    jobs.delete(id);
    return;
  }
  // End-of-meeting topical re-title BEFORE the ingest turn so the
  // agent (and every drawer) sees the titled session. Never clobbers
  // a user-set title; no-op on empty/near-empty transcripts.
  await retitleFromTranscript(done);
  const wantIngest = done.auto_ingest ?? cfg?.autoIngest ?? true;   // per-capture setting wins
  if (wantIngest && done.linked_chat && done.segments.length > 0) {
    await markCapture(id, {
      ingested_at: Date.now(), ingested_segments: done.segments.length, ingested_duration_ms: captureDurationMs(done),
    }).catch(() => { /* bookkeeping only */ });
    const incomplete = coverageNote(done);
    const cause = incomplete ? await coverageCause(done).catch(() => null) : null;
    const sent = (cfg?.dispatchFn ?? dispatchInternalMessage)(
      done.linked_chat,
      `📼 Recording "${done.title}" finished (${fmtOffset((done.ended_at ?? done.started_at) - done.started_at)}, `
      + `${segs(done.segments.length)}). Transcript: ${transcriptPath(done)}\n\n`
      + (incomplete ? `${incomplete}${cause ? ` The recorder reported: ${cause}.` : ''} Say this FIRST, before any summary, in one plain sentence.\n\n` : '')
      + 'Ingest it now following the meeting-transcript-ingest skill if available; '
      + 'otherwise read it and give me a tight summary with decisions and action items.\n\n'
      + 'Then name the meeting: if the transcript (and my calendar for that time, if you have a calendar tool) '
      + 'makes the subject and participants clear, set a short specific title with '
      + `\`curl -s -X PATCH http://127.0.0.1:3001/api/parley/captures/${done.id} -H 'content-type: application/json' `
      + `-d '{"title":"<title>","rename_session":true}'\` — it renames the meeting and this chat together. `
      + 'Skip it if the current title is already specific.',
    );
    if (!sent) console.warn(`[capture-transcribe] ${id}: ingest turn not dispatched (no upstream)`);
  }
  jobs.delete(id);
}

/** The re-ingest turn for a capture that finished AGAIN with more audio
 *  than its first ingest covered. Silent when nothing grew (a plain
 *  heal→stop pair over the same segments) or for captures ingested
 *  before the coverage stamps existed (no baseline → no claim). */
async function reingestIfGrown(done: CaptureManifest): Promise<void> {
  const wantIngest = done.auto_ingest ?? cfg?.autoIngest ?? true;
  if (!wantIngest || !done.linked_chat) return;
  const before = done.ingested_segments;
  if (before == null || done.segments.length <= before) return;
  const beforeDur = done.ingested_duration_ms ?? 0;
  const nowDur = captureDurationMs(done);
  await markCapture(done.id, {
    ingested_at: Date.now(), ingested_segments: done.segments.length, ingested_duration_ms: nowDur,
  }).catch(() => { /* bookkeeping only */ });
  const sent = (cfg?.dispatchFn ?? dispatchInternalMessage)(
    done.linked_chat,
    `📼 Recording "${done.title}" has now finished for real (${fmtOffset(nowDur)}, ${segs(done.segments.length)}). `
    + `The earlier "finished" at ${fmtOffset(beforeDur)} / ${segs(before)} was partial — my device was offline and `
    + 'uploaded the rest of the meeting afterwards. The transcript was rebuilt over the whole meeting with speaker '
    + `labels: ${transcriptPath(done)}\n\n`
    + 'Re-ingest it following the meeting-transcript-ingest skill if available; otherwise read it and update your '
    + 'summary, decisions and action items for the full meeting. Keep the current title unless the rest of the '
    + 'meeting changes the subject.',
  );
  if (!sent) console.warn(`[capture-transcribe] ${done.id}: re-ingest turn not dispatched (no upstream)`);
}

// ── Wiring (server boot) ───────────────────────────────────────────────

export function initCaptureTranscription(config: TranscribeConfig): void {
  cfg = config;
  setCaptureHooks({
    // Only a confirmed recorder (or first audio from a legacy client)
    // activates the live doc/title. Start is deliberately NOT an agent
    // turn: even an informational prompt produces acknowledgements/TTS.
    // The capture index and live doc retain context; finish still ingests.
    onActivated(m) {
      if (!m.linked_chat) return;
      // Start-of-meeting title (meeting-polish #25): a MINTED session
      // gets the capture's placeholder title immediately ("Meeting
      // YYYY-MM-DD" — re-titled topically at finalize). Existing
      // sessions keep their current title; only the end-of-meeting
      // re-title touches those.
      if (m.minted_session) void renameWithRetry(m.id, m.linked_chat, m.title);
      // The live transcript doc opens NOW, empty but honest, so the
      // Docs shelf shows the meeting from the first second rather than
      // after the first chunk transcribes.
      void rebuildTranscript(m.id)
        .then(() => pushDoc(m.id, { immediate: true }))
        .catch((e) => console.warn(`[capture-transcribe] ${m.id}: initial doc push failed: ${String(e)}`));
    },
    onSegmentStored(m, seg) {
      const j = job(m.id);
      // A stale-healed recording reopens with a fresh job and a durable prefix.
      if (j.ready < 0 && !j.running && !j.queue.length && m.segments[seg.seq - 1]?.seq === seg.seq - 1) {
        j.ready = seg.seq - 1;
      }
      j.queue.push(seg);
      j.queue.sort((a, b) => a.seq - b.seq);
      void drain(m.id);
    },
    async onSpeakerRename(id) {
      await serializeTranscript(id, async () => {
        const m = await getCapture(id);
        if (!m.diarized_at) return renderTranscript(id);
        const file = transcriptPath(m);
        const body = (await fs.readFile(file, 'utf8')).replace(
          /^\*\*(?:[^*\n]+ \()?Speaker (\d+)\)?\*\*(?= \[[\d:]+\]:)/gm,
          (_, n) => `**${speakerLabel(m, Number(n))}**`);
        const tmp = `${file}.tmp-${process.pid}-${tmpCounter++}`;
        await fs.writeFile(tmp, body);
        await fs.rename(tmp, file);
        return body;
      });
      await pushDoc(id, { immediate: true });
    },
    onPatched(m) {
      // A rename (reader ✎, pipeline re-title, pill sheet) must reach the
      // shelf: re-push the doc under the new title — only if a transcript
      // exists yet (a rename during the first minute has nothing to push).
      void fs.access(transcriptPath(m)).then(() => pushDoc(m.id, { immediate: true })).catch(() => {});
    },
    onStopRequested() {
      // Pure claim — no work here; the stop state isn't saved yet
      // (audit 2026-07-09: finalizing from the claim raced
      // stopCapture's own save and could wedge 'transcribing').
      return true;
    },
    onStopCommitted(m) {
      const j = job(m.id);
      j.stopped = true;
      if (!j.running && !j.finalizing) void drain(m.id);
    },
    onDiscarded(id) {
      // Soft-discard (Recently Deleted): drop queued work — the files
      // stay on disk, so a later /restore can retro-transcribe.
      const j = jobs.get(id);
      if (j?.pushTimer != null) clearTimeout(j.pushTimer);
      jobs.delete(id);
    },
    onDeleted(id) {
      // Purge/hard delete: drop queued work; an in-flight transcribe of
      // a now-missing file errors harmlessly (drain catches it).
      const j = jobs.get(id);
      if (j?.pushTimer != null) clearTimeout(j.pushTimer);
      jobs.delete(id);
    },
  });
}

/** Retro-diarize (plan §Phase 4g — the lazy property §1.5 promised):
 *  re-run the speaker pass on a FINISHED capture. Raw segments
 *  persist, so this works any time — a capture recorded with
 *  diarize=false, or a failed pass, can gain speakers later. Rewrites
 *  transcript.md (plain preserved) and re-pushes the doc. */
export async function retroDiarize(id: string): Promise<boolean> {
  if (!cfg) return false;
  const m = await getCapture(id);
  if (captureKind(m) === 'live-call') throw new CaptureError(409, `capture ${id} is a live call; its transcript comes from the call, not from speaker detection`);
  if (m.status !== 'complete') throw new Error(`capture ${id} is ${m.status}; retro-diarize needs a finished capture`);
  const ok = await runDiarizePass(id, 'complete');
  if (ok) await pushDoc(id, { immediate: true });
  return ok;
}

/** POST /api/parley/captures/{id}/diarize — HTTP face of
 *  retroDiarize. Lives HERE, not in capture.ts (audit 2.2): the
 *  storage module must not reach into the pipeline. */
export async function handleCaptureRetroDiarize(
  _req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const ok = await retroDiarize(id);
    sendJson(res, ok ? 200 : 502, ok ? { ok: true } : { error: 'diarize pass failed — transcript unchanged' });
  } catch (err) { sendError(res, err); }
}

/** Boot recovery: any capture parked in recording/transcribing with
 *  audio lacking its .txt twin gets re-enqueued — a proxy restart
 *  mid-meeting resumes transcription where it left off. */
export async function recoverPendingTranscriptions(
  listCaptures: () => Promise<{ id: string; status: string }[]>,
): Promise<void> {
  if (!cfg) return;
  for (const row of await listCaptures()) {
    if (row.status !== 'recording' && row.status !== 'transcribing') continue;
    // A live call is never transcribed here (captureLive.ts recovers it).
    if ((row as { kind?: string }).kind === 'live-call') continue;
    try {
      const m = await getCapture(row.id);
      const j = job(m.id);
      const rows = (await meetingLines(m.id)).filter(l => l.peer === 'recorder');
      const covered = new Set<number>();
      for (const row of rows) {
        for (let n = row.first; n < row.stop; n++) covered.add(n);
      }
      // Reuse settled spans and previously committed first-pass lines.
      // Import old caches and repair crashes between cache and line commit.
      j.recovered = covered;
      j.queue.push(...m.segments);
      j.stopped = row.status === 'transcribing';
      if (rows.length) await rebuildTranscript(m.id);
      if (j.queue.length || j.stopped) void drain(m.id, true);
    } catch { /* torn capture — the stale heal covers it */ }
  }
}
