/**
 * Capture store + HTTP surface — the server half of meeting capture.
 *
 * PROXY-owned by design (not the backend plugin): capture must work on
 * every backend — Claude Code, even the npx stub with only a
 * Deepgram key. Storage is plain files under the parley data home;
 * everything agent-facing is filesystem + chat-message based, so any
 * backend with file tools can read transcripts.
 *
 * This is a PUBLIC API, not PWA plumbing: the PWA recorder is merely
 * its first client. A Shortcut, a desk-mic daemon, or a meeting bot
 * can drive the same endpoints (create → PUT segments → stop) and get
 * the same pipeline. Keep the shapes boring and versionable.
 *
 * Layout on disk (source of truth — index.json is a rebuildable cache):
 *   <capturesDir>/<capture_id>/manifest.json
 *   <capturesDir>/<capture_id>/seg/<seq>.<ext>     raw self-contained segments
 *   <capturesDir>/index.json                       list cache, atomic rewrite
 *
 * Durable raw audio is deliberate (plan finding #7): segments are never
 * deleted by the pipeline — they enable re-transcription, lazy/retro
 * diarization, and the tap-to-seek player.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLocalCaller } from '../http/local.ts';
import { readEnv } from '../env.mjs';
import { dataHome, isLiveDataHome } from '../dataHome.mjs';

import { pushEnvelope } from './stream.ts';
import { docIdFor } from './docShelf.ts';
import { clientChatId, lookupArtifacts, syncCaptureArtifact, type CaptureArtifactInput, type CaptureSyncResult } from './artifacts.ts';
import { setAuditFileResolver, recordCaptureEvent } from './captureAudit.ts';

export interface SegmentMeta {
  seq: number;
  t0_ms: number;       // capture-relative start of this segment
  next_t0_ms?: number; // overlapping web successor, known even before its upload
  bytes: number;
  mime: string;
  sha256: string;
}

export interface CaptureManifest {
  speaker_names?: Record<string, string>;
  id: string;
  /** 'meeting' (absent on older manifests) or 'live-call': a live voice
   *  call recorded by the audio bridge (docs/LIVE_VOICE.md §Recording).
   *  A live call is stored, listed, played and purged like a meeting,
   *  but the meeting pipeline (transcription, diarization, titling, the
   *  ingest turn) never runs for it: the call's own transcript lines
   *  arrive through POST …/lines. */
  kind?: CaptureKind;
  text_only?: boolean;
  /** Camera frames kept in frames/<t_ms>.jpg (one per
   *  second while the camera was on). Counters only — the directory is
   *  the list (GET …/frames). */
  frames?: { count: number; bytes: number; first_t_ms: number; last_t_ms: number };
  /** Live calls: what the recorder said about the call — model-server
   *  reconnects (one call = one capture across them), how it ended,
   *  and its counters (frames dropped, …). */
  live?: {
    reconnects: { t_ms: number; connection: number }[];
    counters: Record<string, number>;
    ended?: { t_ms: number; reason: string };
    lines?: number;
  };
  title: string;
  /** Chat that owns the start-message + ingest turn. Null = none
   *  (bare API captures). See §3.6 — the PWA sends "new" at create
   *  time and gets a freshly minted session id back. */
  linked_chat: string | null;
  /** True when linked_chat was MINTED for this capture (create body
   *  said "new") rather than pointing at an existing chat. The titling
   *  pipeline start-titles only minted sessions — an existing chat's
   *  title is someone else's to keep (meeting-polish #25). */
  minted_session?: boolean;
  diarize: boolean;
  /** Per-capture override of the pipeline's auto-ingest (Settings →
   *  Meetings). Absent = pipeline default. */
  auto_ingest?: boolean;
  /** Raw audio was purged (storage hygiene — transcript retained).
   *  Playback + retro-diarize become unavailable. */
  audio_purged?: boolean;
  /** Two-phase lifecycle (2026-08-18 postmortem P0 #1):
   *  'pending'    — server entity exists, but NO device has confirmed a
   *                 running recorder. No announce, no title, invisible
   *                 to the user. Expires to 'failed' in place.
   *  'recording'  — a client confirmed mic + MediaRecorder via
   *                 /activate (or, legacy-client compat, uploaded a
   *                 first segment). THIS transition is the only one
   *                 allowed to announce "Recording started".
   *  'discarded'  — soft-deleted tombstone (Recently Deleted): the
   *                 directory and audio stay on disk, restorable, until
   *                 an explicit /purge or the retention sweep. */
  status: 'pending' | 'recording' | 'transcribing' | 'complete' | 'failed' | 'discarded';
  /** The stale sweep completed this capture on its own (no /stop from a
   *  client — a dead phone, or one that was simply OFFLINE for 10+ min).
   *  While set, a late segment REOPENS the capture instead of being
   *  frozen out (offline meeting mode, 2026-10-05); /stop clears it. */
  healed_by_sweep?: boolean;
  /** The full-audio speaker pass has run (finalize or retro). While set,
   *  the rolling per-segment rebuild must NOT touch transcript.md — a
   *  reopened capture's late segments go to seg/*.txt only and the next
   *  finalize re-runs the pass over everything (2026-10-09: a reopen
   *  overwrote a diarized transcript with the plain rolling render). */
  diarized_at?: number;
  /** The post-meeting ingest turn was dispatched once; a second finalize
   *  (reopen → heal) must not summarise the meeting into the chat again —
   *  unless the capture GREW since (an offline phone flushed the rest of
   *  the meeting after a stale heal), in which case the pipeline sends a
   *  re-ingest turn naming the earlier partial finish. These two record
   *  what that first turn covered (2026-10-09: a 63-minute meeting was
   *  summarised from its first 25 minutes and the agent never heard the
   *  rest existed). */
  ingested_at?: number;
  ingested_segments?: number;
  ingested_duration_ms?: number;
  /** Why the capture ended 'failed' (abort-start reason, pending TTL
   *  expiry, supersede, stale heal). Kept in place — never deleted. */
  failed_reason?: string;
  /** Epoch ms of the pending→recording transition. */
  activated_at?: number;
  /** Arrival clock for AUDIO specifically, set on every accepted
   *  segment. Distinct from the manifest mtime that lastActivityMs()
   *  reads: marks, patches and (from 2026-08-27) health pings also move
   *  that, and a stall detector keyed on it would be fooled by a client
   *  that is chattering happily while producing no sound — which is
   *  exactly the incident this was added for. */
  last_segment_at?: number;
  /** Set when the stall detector first notices audio has stopped
   *  arriving on a live recording; cleared the moment a segment lands.
   *  Presence is what makes the warning edge-triggered (one push per
   *  stall, not one per sweep). */
  stalled_since?: number;
  /** Tombstone stamp — when the capture entered Recently Deleted. */
  discarded_at?: number;
  /** Status held at discard time (restore-target hint). */
  pre_discard_status?: 'pending' | 'recording' | 'transcribing' | 'complete' | 'failed';
  started_at: number;          // epoch ms, server clock
  ended_at: number | null;
  /** User-flagged moments (pill flag button / POST marks). The
   *  stitcher renders them as [MARK +MM:SS] lines in position. */
  marks: { t_ms: number }[];
  /** Reserved for speaker naming (deferred; plan §deferred). */
  speakers: Record<string, string>;
  segments: SegmentMeta[];
}

/** HTTP-mappable failure. `status` is the response code the handlers
 *  emit; module-level callers (tests, later pipeline stages) get a
 *  typed error instead of a raw res write. */
export class CaptureError extends Error {
  status: number;
  readonly code: string;
  constructor(status: number, message: string, code = 'capture_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ── Pipeline hooks ─────────────────────────────────────────────────────
//
// capture.ts is deliberately PURE STORAGE + API; everything that
// happens *because* of a capture event (start-message into the linked
// chat, rolling transcription, the diarize pass) hangs off this hooks
// registry, wired at server boot (server.ts → captureTranscribe.ts).
// This is also the extension seam: a fork can hook captures into
// anything without touching the storage contract. No hooks registered
// (unit tests, transcription-less deployments) → stop goes straight to
// 'complete' and everything still works.

export interface CaptureHooks {
  /** The capture ENTITY exists (status 'pending'). NOT a success
   *  signal: no device has confirmed a recorder yet — do not announce,
   *  title, or otherwise tell a human that recording started here
   *  (postmortem 2026-08-18: that announce-at-create was the harm). */
  onCreated?(m: CaptureManifest): void;
  /** pending → recording: a client confirmed mic ownership and a
   *  running MediaRecorder. Fires EXACTLY once per capture — this is
   *  where "Recording started" side-effects belong. */
  onActivated?(m: CaptureManifest): void;
  onSegmentStored?(m: CaptureManifest, seg: SegmentMeta): void;
  /** Claim query — called while stop is being processed, BEFORE any
   *  state is persisted. Return true to CLAIM finalization (capture
   *  parks in 'transcribing' until the claimant calls
   *  finalizeCapture()); false/undefined → immediate 'complete'.
   *  MUST NOT mutate capture state or start finalization here — that
   *  is what onStopCommitted is for (audit 2026-07-09: a claimant that
   *  finalized synchronously raced stopCapture's own save and could
   *  wedge the capture in 'transcribing'). */
  onStopRequested?(m: CaptureManifest): boolean | undefined;
  /** The stop state is durably saved — a claimant starts (or
   *  schedules) finalization HERE. */
  onStopCommitted?(m: CaptureManifest): void;
  /** Title / link / diarize changed (PATCH, or the pipeline's own
   *  end-of-meeting re-title). The transcript pipeline re-pushes the
   *  doc so shelf tabs follow the new name (2026-10-09). */
  onPatched?(m: CaptureManifest): void;
  onSpeakerRename?(id: string): Promise<void>;
  /** Soft-discard (Recently Deleted tombstone) — pipelines drop queued
   *  work; the data stays on disk, restorable. */
  onDiscarded?(id: string): void;
  /** The capture directory is GONE (explicit purge, or hard delete of
   *  an empty terminal husk) — pipelines drop queued work. */
  onDeleted?(id: string): void;
}

/** Who/why for lifecycle mutations — threaded from the HTTP layer into
 *  the audit log (postmortem P0 #3: the DELETE handler ignored `_req`,
 *  so the incident's caller is unknowable forever). */
export interface CaptureActor {
  /** 'pwa-recorder', 'api', 'sweep', … (x-parley-client header). */
  source?: string;
  userAgent?: string;
  remote?: string;
  /** Explicit reason for the action ("user cancel", "getUserMedia
   *  rejected", …). */
  reason?: string;
}

// ── Per-capture mutation serialization ─────────────────────────────────
//
// Every mutator is read-manifest → mutate → save; without ordering,
// last-writer-wins loses data (audit 2026-07-09: a mark flagged during
// an in-flight segment POST vanished; concurrent third-party uploads
// could drop segment entries; stop raced finalize). A per-id promise
// chain is the proportionate fix — no locks file, no API change.
// createCapture serializes on a global key so the one-active rule is
// check-then-act-safe.
const mutexTails = new Map<string, Promise<unknown>>();

function withCaptureLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const tail = mutexTails.get(key) ?? Promise.resolve();
  const next = tail.then(fn, fn);
  // The stored tail swallows rejections (it exists only for ordering);
  // the caller still gets them from `next`. Entry is dropped once this
  // link settles as the current tail, so the map stays bounded.
  const stored = next.then(() => undefined, () => undefined).then(() => {
    if (mutexTails.get(key) === stored) mutexTails.delete(key);
  });
  mutexTails.set(key, stored);
  return next;
}

let hooks: CaptureHooks | null = null;
/** Live voice calls (kind 'live-call') have their own, much smaller
 *  pipeline (captureLive.ts): the transcript comes from the call itself,
 *  so the meeting pipeline's transcription, diarization, titling and
 *  ingest turn must never see them. Routing is by the manifest's kind —
 *  one place, so no hook site can forget. */
let liveCallHooks: CaptureHooks | null = null;

export function setCaptureHooks(h: CaptureHooks | null): void {
  hooks = h;
}

export function setLiveCallHooks(h: CaptureHooks | null): void {
  liveCallHooks = h;
}

function hooksFor(m: Pick<CaptureManifest, 'kind'>): CaptureHooks | null {
  return captureKind(m) === 'live-call' ? liveCallHooks : hooks;
}

/** What a capture is. Absent = 'meeting' (every capture made before
 *  live calls were recorded). */
export type CaptureKind = 'meeting' | 'live-call';
export const CAPTURE_KINDS: readonly CaptureKind[] = ['meeting', 'live-call'];
export function captureKind(m: Pick<CaptureManifest, 'kind'> | null | undefined): CaptureKind {
  return m?.kind === 'live-call' ? 'live-call' : 'meeting';
}

// ── Storage root ───────────────────────────────────────────────────────

let capturesDirOverride: string | null = null;

/** Test seam + explicit boot configuration. Production resolution
 *  order: PARLEY_CAPTURES_DIR (this can point at an agent
 *  workspace so the gateway reads transcripts as plain files) → the
 *  parley data home (dataHome(): PARLEY_HOME, else ~/.parley)
 *  /captures. */
export function initCapture(opts?: { dir?: string }): void {
  capturesDirOverride = opts?.dir ?? null;
}

function capturesDir(): string {
  if (capturesDirOverride) return capturesDirOverride;
  const dirOverride = readEnv('PARLEY_CAPTURES_DIR');
  if (dirOverride) return dirOverride;
  return path.join(dataHome(), 'captures');
}

// capture ids are path components — validate hard so a crafted id can
// never traverse out of the captures dir.
const CAPTURE_ID_RE = /^cap_[0-9]+_[0-9a-f]{6}$/;

function assertValidId(id: string): void {
  if (!CAPTURE_ID_RE.test(id)) throw new CaptureError(400, `invalid capture id: ${id}`);
}

function captureDir(id: string): string { return path.join(capturesDir(), id); }

// Lifecycle audit lives BESIDE the capture dirs (sibling of index.json),
// never inside one — discard/purge/delete of any capture can't touch it.
setAuditFileResolver(() => path.join(capturesDir(), 'audit.log'));

/** Audit-event shorthand: pre-action counts + actor fields. Fire-and-
 *  forget by default (audit never gates storage); await the returned
 *  promise where durability must precede destruction (purge). */
function audit(
  m: CaptureManifest,
  action: string,
  fields: { actor?: CaptureActor; priorStatus?: string; newStatus?: string;
    reason?: string; error?: string; detail?: Record<string, unknown> },
): Promise<void> {
  return recordCaptureEvent({
    capture_id: m.id,
    action,
    reason: fields.reason ?? fields.actor?.reason,
    source: fields.actor?.source ?? 'api',
    user_agent: fields.actor?.userAgent,
    remote: fields.actor?.remote,
    prior_status: fields.priorStatus,
    new_status: fields.newStatus,
    segment_count: m.segments.length,
    total_bytes: m.segments.reduce((s, x) => s + x.bytes, 0),
    result: fields.error ? 'error' : 'ok',
    ...(fields.error ? { error: fields.error } : {}),
    ...(fields.detail ? { detail: fields.detail } : {}),
  });
}

/** Public: a capture's on-disk directory (transcripts, seg/, …).
 *  Pipeline modules and the ingest message build paths from this. */
export function captureDirPath(id: string): string {
  assertValidId(id);
  return captureDir(id);
}

/** Canonical transcript file — ONE definition of the layout fact
 *  "captures store transcript.md" (captureTranscribe's transcriptPath
 *  delegates here). The storage module owns it so the transcript GET
 *  endpoint below never has to reach into the pipeline (audit 2.2). */
export function transcriptFilePath(id: string): string {
  return path.join(captureDirPath(id), 'transcript.md');
}
function manifestPath(id: string): string { return path.join(captureDir(id), 'manifest.json'); }

function extForMime(mime: string): string {
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('wav')) return 'wav';
  return 'bin';
}

export function segmentPath(id: string, seg: SegmentMeta): string {
  return path.join(captureDir(id), 'seg', `${seg.seq}.${extForMime(seg.mime)}`);
}

// ── Atomic JSON persistence ────────────────────────────────────────────
//
// tmp-write + rename in the same directory: a crash mid-write leaves
// the old file intact, never a torn one. Same idiom for manifests and
// the index.

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 1));
  await fs.rename(tmp, file);
}

async function readManifest(id: string): Promise<CaptureManifest> {
  assertValidId(id);
  try {
    const raw = await fs.readFile(manifestPath(id), 'utf8');
    return JSON.parse(raw) as CaptureManifest;
  } catch {
    throw new CaptureError(404, `unknown capture: ${id}`);
  }
}

async function saveManifest(m: CaptureManifest): Promise<void> {
  await writeJsonAtomic(manifestPath(m.id), m);
  await rebuildIndex();
}

/** index.json is a CACHE of the manifests (one summary row each),
 *  rebuilt on every mutation. O(captures) reads per write is fine at
 *  the dozens-of-meetings scale; being derivable means it can never
 *  disagree with the manifests it summarizes. */
async function rebuildIndex(): Promise<void> {
  // The cache mirrors ALL manifests, tombstones included — it must
  // never disagree with disk; view-level filtering happens in list
  // consumers.
  const rows = await listCaptures({ includeDiscarded: true });
  await writeJsonAtomic(path.join(capturesDir(), 'index.json'), { captures: rows });
}

export interface CaptureSummary {
  id: string;
  /** Always present ('meeting' for captures made before kinds). */
  kind: CaptureKind;
  /** Camera frames kept (0 = audio only). */
  frame_count?: number;
  text_only?: boolean;
  title: string;
  linked_chat: string | null;
  diarize: boolean;
  /** Per-capture override of the pipeline's auto-ingest (Settings →
   *  Meetings). Absent = pipeline default. */
  auto_ingest?: boolean;
  /** Raw audio was purged (storage hygiene — transcript retained).
   *  Playback + retro-diarize become unavailable. */
  audio_purged?: boolean;
  status: CaptureManifest['status'];
  /** Why the capture ended 'failed' (abort/expiry/heal reason). */
  failed_reason?: string;
  /** Tombstone stamp — present only for Recently Deleted rows. */
  discarded_at?: number;
  started_at: number;
  ended_at: number | null;
  segment_count: number;
  total_bytes: number;
  duration_ms: number;
  /** The meeting's transcript card in `linked_chat` (docs/ARTIFACTS.md):
   *  GET …/sessions/{linked_chat}/messages?around=<artifact_id>. Set by
   *  the list/detail handlers, absent when the meeting has no card. */
  artifact_id?: string;
}

/** Meeting length from the MANIFEST — wall clock when the capture has
 *  ended, else the last sealed segment's offset. Independent of the
 *  audio: the client shows this before (or without) loading a byte of
 *  playback (Regression: duration must be available before audio loads). */
export function captureDurationMs(m: Pick<CaptureManifest, 'started_at' | 'ended_at' | 'segments'>): number {
  const last = m.segments[m.segments.length - 1];
  return m.ended_at ? Math.max(0, m.ended_at - m.started_at) : (last ? last.t0_ms : 0);
}

function summarize(m: CaptureManifest): CaptureSummary {
  return {
    id: m.id,
    kind: captureKind(m),
    ...(m.text_only ? { text_only: true } : {}),
    ...(m.frames?.count ? { frame_count: m.frames.count } : {}),
    title: m.title,
    linked_chat: m.linked_chat,
    diarize: m.diarize,
    status: m.status,
    ...(m.failed_reason ? { failed_reason: m.failed_reason } : {}),
    ...(m.discarded_at ? { discarded_at: m.discarded_at } : {}),
    started_at: m.started_at,
    ended_at: m.ended_at,
    segment_count: m.segments.length,
    total_bytes: m.segments.reduce((s, x) => s + x.bytes, 0),
    duration_ms: captureDurationMs(m),
  };
}

// ── Core operations (module-level, unit-testable) ─────────────────────

/** Stale-recording auto-heal: a crash (battery death mid-meeting)
 *  leaves status 'recording' forever, which would wedge the
 *  one-active-capture rule. Anything "recording" with no activity for
 *  this long is failed in place when the next capture starts. */
const STALE_RECORDING_MS = 10 * 60 * 1000;

/** Stall warning: audio should arrive every SEGMENT_MS (45s on the
 *  client), so two missed segments means something is wrong NOW —
 *  long before the 10-minute heal quietly buries the recording.
 *
 *  Incident 2026-08-27: an hour-long meeting produced ZERO segments.
 *  The server knew at 14:10 that no audio had ever arrived; it said
 *  nothing until the 14:18 sweep, and said nothing to the USER at all.
 *  The phone kept showing a running timer until 15:30 and the meeting
 *  was gone. A recording that is silently not recording is the worst
 *  failure this feature has, so the server now says so out loud —
 *  in-band (capture_changed) and out-of-band (push, which reaches a
 *  pocketed phone even if its page is frozen).
 *
 *  Warn, do NOT fail: a stall is often recoverable (route change, a
 *  backgrounded tab catching up), and the existing 10-minute heal
 *  already owns the terminal decision. */
const STALL_WARN_MS = 2 * 60 * 1000;

/** The AUDIO arrival clock — segments only. Deliberately NOT
 *  lastActivityMs(), which reads the manifest mtime and therefore also
 *  moves on marks, patches and health pings; keying the stall detector
 *  on that would let a chatty-but-silent client look healthy, which is
 *  precisely the failure being detected. Falls back to activation (a
 *  capture that never produced its FIRST segment is the incident case
 *  and must warn too). */
function lastAudioMs(m: CaptureManifest): number {
  return m.last_segment_at ?? m.activated_at ?? m.started_at;
}

async function lastActivityMs(m: CaptureManifest): Promise<number> {
  // ARRIVAL clock, not meeting-relative time: manifest mtime moves on
  // every accepted segment/mark/patch. The previous started_at+t0
  // arithmetic made a paused meeting or an offline upload backlog look
  // "stale" after 10 wall-clock minutes (audit 2026-07-09 #11).
  try {
    const st = await fs.stat(manifestPath(m.id));
    return Math.max(st.mtimeMs, m.started_at);
  } catch {
    return m.started_at;
  }
}

/** A 'pending' capture that never activated is a startup that never
 *  finished (mic prompt hanging, page reloaded, phone frozen). Past
 *  this TTL it is FAILED IN PLACE — never recursively deleted
 *  (postmortem P0 #1 step 6). Generous vs the client's ~20s startup
 *  timeout so slow-but-honest activations still land. */
const PENDING_TTL_MS = 2 * 60 * 1000;

/** Recently Deleted retention: a discarded capture stays on disk,
 *  restorable, for this long before the sweep purges it (audited). */
const DISCARD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Out-of-band stall warning. A push is the only channel that reaches
 *  a phone whose page is frozen or pocketed — the exact situation in
 *  which a silent recording is most costly, because the user is in a
 *  meeting believing it is being captured.
 *
 *  Best-effort by construction: push may be unconfigured (no VAPID) or
 *  have no subscriptions, and a recording must never fail because a
 *  notification could not be sent. Import is lazy so capture.ts stays
 *  usable in unit tests that never touch the notification stack.
 *
 *  The copy names the ACTION, not the diagnosis: the user cannot fix a
 *  stalled uploader, but they can look at their phone — which is all
 *  that was needed on 2026-08-27 to save the meeting. */
export interface StallWarningPayload {
  title: string;
  body: string;
  chat_id?: string;
  tag: string;
}

/** Where the warning goes. Push ownership decides the lane: when the
 *  backend plugin owns push (PARLEY_PUSH_OWNED_BY_PLUGIN) it holds every
 *  subscription \u2014 web AND the native shell's APNs tokens \u2014 and this
 *  proxy's own store is empty, which is exactly how the 2026-10-21
 *  warning was "sent" to nobody while a phone with a registered APNs
 *  token sat in the meeting. Returns a delivery summary for the audit. */
type StallNotifier = (payload: StallWarningPayload) => Promise<Record<string, unknown>>;

async function defaultStallNotifier(payload: StallWarningPayload): Promise<Record<string, unknown>> {
  const { isPushOwnedByPlugin, delegateSystemPush } = await import('./notifications/delegate.ts');
  if (isPushOwnedByPlugin()) {
    const r = await delegateSystemPush(payload);
    return { lane: 'plugin', status: r.status, ...(r.body && typeof r.body === 'object' ? r.body : {}) };
  }
  const { dispatchPush, plainPushBody } = await import('./notifications/dispatch.ts');
  const r = await dispatchPush({ ...payload, body: plainPushBody(payload.body) });
  return { lane: 'proxy', ...r };
}

let stallNotifier: StallNotifier = defaultStallNotifier;
let testWarnings: Promise<void>[] | undefined;

/** Tests can collect the background tasks, including the health lookup
 *  before delivery and enqueueing the audit event after delivery. */
export function __setStallNotifierForTest(fn: StallNotifier | null, pending?: Promise<void>[]): void {
  testWarnings = pending;
  stallNotifier = fn ?? defaultStallNotifier;
}

/** The words of the warning. The server cannot tell a phone that stopped
 *  recording from a phone that has no connection to it — both look like
 *  silence (2026-12-14: a 68-minute meeting recorded perfectly on a locked
 *  phone in a factory with no route to the server, while this warning said
 *  it "may not be recording"). When the phone's last report said it was
 *  recording, say what is actually known: we have not heard from it. */
export function stallWarningText(m: CaptureManifest, silentForMs: number, lastHealth: any): { title: string; body: string } {
  const mins = Math.max(1, Math.round(silentForMs / 60000));
  const got = m.segments.length;
  if (lastHealth && lastHealth.recorder_state === 'recording') {
    return {
      title: `"${m.title}": no contact with your device for ${mins}m`,
      body: `${got ? `${got} segment${got === 1 ? '' : 's'} received so far. ` : ''}If the device is only offline it keeps recording and uploads when it reconnects. If the microphone indicator is off, open Parley.`,
    };
  }
  return {
    title: `\u26a0\ufe0f "${m.title}" may not be recording`,
    body: got === 0
      ? `No audio has reached the server since it started ${mins}m ago. Open Parley to check.`
      : `Audio stopped arriving ${mins}m ago (${got} segments saved). Open Parley to check.`,
  };
}

async function warnStalledCapture(m: CaptureManifest, silentForMs: number): Promise<void> {
  const { title, body } = stallWarningText(m, silentForMs, await getHealth(m.id));
  const payload: StallWarningPayload = {
    title,
    body,
    chat_id: m.linked_chat || undefined,
    // Stable tag: a stall that persists across sweeps must not stack
    // duplicate banners. (Re-warning is already edge-triggered by
    // stalled_since; this is belt-and-braces for multi-device.)
    tag: `capture-stall-${m.id}`,
  };
  try {
    const result = await stallNotifier(payload);
    // Audited so the trail answers "did the warning reach a device?" \u2014
    // the one question the 2026-10-21 log could not.
    void audit(m, 'stall-push', { actor: { source: 'sweep' }, detail: result });
  } catch (e) {
    const error = String((e as Error)?.message || e);
    console.warn(`[capture] stall push failed for ${m.id}: ${error}`);
    void audit(m, 'stall-push', { actor: { source: 'sweep' }, error, detail: { lane: 'none' } });
  }
}

/** Janitor pass over every capture — the stale-recording heal it always
 *  had, plus pending-TTL expiry and Recently-Deleted retention. Runs
 *  under the create lock (createCapture calls it inline; server boot
 *  schedules it periodically). Every transition is failed/completed IN
 *  PLACE and audited; the ONLY destructive branch is the
 *  retention-expired purge of a capture the user already discarded. */
export function sweepCaptures(): Promise<void> {
  return withCaptureLock('__create__', () => sweepLocked());
}

async function sweepLocked(opts?: { supersedePending?: boolean }): Promise<void> {
  for (const row of await listCaptures({ includeDiscarded: true })) {
    try {
      if (row.status === 'recording') {
        // Stale-recording auto-heal (unchanged direction — audit
        // 2026-07-09): a crashed capture WITH sealed audio is a real
        // meeting — complete it; only a segment-less husk fails.
        await withCaptureLock(row.id, async () => {
          const m = await readManifest(row.id);
          if (m.status !== 'recording') return;
          // The phone says it is recording and its audio counter is
          // moving: audio exists, it just has not reached us (slow or
          // dead uplink; the client's IDB holds it). Neither a "may not
          // be recording" push nor a heal is true of that — skip both.
          // The heal still fires once the pings stop or the counter
          // freezes (a really dead phone), on the usual audio clock.
          if (await clientProvablyRecording(m.id)) {
            if (!healDeferredAudited.has(m.id) && Date.now() - lastAudioMs(m) > STALL_WARN_MS) {
              healDeferredAudited.add(m.id);
              void audit(m, 'heal-deferred', {
                actor: { source: 'sweep' },
                reason: 'no audio arriving, but the client reports it is recording (chunk counter moving) — upload backlog, not a stall',
              });
            }
            return;
          }
          // Stall WARNING first — it must be able to fire on a capture
          // that the heal below will not touch yet (the whole point is
          // to speak up minutes earlier than the terminal verdict).
          const audioSilentFor = Date.now() - lastAudioMs(m);
          // A live call's recorder is the audio bridge, not a phone: a
          // "your recording may have stopped" push is about a meeting.
          // A call whose bridge died is still healed below.
          if (captureKind(m) !== 'live-call' && audioSilentFor > STALL_WARN_MS && m.stalled_since == null) {
            m.stalled_since = Date.now();
            await saveManifest(m);
            const mins = Math.round(audioSilentFor / 60000);
            void audit(m, 'stall-warn', {
              actor: { source: 'sweep' },
              reason: `no audio for ${mins}m (${m.segments.length} segments so far)`,
            });
            notifyChanged(m, 'stalled');
            const warning = warnStalledCapture(m, audioSilentFor);
            testWarnings?.push(warning);
          }
          if (Date.now() - await lastActivityMs(m) <= STALE_RECORDING_MS) return;
          // The phone's LAST word was "recording" and it never said stop:
          // most likely it is still recording with no route to us. Finalising
          // now transcribes a fragment and sends the agent a half meeting
          // (2026-12-14: healed at 17:42 on 2 of 91 segments). Hold the heal
          // while that report is recent enough to believe; a phone that
          // really died is still finalised, later.
          if (await phoneLastSaidRecording(m.id)) {
            if (!healDeferredAudited.has(`${m.id}:silent`)) {
              healDeferredAudited.add(`${m.id}:silent`);
              void audit(m, 'heal-deferred', {
                actor: { source: 'sweep' },
                reason: `no contact, but the device's last report said it was recording — waiting up to ${Math.round(PHONE_SILENT_HEAL_MS / 3600000)}h before finalising`,
              });
            }
            return;
          }
          // A capture with NO segments here but audio ON THE DEVICE (the
          // client's health pings reported sealed segments / chunks) is a
          // meeting whose uploads never arrived — Regression: 83
          // segments sealed on the phone over 63 min, zero reached the
          // server. Failing it would freeze those segments out for good
          // (409 → the client parks them). It is healed like a
          // segment-bearing capture instead: provisionally complete,
          // reopened by the first segment that lands.
          const deviceHasAudio = await (async () => {
            const h = await getHealth(m.id);
            return !!h && ((Number(h.sealed_segments) || 0) > 0 || (Number(h.chunks) || 0) > 0);
          })();
          if (!m.segments.length && !deviceHasAudio) {
            void audit(m, 'stale-heal', {
              actor: { source: 'sweep' }, priorStatus: m.status, newStatus: 'failed',
              reason: `no activity for ${Math.round(STALE_RECORDING_MS / 60000)}m — healed in place`,
            });
            m.status = 'failed';
            m.failed_reason = 'stale recording — no activity, no audio';
            m.healed_by_sweep = true;
            m.ended_at = Date.now();
            await saveManifest(m);
            notifyChanged(m, 'completed');
            return;
          }
          if (!m.segments.length) {
            // Audio exists on the device: keep the door open. No pipeline
            // claim (nothing to transcribe yet) — the heal below marks it
            // provisionally complete so a late segment reopens it.
            m.healed_by_sweep = true;
            m.ended_at = endedAtFor(m);
            m.status = 'complete';
            void audit(m, 'stale-heal', {
              actor: { source: 'sweep' }, priorStatus: 'recording', newStatus: 'complete',
              reason: `no activity for ${Math.round(STALE_RECORDING_MS / 60000)}m, no audio arrived, but the device reported audio — kept reopenable`,
            });
            await saveManifest(m);
            notifyChanged(m, 'completed');
            return;
          }
          // A segment-bearing capture is a real meeting: heal it the way a
          // /stop would — through the transcription pipeline's claim, so it
          // gets its final transcript, the speaker pass and the ingest turn.
          // Flipping straight to 'complete' (the pre-2026-10-09 heal) left
          // every stalled meeting without speaker labels and still saying
          // "recording in progress" in the reader.
          // The verdict is still the SWEEP's, not a client's: a phone that
          // was offline in a conference room still holds the rest of this
          // meeting in its buffer, so late segments reopen the capture
          // (putSegmentLocked) rather than parking forever as "frozen".
          m.healed_by_sweep = true;
          m.ended_at = endedAtFor(m);
          let claimed = false;
          try { claimed = hooksFor(m)?.onStopRequested?.(m) === true; } catch { /* hook errors never break the heal */ }
          m.status = claimed ? 'transcribing' : 'complete';
          void audit(m, 'stale-heal', {
            actor: { source: 'sweep' }, priorStatus: 'recording', newStatus: m.status,
            reason: `no activity for ${Math.round(STALE_RECORDING_MS / 60000)}m — healed ${claimed ? 'via the transcription pipeline' : 'in place'}`,
          });
          await saveManifest(m);
          notifyChanged(m, claimed ? 'stopped' : 'completed');
          if (claimed) {
            try { hooksFor(m)?.onStopCommitted?.(m); } catch { /* hook errors never break the heal */ }
          }
        });
      } else if (row.status === 'pending') {
        await withCaptureLock(row.id, async () => {
          const m = await readManifest(row.id);
          if (m.status !== 'pending') return;
          const expired = Date.now() - await lastActivityMs(m) > PENDING_TTL_MS;
          // A zero-segment pending is an inert placeholder; a NEW create
          // supersedes it immediately so a hung phone can't wedge the
          // one-active rule for the healthy device retrying.
          // A live call's placeholder is never superseded: it activates
          // within a second of being made, by a different client (the
          // audio bridge) than the meeting recorder whose create runs
          // this sweep.
          const superseded = !!opts?.supersedePending && !m.segments.length && captureKind(m) !== 'live-call';
          if (!expired && !superseded) return;
          void audit(m, 'expire-pending', {
            actor: { source: 'sweep' }, priorStatus: 'pending', newStatus: 'failed',
            reason: superseded
              ? 'superseded by a new capture before activation'
              : 'never activated — pending TTL expired',
          });
          m.status = 'failed';
          m.failed_reason = superseded
            ? 'superseded by a new capture before activation'
            : 'start never completed (pending expired without activation)';
          m.ended_at = Date.now();
          await saveManifest(m);
          notifyChanged(m, 'completed');
        });
      } else if (row.status === 'discarded') {
        const m = await readManifest(row.id);
        const age = Date.now() - (m.discarded_at ?? Date.now());
        if (m.discarded_at && age > DISCARD_RETENTION_MS) {
          await withCaptureLock(row.id, () => purgeCaptureLocked(row.id, {
            source: 'sweep',
            reason: `Recently Deleted retention (${Math.round(DISCARD_RETENTION_MS / 86400000)}d) elapsed`,
          })).catch(() => { /* raced a restore — fine */ });
        }
      }
    } catch { /* torn row — skip, never wedge the sweep */ }
  }
}

export interface CreateCaptureOpts {
  /** Default 'meeting'. */
  kind?: CaptureKind;
  text_only?: boolean;
  title?: string;
  linkedChat?: string | null;
  diarize?: boolean;
  autoIngest?: boolean;
  mintedSession?: boolean;
  /** Client-minted id (offline-first meeting mode, 2026-10-05): the
   *  recorder names the capture before it has any network, buffers
   *  audio under that name, and registers it here when it can. Must
   *  match CAPTURE_ID_RE. An id that already exists returns the existing
   *  manifest unchanged (lost-ack retry), whatever its status. */
  id?: string;
  actor?: CaptureActor;
}

export function createCapture(opts: CreateCaptureOpts): Promise<CaptureManifest> {
  // Global-key lock: the one-active rule is check-then-act, so two
  // concurrent creates must serialize (audit 2026-07-09).
  return withCaptureLock('__create__', () => createCaptureLocked(opts));
}

/** `{ manifest, created }` — `created=false` is the idempotent replay of a
 *  client-minted id the server already knows (HTTP answers 200, not 201). */
export function createOrGetCapture(opts: CreateCaptureOpts): Promise<{ manifest: CaptureManifest; created: boolean }> {
  return withCaptureLock('__create__', async () => {
    if (opts.id) {
      assertValidId(opts.id);
      try {
        return { manifest: await readManifest(opts.id), created: false };
      } catch { /* unknown — fall through to create */ }
    }
    return { manifest: await createCaptureLocked(opts), created: true };
  });
}

async function createCaptureLocked(opts: CreateCaptureOpts): Promise<CaptureManifest> {
  await fs.mkdir(capturesDir(), { recursive: true });
  if (opts.id) {
    assertValidId(opts.id);
    // Idempotent for the direct API too: a replayed create of a known id
    // is the same capture, not a one-active-rule violation.
    try { return await readManifest(opts.id); } catch { /* new */ }
  }
  // Heal/expire first, then enforce one ACTIVE capture at a time
  // (plan §3.1, v1). Pending placeholders never block — they are
  // superseded (failed in place) by the sweep above.
  // The rule is about MEETINGS (one phone-mic recording at a time). A
  // live call is recorded beside whatever else runs: a call during a
  // meeting is recorded, and neither blocks the other.
  const kind: CaptureKind = opts.kind === 'live-call' ? 'live-call' : 'meeting';
  await sweepLocked({ supersedePending: kind === 'meeting' });
  if (kind === 'meeting') {
    for (const row of await listCaptures()) {
      if (row.status === 'recording' && row.kind !== 'live-call') {
        throw new CaptureError(409, `capture ${row.id} is already recording`);
      }
    }
  }
  const id = opts.id || `cap_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const manifest: CaptureManifest = {
    id,
    ...(kind === 'live-call' ? { kind, ...(opts.text_only ? { text_only: true } : {}) } : {}),
    title: opts.title?.trim() || `${kind === 'live-call' ? 'Live call' : 'Meeting'} ${new Date().toISOString().slice(0, 10)}`,
    linked_chat: opts.linkedChat ?? null,
    ...(opts.mintedSession ? { minted_session: true } : {}),
    // default ON for meetings (plan §1.5); a live call is never diarized
    diarize: kind === 'live-call' ? false : opts.diarize !== false,
    ...(typeof opts.autoIngest === 'boolean' ? { auto_ingest: opts.autoIngest } : {}),
    // PENDING, not recording (postmortem P0 #1): nothing may claim
    // "recording started" until a device proves a running recorder
    // via /activate (or a legacy client's first segment).
    status: 'pending',
    started_at: Date.now(),
    ended_at: null,
    marks: [],
    speakers: {},
    segments: [],
    ...(kind === 'live-call' ? { live: { reconnects: [], counters: {} } } : {}),
  };
  await fs.mkdir(path.join(captureDir(id), 'seg'), { recursive: true });
  await saveManifest(manifest);
  void audit(manifest, 'create', { actor: opts.actor, newStatus: 'pending' });
  notifyChanged(manifest, 'created');
  try { hooksFor(manifest)?.onCreated?.(manifest); } catch { /* hook errors never break storage */ }
  return manifest;
}

/** pending → recording, atomically, once. The client calls this AFTER
 *  mic acquisition and a verified MediaRecorder.start() — this
 *  transition (and only this) fires onActivated ("Recording started").
 *  Idempotent for retries: an already-recording capture returns as-is
 *  without re-firing the hook. */
export function activateCapture(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock(id, () => activateCaptureLocked(id, actor));
}

async function activateCaptureLocked(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  const m = await readManifest(id);
  if (m.status === 'recording') return m;   // retry after a lost ack
  if (m.status !== 'pending') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; cannot activate`);
  }
  m.status = 'recording';
  m.activated_at = Date.now();
  await saveManifest(m);
  void audit(m, 'activate', { actor, priorStatus: 'pending', newStatus: 'recording' });
  notifyChanged(m, 'activated');
  try { hooksFor(m)?.onActivated?.(m); } catch { /* hook errors never break storage */ }
  return m;
}

/** Startup failure: mark a pending capture failed IN PLACE with the
 *  reason (mic denied, recorder threw, timeout). Never deletes
 *  anything, never touches a capture that has segments or already
 *  activated — those are real recordings; use /discard deliberately. */
export function abortStartCapture(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock(id, () => abortStartCaptureLocked(id, actor));
}

async function abortStartCaptureLocked(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  const m = await readManifest(id);
  if (m.status === 'failed') return m;      // expired/superseded meanwhile — same outcome
  if (m.status !== 'pending') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; abort-start only applies to a pending capture`);
  }
  if (m.segments.length) {
    throw new CaptureError(409, `capture ${id} has ${m.segments.length} segments; use /discard`);
  }
  const reason = actor?.reason?.trim() || 'startup aborted (no reason given)';
  m.status = 'failed';
  m.failed_reason = reason;
  m.ended_at = Date.now();
  await saveManifest(m);
  void audit(m, 'abort-start', { actor, reason, priorStatus: 'pending', newStatus: 'failed' });
  notifyChanged(m, 'completed');
  return m;
}

export function putSegment(
  id: string,
  seq: number,
  body: Buffer,
  meta: { t0Ms: number; nextT0Ms?: number; mime: string; sha256?: string },
  actor?: CaptureActor,
): Promise<{ manifest: CaptureManifest; duplicate: boolean }> {
  return withCaptureLock(id, () => putSegmentLocked(id, seq, body, meta, actor));
}

async function putSegmentLocked(
  id: string,
  seq: number,
  body: Buffer,
  meta: { t0Ms: number; nextT0Ms?: number; mime: string; sha256?: string },
  actor?: CaptureActor,
): Promise<{ manifest: CaptureManifest; duplicate: boolean }> {
  const m = await readManifest(id);
  if (m.text_only) throw new CaptureError(409, 'Text-only calls cannot store media', 'text_only');
  if (m.audio_purged || m.status === 'discarded' || (m.status === 'failed' && !m.healed_by_sweep)) {
    throw new CaptureError(409, `capture ${id} is ${m.status}; segments are frozen`, 'frozen');
  }
  // Segments are accepted while recording AND after stop (the client
  // uploader is resumable by design — an outage during the meeting
  // means the tail segments arrive after /stop). Only terminal states
  // refuse. Keep legacy wording for installed clients.
  //
  // One terminal state is provisional: a capture the stale SWEEP
  // completed (no client ever said /stop). Audio arriving for it means
  // the client was offline, not dead — reopen and keep recording; the
  // client's deferred /stop (or the next heal) closes it again.
  let reopened = false;
  if ((m.status === 'complete' || m.status === 'failed') && m.healed_by_sweep) {
    m.status = 'recording';
    m.ended_at = null;
    delete m.healed_by_sweep;
    delete m.failed_reason;
    reopened = true;
  }
  if (!Number.isInteger(seq) || seq < 0) throw new CaptureError(400, `invalid seq: ${seq}`);
  if (!body.length) throw new CaptureError(400, 'empty segment body');
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  if (meta.sha256 && meta.sha256.toLowerCase() !== sha) {
    throw new CaptureError(409, `sha256 mismatch on segment ${seq} (corrupt upload — retry)`, 'sha_mismatch');
  }
  const existing = m.segments.find((s) => s.seq === seq);
  if (existing) {
    // Idempotent re-upload: the client deletes its IDB copy only on
    // ack, so a lost ack means the same bytes come again. Same sha →
    // ack again silently; different sha → the client has diverged.
    if (existing.sha256 === sha) return { manifest: m, duplicate: true };
    throw new CaptureError(409, `segment ${seq} already stored with different content`, 'sequence_conflict');
  }
  if (m.status === 'complete' || m.status === 'failed') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; segments are frozen`, 'frozen');
  }
  const seg: SegmentMeta = {
    seq,
    t0_ms: Math.max(0, Math.floor(meta.t0Ms || 0)),
    ...(meta.nextT0Ms != null && Number.isSafeInteger(meta.nextT0Ms) && meta.nextT0Ms > meta.t0Ms
      ? { next_t0_ms: meta.nextT0Ms } : {}),
    bytes: body.length,
    mime: meta.mime || 'application/octet-stream',
    sha256: sha,
  };
  // Compat gate (postmortem §compat): a legacy client never calls
  // /activate — real audio arriving IS the proof a recorder runs, so
  // the first segment implies activation (announce fires here, once).
  const impliedActivation = m.status === 'pending';
  if (impliedActivation) {
    m.status = 'recording';
    m.activated_at = Date.now();
  }
  void audit(m, 'segment', { actor, detail: { seq, bytes: body.length } });
  await fs.mkdir(path.dirname(segmentPath(id, seg)), { recursive: true });
  await fs.writeFile(segmentPath(id, seg), body);
  m.segments.push(seg);
  m.segments.sort((a, b) => a.seq - b.seq);
  m.last_segment_at = Date.now();
  // Audio is flowing again — clear any stall flag so a later stall
  // re-warns instead of staying silent because the field is still set.
  const wasStalled = m.stalled_since != null;
  delete m.stalled_since;
  await saveManifest(m);
  if (reopened) {
    void audit(m, 'reopen', {
      actor, priorStatus: 'complete', newStatus: 'recording',
      reason: 'segment arrived after a stale-heal — the client was offline, not gone',
    });
    notifyChanged(m, 'reopened');
  }
  if (wasStalled) {
    void audit(m, 'stall-cleared', {
      actor, reason: 'segment arrived after a stall warning',
    });
    notifyChanged(m, 'recovered');
  }
  if (impliedActivation) {
    void audit(m, 'activate', {
      actor, priorStatus: 'pending', newStatus: 'recording',
      reason: 'implied by first segment (legacy client compat)',
    });
    notifyChanged(m, 'activated');
    try { hooksFor(m)?.onActivated?.(m); } catch { /* hook errors never break storage */ }
  }
  try { hooksFor(m)?.onSegmentStored?.(m, seg); } catch { /* hook errors never break storage */ }
  return { manifest: m, duplicate: false };
}

export function addMark(id: string, tMs: number): Promise<CaptureManifest> {
  return withCaptureLock(id, () => addMarkLocked(id, tMs));
}

async function addMarkLocked(id: string, tMs: number): Promise<CaptureManifest> {
  const m = await readManifest(id);
  const t_ms = Math.max(0, Math.floor(tMs || 0));
  if (m.marks.some(mark => mark.t_ms === t_ms)) return m;
  if (m.status !== 'recording') throw new CaptureError(409, `capture ${id} is not recording`);
  m.marks.push({ t_ms });
  await saveManifest(m);
  return m;
}

// ── Camera frames + the recorder's notes ───────────────────

/** A JPEG starts FF D8. Anything else is refused (400) — this route
 *  stores what a browser camera produced, nothing else. */
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

function framesDir(id: string): string { return path.join(captureDir(id), 'frames'); }
const FRAME_FILE_RE = /^(\d+)\.jpg$/;

function assertLiveCall(m: CaptureManifest, what: string): void {
  if (captureKind(m) !== 'live-call') {
    throw new CaptureError(409, `capture ${m.id} is a ${captureKind(m)}; ${what} belong to live calls`);
  }
}

/** Keep one camera frame at `tMs` (ms since the capture's
 *  recording began) as frames/<t_ms>.jpg. Idempotent: the same bytes
 *  at the same time ack as a duplicate; a different frame at a time
 *  already taken moves to the next free millisecond. Frozen once the
 *  capture is finished, like segments. */
export function putFrame(id: string, tMs: number, body: Buffer): Promise<{ t_ms: number; duplicate: boolean }> {
  return withCaptureLock(id, () => putFrameLocked(id, tMs, body));
}

/** A frame's time: a whole, non-negative number of milliseconds no later
 *  than MAX_FRAME_T_MS (~31 years: far past any call, and every value
 *  prints as plain digits, so frames/<t>.jpg can be listed back). */
export const MAX_FRAME_T_MS = 1e12;
const MAX_FRAME_SLOT_PROBES = 1000;
export function validFrameTime(tMs: number): boolean {
  return Number.isFinite(tMs) && tMs >= 0 && tMs <= MAX_FRAME_T_MS;
}

/** The `t_ms` query value of a frame upload, or NaN when it is missing,
 *  blank or not a plain number (Number('') would be 0). */
export function parseFrameTime(raw: string | null): number {
  if (raw == null || !/^\d+(\.\d+)?$/.test(raw.trim())) return NaN;
  return Number(raw.trim());
}

async function putFrameLocked(id: string, tMs: number, body: Buffer): Promise<{ t_ms: number; duplicate: boolean }> {
  const m = await readManifest(id);
  if (m.text_only) throw new CaptureError(409, 'Text-only calls cannot store media', 'text_only');
  if (m.audio_purged) throw new CaptureError(409, 'Capture media was purged');
  if (m.status !== 'recording' && m.status !== 'transcribing' && m.status !== 'pending') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; frames are frozen`);
  }
  if (!validFrameTime(tMs)) throw new CaptureError(400, `invalid t_ms: ${tMs}`);
  if (body.length < 4 || body[0] !== 0xff || body[1] !== 0xd8) throw new CaptureError(400, 'a frame must be a JPEG');
  const dir = framesDir(id);
  await fs.mkdir(dir, { recursive: true });
  // Two different frames for the same millisecond: the later one moves up
  // a millisecond at a time — a bounded number of times (live #3: an
  // unbounded loop at t ≥ 2^53, where t + 1 === t, held the capture lock
  // forever).
  let t = Math.floor(tMs);
  for (let attempt = 0; ; attempt++) {
    if (attempt >= MAX_FRAME_SLOT_PROBES) throw new CaptureError(409, `no free frame slot near t_ms ${Math.floor(tMs)}`);
    const file = path.join(dir, `${t}.jpg`);
    let existing: Buffer | null = null;
    try { existing = await fs.readFile(file); } catch { /* free */ }
    if (!existing) {
      await fs.writeFile(file, body);
      break;
    }
    if (existing.equals(body)) return { t_ms: t, duplicate: true };
    t += 1;
  }
  const f = m.frames ?? { count: 0, bytes: 0, first_t_ms: t, last_t_ms: t };
  f.count += 1;
  f.bytes += body.length;
  f.first_t_ms = Math.min(f.first_t_ms, t);
  f.last_t_ms = Math.max(f.last_t_ms, t);
  m.frames = f;
  await saveManifest(m);
  return { t_ms: t, duplicate: false };
}

/** The frames of a capture, oldest first: [{t_ms, bytes}]. The
 *  directory is the truth (the manifest only counts). */
export async function listFrames(id: string): Promise<{ t_ms: number; bytes: number }[]> {
  assertValidId(id);
  let names: string[] = [];
  try { names = await fs.readdir(framesDir(id)); } catch { return []; }
  const out: { t_ms: number; bytes: number }[] = [];
  for (const n of names) {
    const hit = FRAME_FILE_RE.exec(n);
    if (!hit) continue;
    try { out.push({ t_ms: Number(hit[1]), bytes: (await fs.stat(path.join(framesDir(id), n))).size }); } catch { /* raced a purge */ }
  }
  return out.sort((a, b) => a.t_ms - b.t_ms);
}

export function framePath(id: string, tMs: number): string {
  assertValidId(id);
  if (!Number.isInteger(tMs) || tMs < 0) throw new CaptureError(400, `invalid t_ms: ${tMs}`);
  return path.join(framesDir(id), `${tMs}.jpg`);
}

export interface LiveNote {
  reconnect?: { t_ms?: number; connection?: number };
  counters?: Record<string, unknown>;
  ended?: { t_ms?: number; reason?: string };
}

/** What the live-call recorder says about the call, merged into the
 *  manifest's `live` block: a reconnect is appended, counters are
 *  merged (numbers only), the end is recorded once. Allowed until the
 *  capture is discarded — the closing notes arrive just before /stop. */
export function recordLiveNote(id: string, note: LiveNote): Promise<CaptureManifest> {
  return withCaptureLock(id, async () => {
    const m = await readManifest(id);
    assertLiveCall(m, 'live notes');
    if (m.status === 'discarded') throw new CaptureError(409, `capture ${id} is discarded`);
    const live = m.live ?? { reconnects: [], counters: {} };
    if (note.reconnect && typeof note.reconnect === 'object') {
      if (live.reconnects.length < 500) {
        live.reconnects.push({
          t_ms: Math.max(0, Math.floor(Number(note.reconnect.t_ms) || 0)),
          connection: Math.max(0, Math.floor(Number(note.reconnect.connection) || 0)),
        });
      }
    }
    if (note.counters && typeof note.counters === 'object') {
      for (const [k, v] of Object.entries(note.counters)) {
        if (/^[a-z0-9_]{1,64}$/.test(k) && typeof v === 'number' && Number.isFinite(v)) live.counters[k] = v;
      }
    }
    if (note.ended && typeof note.ended === 'object' && !live.ended) {
      live.ended = {
        t_ms: Math.max(0, Math.floor(Number(note.ended.t_ms) || 0)),
        reason: String(note.ended.reason || '').slice(0, 300),
      };
    }
    m.live = live;
    await saveManifest(m);
    return m;
  });
}

/** Count of transcript lines a live call has (captureLive.ts keeps the
 *  lines themselves in lines.jsonl). */
export function setLiveLineCount(id: string, n: number): Promise<void> {
  return withCaptureLock(id, async () => {
    const m = await readManifest(id);
    if (captureKind(m) !== 'live-call') return;
    m.live = { ...(m.live ?? { reconnects: [], counters: {} }), lines: n };
    await saveManifest(m);
  });
}

/** Client health ping (incident 2026-08-27).
 *
 *  When his meeting recorded nothing, the server saw silence and had no
 *  way to tell WHY: a suspended phone and a running-but-mute recorder
 *  produce byte-identical evidence — none. That ambiguity cost an
 *  afternoon of forensics and still did not yield a cause. The client
 *  now reports what it believes about itself, so the next incident is a
 *  one-line read instead.
 *
 *  Deliberately NOT written into the manifest. lastActivityMs() reads
 *  the manifest mtime and drives the 10-minute stale heal; a 30s ping
 *  touching that file would keep a DEAD capture looking alive forever
 *  and quietly disable the heal. Health lives in its own file, and the
 *  audio clock (last_segment_at) stays the only thing the detectors
 *  trust.
 *
 *  Audited on CHANGE only — 30s pings across an hour-long meeting would
 *  otherwise bury the audit log in noise that hides the events worth
 *  reading. */
export interface CaptureHealth {
  /** Client's own phase — compare against the server's status to catch
   *  the two disagreeing, which is the bug class from this incident. */
  phase?: string;
  /** Which capture engine (engine.ts): 'web' (MediaRecorder) or 'native'
   *  (the shell's AVAudioEngine recorder), and its own state. */
  engine?: 'web' | 'native' | null;
  engine_state?: string | null;
  /** Client bundle stamp (build/version.json sha). An old bundle on a
   *  phone is a finding, not a bug to chase. */
  build?: string | null;
  /** The engine's own upload lane, as the client sees it: failures,
   *  last status/error, files on disk. Free-form, audited verbatim. */
  upload?: Record<string, unknown> | null;
  /** The native recorder's own report: reason, interruptions, lost_ms,
   *  last_error, session category, route, app state. Audited verbatim. */
  native?: Record<string, unknown> | null;
  /** MediaRecorder.state as the client sees it. */
  recorder_state?: string;
  /** Mic track: a muted or ended track is the smoking gun for
   *  "recorder says recording, no audio exists". */
  track_ready_state?: string;
  track_muted?: boolean;
  track_enabled?: boolean;
  /** dataavailable events seen this session, and how long since the
   *  last one. chunks === 0 on a live recorder means the chain never
   *  started; a growing last_chunk_age_ms means it died mid-meeting. */
  chunks?: number;
  last_chunk_age_ms?: number;
  /** Sealed-but-unsent segments still queued in the client's IDB. */
  pending_uploads?: number;
  sealed_segments?: number;
  mime?: string;
  /** document.visibilityState on the client at ping time. */
  visibility?: string | null;
  /** Was the client's background keepalive element playing? */
  keepalive?: boolean;
}

function healthPath(id: string): string {
  return path.join(captureDir(id), 'health.json');
}

/** Fields whose CHANGE is worth an audit line. Counters are excluded on
 *  purpose: chunks ticks every ping and would defeat the point. */
function healthSignature(h: CaptureHealth): string {
  const u: any = h.upload || {};
  return [
    h.phase, h.engine, h.engine_state, h.recorder_state, h.track_ready_state,
    // An upload failure's status/error changing is worth a line.
    String(u.last_status ?? ''), String(u.last_error ?? '').slice(0, 80), String(u.failed ?? 0),
    String(h.track_muted), String(h.track_enabled),
    // The native recorder's reason / interruption count changing is the story.
    String((h.native as any)?.reason ?? ''), String((h.native as any)?.interruptions ?? ''), String((h.native as any)?.app_state ?? ''),
    // Not the count — just whether audio is flowing at all.
    (h.chunks ?? 0) > 0 ? 'chunks' : 'no-chunks',
    // Page visibility + keepalive (2026-10-21): the "hidden, keepalive
    // playing" line before a silence is what separates a frozen page
    // from a dead recorder.
    h.visibility ?? '-', h.keepalive === undefined ? '-' : String(h.keepalive),
  ].join('|');
}

export async function recordHealth(id: string, health: CaptureHealth): Promise<void> {
  const m = await readManifest(id);           // 404s for an unknown id
  let prior: any = null;
  try { prior = JSON.parse(await fs.readFile(healthPath(id), 'utf8')); } catch { /* first ping */ }
  const now = Date.now();
  // When the recorder's cumulative chunk counter last MOVED. A moving
  // counter is proof audio is being captured right now (a stuck or
  // chatty-but-silent client repeats the same count), which is what
  // lets the sweep tell "uploads are behind" from "the phone is gone".
  const advanced = typeof health.chunks === 'number'
    && (typeof prior?.chunks !== 'number' || health.chunks > prior.chunks);
  const record = {
    ...health,
    at: now,
    chunks_advanced_at: advanced ? now : (typeof prior?.chunks_advanced_at === 'number' ? prior.chunks_advanced_at : null),
  };
  await fs.mkdir(captureDir(id), { recursive: true });
  await fs.writeFile(healthPath(id), JSON.stringify(record, null, 1));
  if (!prior || healthSignature(prior) !== healthSignature(health)) {
    void audit(m, 'health', {
      actor: { source: 'pwa-recorder' },
      detail: {
        phase: health.phase, recorder_state: health.recorder_state,
        track: `${health.track_ready_state}/muted=${health.track_muted}/enabled=${health.track_enabled}`,
        chunks: health.chunks, last_chunk_age_ms: health.last_chunk_age_ms,
        pending_uploads: health.pending_uploads, server_status: m.status,
        // Which engine, in which state, from which build (2026-11-16): the
        // LocalGlobe trail could not say the phone was on a pre-October
        // bundle, nor that the recorder had been dead for 39 minutes while
        // the phase said "interrupted".
        engine: health.engine ?? null, engine_state: health.engine_state ?? null,
        build: health.build ?? null,
        visibility: health.visibility ?? null, keepalive: health.keepalive ?? null,
        upload: health.upload ?? null,
        native: health.native ?? null,
      },
    });
  }
}

/** A health ping this recent, with the chunk counter moving this
 *  recently, proves the client is recording RIGHT NOW. Two missed 30 s
 *  pings of slack. */
const CLIENT_PROOF_MS = 90_000;

/** Is the client provably recording at `now`? True only when its latest
 *  health ping is fresh, MediaRecorder is 'recording' on a live track,
 *  and the cumulative chunk counter advanced recently — i.e. audio is
 *  being captured on the phone even though none is reaching us.
 *
 *  Regression (Workshop, 63 min): the conference-room uplink was
 *  slower than the recording, the upload backlog grew to 12 minutes,
 *  then a 15-minute dead patch — and the stale sweep, keyed on the
 *  server's AUDIO clock only, declared the meeting over at 24:45 while
 *  the phone was still recording, sent the ingest turn on a quarter of
 *  the meeting, and pushed eight "may not be recording" warnings. Every
 *  one of the 80 segments arrived in the end. A moving chunk counter is
 *  not the chatty-but-silent client the audio-only rule guards against:
 *  a dead recorder cannot move it. */
export async function clientProvablyRecording(id: string, now: number = Date.now()): Promise<boolean> {
  let h: any;
  try { h = JSON.parse(await fs.readFile(healthPath(id), 'utf8')); } catch { return false; }
  if (!h || typeof h.at !== 'number' || now - h.at > CLIENT_PROOF_MS) return false;
  if (h.recorder_state !== 'recording') return false;
  if (h.track_ready_state && h.track_ready_state !== 'live') return false;
  if (typeof h.chunks_advanced_at !== 'number' || now - h.chunks_advanced_at > CLIENT_PROOF_MS) return false;
  return true;
}

/** How long the sweep keeps believing a phone whose last health report
 *  said "recording" and which has not been heard from since. */
export const PHONE_SILENT_HEAL_MS = 3 * 60 * 60 * 1000;

/** The phone's last report said it was recording, and that report is
 *  younger than PHONE_SILENT_HEAL_MS. Weaker than clientProvablyRecording
 *  (which needs a FRESH, advancing report): this is "no evidence it
 *  stopped", used only to hold back the terminal verdict. */
export async function phoneLastSaidRecording(id: string, now: number = Date.now()): Promise<boolean> {
  const h = await getHealth(id);
  if (!h || typeof h.at !== 'number' || now - h.at > PHONE_SILENT_HEAL_MS) return false;
  if (h.recorder_state !== 'recording') return false;
  if (h.track_ready_state && h.track_ready_state !== 'live') return false;
  if (h.phase && !['recording', 'interrupted', 'starting'].includes(String(h.phase))) return false;
  // Only a phone that went QUIET: one still pinging can be reached, so a
  // frozen counter there means a stuck recorder, which the heal is for.
  if (now - h.at <= CLIENT_PROOF_MS) return false;
  // …and that was still capturing audio when it went quiet.
  if (typeof h.chunks_advanced_at !== 'number' || h.at - h.chunks_advanced_at > CLIENT_PROOF_MS) return false;
  return true;
}

/** Captures whose heal the sweep has deferred on client proof — audited
 *  once per capture, not once per sweep. */
const healDeferredAudited = new Set<string>();

/** Latest health ping, for diagnosis. Null when the client never sent
 *  one — itself the finding (an old build, or a page that never ran). */
export async function getHealth(id: string): Promise<any | null> {
  try { return JSON.parse(await fs.readFile(healthPath(id), 'utf8')); } catch { return null; }
}

interface CapturePatch {
  speaker_names?: Record<string, string>;
  title?: string;
  linkedChat?: string | null;
  diarize?: boolean;
}

export async function patchCapture(id: string, patch: CapturePatch): Promise<CaptureManifest> {
  const apply = () => withCaptureLock(id, () => patchCaptureLocked(id, patch));
  const m = await (patch.linkedChat === undefined ? apply() : withCaptureLock('__create__', apply));
  // Transcript writers may take the capture lock, so release it before awaiting them.
  if (patch.speaker_names) await hooksFor(m)?.onSpeakerRename?.(id);
  else {
    try { hooksFor(m)?.onPatched?.(m); } catch { /* hook errors never break patch */ }
  }
  return m;
}

async function patchCaptureLocked(id: string, patch: CapturePatch): Promise<CaptureManifest> {
  const m = await readManifest(id);
  if (patch.speaker_names !== undefined) {
    if (captureKind(m) !== 'meeting' || !patch.speaker_names || typeof patch.speaker_names !== 'object'
        || Array.isArray(patch.speaker_names)) throw new CaptureError(400, 'invalid speaker names');
    const names = { ...m.speaker_names };
    for (const [id, name] of Object.entries(patch.speaker_names)) {
      if (!/^(0|[1-9]\d{0,5})$/.test(id) || typeof name !== 'string'
          || !/^[\p{L}\p{M}\p{N}' .’-]{0,64}$/u.test(name)) throw new CaptureError(400, 'invalid speaker name');
      if (name.trim() === 'You') {
        for (const key of Object.keys(names)) if (names[key] === 'You') delete names[key];
      }
      if (name.trim()) names[id] = name.trim();
      else delete names[id];
    }
    m.speaker_names = names;
  }
  if (typeof patch.title === 'string' && patch.title.trim()) m.title = patch.title.trim();
  const linkChanged = patch.linkedChat !== undefined && patch.linkedChat !== m.linked_chat;
  if (patch.linkedChat !== undefined) m.linked_chat = patch.linkedChat;
  if (typeof patch.diarize === 'boolean') {
    // Diarize can only be toggled before the pipeline consumed it.
    if (m.status === 'complete' || m.status === 'failed') {
      throw new CaptureError(409, 'capture already finished; use retro-diarize (Phase 4g)');
    }
    m.diarize = patch.diarize;
  }
  await saveManifest(m);
  notifyChanged(m, 'patched', { linkChanged });
  return m;
}

/** When a capture ends. A normal stop ends now. A capture that STALLED
 *  (no audio for STALL_WARN_MS — phone died, app frozen, the heal, a
 *  repair stop hours later) ends when its AUDIO did: the latest
 *  segment's capture-relative t0 plus one segment length. NOT
 *  last_segment_at — that is the arrival clock, and an offline phone
 *  uploads its buffer hours later (a 46-minute meeting read "4:01:04"
 *  on 2026-10-09 from exactly that). Never in the future. */
export function endedAtFor(
  m: Pick<CaptureManifest, 'stalled_since' | 'started_at' | 'segments'>, now: number = Date.now(),
): number {
  const SEGMENT_MS = 45_000;
  if (m.stalled_since != null && m.segments.length) {
    const lastT0 = Math.max(...m.segments.map((s) => s.t0_ms));
    return Math.min(now, m.started_at + lastT0 + SEGMENT_MS);
  }
  return now;
}

/** Where a capture has NO audio (2026-12-09).
 *
 *  Two meetings that day came back as a 39:21 recording holding 19 minutes
 *  of audio and a 1 h 47 breakfast holding 10 seconds, and nothing in the
 *  pipeline noticed: the duration is wall clock, the transcript is whatever
 *  arrived, and the first person to see the hole was the agent reading the
 *  text. The segment ledger already knows — each segment carries its
 *  capture-relative start and can hold at most one segment length — so
 *  every stretch longer than that with no segment in it is missing audio.
 *
 *  An estimate, and deliberately a floor: a segment sealed early by an
 *  interruption is counted as if it were full, so "missing" is AT LEAST
 *  this much. A deliberate pause shows up here too; the wording downstream
 *  says "no audio", not "lost". */
export interface CaptureCoverage {
  wall_ms: number;
  missing_ms: number;
  gaps: Array<{ from_ms: number; to_ms: number }>;
}
export function captureCoverage(
  m: Pick<CaptureManifest, 'started_at' | 'ended_at' | 'segments'>, now: number = Date.now(),
): CaptureCoverage {
  const SEGMENT_MS = 45_000;
  const SLACK_MS = 10_000;
  const wall = Math.max(0, (m.ended_at ?? now) - m.started_at);
  const segs = [...m.segments].sort((a, b) => a.t0_ms - b.t0_ms);
  const gaps: Array<{ from_ms: number; to_ms: number }> = [];
  let covered = 0;   // the latest instant a segment so far could reach
  for (const seg of segs) {
    if (seg.t0_ms - covered > SLACK_MS) gaps.push({ from_ms: covered, to_ms: seg.t0_ms });
    covered = Math.max(covered, seg.t0_ms + SEGMENT_MS);
  }
  if (wall - covered > SLACK_MS) gaps.push({ from_ms: Math.min(covered, wall), to_ms: wall });
  return { wall_ms: wall, missing_ms: gaps.reduce((a, g) => a + (g.to_ms - g.from_ms), 0), gaps };
}

function journalPath(id: string): string { return path.join(captureDir(id), 'journal.log'); }

/** The native recorder's own journal (POST …/journal, from Swift, not from
 *  the page): one line per transition with the reason, the OS error, the
 *  audio session category, the route and foreground/background. Appended
 *  verbatim to captures/<id>/journal.log; the lines that change the story
 *  (microphone lost, back, start failed, the user was notified) also go to
 *  the audit trail so `audit.log` reads as a timeline with causes. */
export async function recordJournal(id: string, lines: string[]): Promise<number> {
  const m = await readManifest(id);           // 404s for an unknown id
  const clean = lines.filter((l) => typeof l === 'string' && l.trim()).map((l) => l.slice(0, 600).replace(/[\r\n]+/g, ' ')).slice(0, 400);
  if (!clean.length) return 0;
  await fs.mkdir(captureDir(id), { recursive: true });
  await fs.appendFile(journalPath(id), clean.join('\n') + '\n');
  for (const line of clean) {
    const key = /INTERRUPTED|RESUMED|start FAILED|re-acquire failed|notification|running out|stopped /.exec(line);
    if (!key) continue;
    const body = line.replace(/^\S+\s+/, '');   // drop the wall-clock stamp, the audit row has its own
    void audit(m, 'recorder', { actor: { source: 'cap-recorder' }, reason: body.slice(0, 300) });
  }
  return clean.length;
}

export async function readJournal(id: string): Promise<string[]> {
  try { return (await fs.readFile(journalPath(id), 'utf8')).split('\n').filter(Boolean); } catch { return []; }
}

/** Pipeline bookkeeping stamps (diarized_at / ingested_at) — locked
 *  read-modify-write so a concurrent segment write can't drop them. */
export interface CaptureMarks {
  diarized_at?: number | null;
  ingested_at?: number | null;
  ingested_segments?: number | null;
  ingested_duration_ms?: number | null;
}
export function markCapture(id: string, patch: CaptureMarks): Promise<CaptureManifest> {
  return withCaptureLock(id, async () => {
    const m = await readManifest(id);
    for (const key of ['diarized_at', 'ingested_at', 'ingested_segments', 'ingested_duration_ms'] as const) {
      const v = patch[key];
      if (v === undefined) continue;
      if (v === null) delete m[key]; else m[key] = v;
    }
    await saveManifest(m);
    return m;
  });
}

/** The name a shelf tab / transcript reader shows. Same-day meetings all
 *  mint the placeholder "Meeting YYYY-MM-DD", which is why he could not
 *  tell five open transcripts apart (2026-10-09); a placeholder gets its
 *  start time appended. A topical or user title is shown as is. */
export function displayTitle(m: Pick<CaptureManifest, 'title' | 'started_at'>): string {
  const t = (m.title || '').trim();
  if (!/^(?:Meeting|Live call) \d{4}-\d{2}-\d{2}$/.test(t)) return t || 'Meeting';
  const d = new Date(m.started_at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${t} ${hh}:${mm}`;
}

export function stopCapture(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock(id, () => stopCaptureLocked(id, actor));
}

async function stopCaptureLocked(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  const m = await readManifest(id);
  // Idempotent stop; a still-PENDING capture stays pending (a stop
  // before any recorder ever ran is not a meeting — the TTL sweep
  // fails it in place, and no ingest/announce debris is created).
  if (m.status !== 'recording') return m;
  m.ended_at = endedAtFor(m);
  delete m.healed_by_sweep;
  // A registered pipeline (captureTranscribe) may CLAIM finalization —
  // the capture parks in 'transcribing' until finalizeCapture(). No
  // claimant (unit tests, transcription-less installs) → complete now.
  // Claim is a pure QUERY; the claimant starts work only on
  // onStopCommitted below, AFTER the state is durably saved —
  // otherwise finalize raced this save (audit 2026-07-09).
  let claimed = false;
  try { claimed = hooksFor(m)?.onStopRequested?.(m) === true; } catch { /* hook errors never break stop */ }
  m.status = claimed ? 'transcribing' : 'complete';
  await saveManifest(m);
  void audit(m, 'stop', { actor, priorStatus: 'recording', newStatus: m.status });
  notifyChanged(m, 'stopped');
  if (claimed) {
    try { hooksFor(m)?.onStopCommitted?.(m); } catch { /* hook errors never break stop */ }
  }
  return m;
}

/** Pipeline hand-back: the onStopRequested claimant calls this when
 *  transcription (and, when enabled, the diarize pass) is done. */
export function finalizeCapture(id: string, opts?: { failed?: boolean }): Promise<boolean> {
  return withCaptureLock(id, () => finalizeCaptureLocked(id, opts));
}

async function finalizeCaptureLocked(id: string, opts?: { failed?: boolean }): Promise<boolean> {
  const m = await readManifest(id);
  if (m.status !== 'transcribing') return false;
  m.status = opts?.failed ? 'failed' : 'complete';
  if (!m.ended_at) m.ended_at = Date.now();
  await saveManifest(m);
  notifyChanged(m, 'completed');
  return true;
}

// Keep the status check, transcript replacement and diarization stamp
// together. Callers do all remote work before taking this lock.
export function commitTranscript(id: string, expected: CaptureManifest['status'],
  write: () => Promise<void>, diarized = false): Promise<boolean> {
  return withCaptureLock(id, async () => {
    const m = await readManifest(id);
    if (m.status !== expected || m.status === 'discarded' || m.status === 'failed') return false;
    if (!diarized && m.diarized_at) return false;
    await write();
    if (diarized) {
      m.diarized_at = Date.now();
      await saveManifest(m);
    }
    return true;
  });
}

export async function getCapture(id: string): Promise<CaptureManifest> {
  return readManifest(id);
}

/** Storage hygiene (Regression #7): delete the AUDIO, keep the
 *  transcript(s) + per-segment text. Audio is the only thing that
 *  meaningfully eats disk (~22MB/h stitched + raw segments); the words
 *  keep their value forever. Irreversible: playback and retro-diarize
 *  are gone for this capture afterwards. */
export function purgeCaptureAudio(id: string): Promise<CaptureManifest> {
  return withCaptureLock(id, () => purgeCaptureAudioLocked(id));
}

async function purgeCaptureAudioLocked(id: string): Promise<CaptureManifest> {
  const m = await readManifest(id);
  if (m.status !== 'complete' && m.status !== 'failed') {
    throw new CaptureError(409, `capture is ${m.status}; purge audio after it finishes`);
  }
  const dir = captureDir(id);
  const segDir = path.join(dir, 'seg');
  for (const f of await fs.readdir(segDir).catch(() => [] as string[])) {
    if (/\.(m4a|webm|wav|bin)$/.test(f)) await fs.unlink(path.join(segDir, f)).catch(() => { /* best-effort */ });
  }
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    if (/^audio\./.test(f)) await fs.unlink(path.join(dir, f)).catch(() => { /* best-effort */ });
  }
  // Camera frames are raw media like audio: the same
  // policy keeps or removes them (the transcript stays either way).
  await fs.rm(framesDir(id), { recursive: true, force: true }).catch(() => { /* best-effort */ });
  m.audio_purged = true;
  await saveManifest(m);
  notifyChanged(m, 'patched');
  return m;
}

/** POST /api/parley/captures/{id}/purge-audio */
export async function handleCapturePurgeAudio(
  _req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try { sendJson(res, 200, { ok: true, capture: await purgeCaptureAudio(id) }); }
  catch (err) { sendError(res, err); }
}

export async function capturesForChats(ids: string[]): Promise<CaptureSummary[]> {
  const chats = new Set(ids.map(clientChatId));
  return (await listCaptures({ strict: true })).filter(row =>
    row.linked_chat && chats.has(clientChatId(row.linked_chat)));
}

// Serialize membership changes with create, restore and relink. Hold each
// manifest lock through preflight and rollback so activation or a late
// segment cannot turn a checked meeting into a recording mid-delete.
export function deleteChatWithCaptures(chat: string, actor: CaptureActor, remove: () => Promise<void>) {
  return withCaptureLock('__create__', async () => {
    const rows = await capturesForChats([chat]);
    const targets: CaptureManifest[] = [];
    async function lockNext(index: number): Promise<void> {
      if (index < rows.length) {
        const { id } = rows[index];
        return withCaptureLock(id, async () => {
          const m = await readManifest(id);
          if (m.status === 'recording') {
            throw new CaptureError(409, 'Stop the recording first', 'meeting_recording');
          }
          if (m.status !== 'discarded') targets.push(m);
          return lockNext(index + 1);
        });
      }
      const discarded: string[] = [];
      try {
        for (const m of targets) {
          await discardCaptureLocked(m, actor);
          discarded.push(m.id);
        }
        await remove();
      } catch (error) {
        for (const id of discarded) {
          try { await restoreCaptureLocked(id, { ...actor, reason: 'chat delete failed' }); }
          catch (e) { console.error('Failed to restore capture', id, e); }
        }
        throw error;
      }
    }
    await lockNext(0);
  });
}

// Only an explicit meeting deletion can remove a chat. Recorder cancel,
// retries and the chat cascade itself must never trigger this check.
function deleteMeeting(id: string, actor: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock('__create__', async () => {
    const { m, changed } = await withCaptureLock(id, async () => {
      const m = await readManifest(id);
      const changed = m.status !== 'discarded';
      if (changed) await discardCaptureLocked(m, actor);
      return { m, changed };
    });
    if (!changed) return m;
    if (!m.linked_chat || captureKind(m) !== 'meeting') return m;
    const chat = clientChatId(m.linked_chat);
    try {
      if ((await capturesForChats([chat])).length) return m;
      const { removeEmptyChat } = await import('./sessions.ts');
      if (await removeEmptyChat(chat)) {
        await audit(m, 'delete-chat', { actor, reason: 'empty chat removed with its meeting', detail: { chat } });
      }
    } catch (error) {
      // The requested discard succeeded. Keep the chat on uncertain history.
      console.warn('Could not remove empty meeting chat', chat, error);
    }
    return m;
  });
}

/** Soft-discard — the SAFE deletion verb (postmortem P0 #2). Tombstones
 *  the capture ('discarded', Recently Deleted): the directory, audio,
 *  and transcripts stay on disk, restorable via /restore, until an
 *  explicit /purge or the retention sweep. This is what cancel and
 *  every UI "delete" map to; nothing automatic ever removes bytes. */
export function discardCapture(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock(id, async () => discardCaptureLocked(await readManifest(id), actor));
}

async function discardCaptureLocked(m: CaptureManifest, actor?: CaptureActor): Promise<CaptureManifest> {
  const id = m.id;
  if (m.status === 'discarded') return m;   // idempotent (double-tap, retry)
  const prior = m.status;
  void audit(m, 'discard', { actor, priorStatus: prior, newStatus: 'discarded' });
  m.pre_discard_status = prior;
  m.status = 'discarded';
  m.discarded_at = Date.now();
  if (!m.ended_at) m.ended_at = Date.now();
  await saveManifest(m);
  try { hooksFor(m)?.onDiscarded?.(id); } catch { /* hook errors never break discard */ }
  notifyChanged(m, 'discarded');
  return m;
}

/** Bring a capture back from Recently Deleted. A capture that was live
 *  when discarded has no recorder anymore — it restores to 'complete'
 *  (it has audio: a real meeting) or 'failed' (empty husk), never to a
 *  phantom 'recording'. */
export function restoreCapture(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  return withCaptureLock('__create__', () => withCaptureLock(id, () => restoreCaptureLocked(id, actor)));
}

async function restoreCaptureLocked(id: string, actor?: CaptureActor): Promise<CaptureManifest> {
  const m = await readManifest(id);
  if (m.status !== 'discarded') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; only discarded captures can be restored`);
  }
  const prior = m.pre_discard_status;
  const target = (prior === 'complete' || prior === 'failed')
    ? prior
    : (m.segments.length ? 'complete' : 'failed');
  m.status = target;
  if (target === 'failed' && !m.failed_reason) m.failed_reason = 'restored from Recently Deleted with no audio';
  delete m.discarded_at;
  delete m.pre_discard_status;
  await saveManifest(m);
  void audit(m, 'restore', { actor, priorStatus: 'discarded', newStatus: target });
  notifyChanged(m, 'restored');
  return m;
}

/** Irreversible purge — the ONLY verb that removes a capture's bytes
 *  while it still has data, and it requires the capture to already be
 *  in Recently Deleted (two deliberate steps). Unreachable from
 *  automatic/error paths by construction: nothing in this repo calls
 *  it except the HTTP handler (management UI) and the retention sweep
 *  over already-discarded captures. */
export function purgeCapture(id: string, actor?: CaptureActor): Promise<void> {
  return withCaptureLock(id, () => purgeCaptureLocked(id, actor));
}

async function purgeCaptureLocked(id: string, actor?: CaptureActor): Promise<void> {
  const m = await readManifest(id);
  if (m.status !== 'discarded') {
    throw new CaptureError(409, `capture ${id} is ${m.status}; purge requires Recently Deleted — discard it first`);
  }
  // Audit BEFORE destruction, awaited: the record of what was destroyed
  // must be durable even if the process dies mid-rm.
  await audit(m, 'purge', { actor, priorStatus: 'discarded', newStatus: 'purged' });
  await fs.rm(captureDir(m.id), { recursive: true, force: true });
  await rebuildIndex();
  try { hooksFor(m)?.onDeleted?.(id); } catch { /* hook errors never break purge */ }
  notifyChanged(m, 'deleted');
}

/** Legacy DELETE — SAFETY-MAPPED, never destructive while data exists.
 *
 *  THE incident verb (corrected forensics 2026-08-18): the old client
 *  bundle's pill ✕ fired this raw DELETE against a healthy recording
 *  with ~28 uploaded segments, and the old fs.rm body erased 20
 *  minutes of meeting. Old bundles keep calling this until the next
 *  CAP rebuild, so the SERVER maps the call to safe semantics:
 *
 *    live or segment-bearing  → soft discard (tombstone, restorable)
 *    empty pending            → failed in place (startup rollback)
 *    discarded                → 409 (that's /purge's deliberate job)
 *    terminal empty husk      → actual removal (nothing at stake)
 *
 *  Every call is audited with caller identity — "who deleted this?"
 *  must never be unanswerable again. */
export function deleteCapture(id: string, actor?: CaptureActor): Promise<void> {
  return withCaptureLock(id, () => deleteCaptureLocked(id, actor));
}

async function deleteCaptureLocked(id: string, actor?: CaptureActor): Promise<void> {
  const m = await readManifest(id);   // 404s unknown ids; validates shape
  if (m.status === 'discarded') {
    throw new CaptureError(409, `capture ${id} is in Recently Deleted; use /purge for permanent removal`);
  }
  if (m.segments.length || m.status === 'recording' || m.status === 'transcribing') {
    void audit(m, 'delete', {
      actor, priorStatus: m.status, newStatus: 'discarded',
      reason: actor?.reason || 'legacy DELETE on a live/segment-bearing capture',
      detail: { mapped_to: 'discard' },
    });
    await discardCaptureLocked(m, {
      ...actor,
      reason: actor?.reason || 'legacy DELETE mapped to soft-discard (live/segment-bearing capture)',
    });
    return;
  }
  if (m.status === 'pending') {
    void audit(m, 'delete', {
      actor, priorStatus: 'pending', newStatus: 'failed',
      reason: actor?.reason || 'legacy DELETE on an empty pending capture',
      detail: { mapped_to: 'abort-start' },
    });
    await abortStartCaptureLocked(id, {
      ...actor,
      reason: actor?.reason || 'legacy DELETE on a pending capture (startup rollback) — failed in place',
    });
    return;
  }
  // Terminal (complete/failed) with ZERO segments — an empty husk;
  // removing it destroys no audio.
  await audit(m, 'delete', { actor, priorStatus: m.status, newStatus: 'purged' });
  await fs.rm(captureDir(m.id), { recursive: true, force: true });
  await rebuildIndex();
  try { hooksFor(m)?.onDeleted?.(id); } catch { /* hook errors never break delete */ }
  notifyChanged(m, 'deleted');
}

/** Default view HIDES Recently Deleted (discarded) captures — lists,
 *  badges, and the one-active check must not see tombstones. Pass
 *  includeDiscarded for the management/Recently-Deleted surfaces and
 *  the index cache. */
export async function listCaptures(opts?: { includeDiscarded?: boolean; strict?: boolean }): Promise<CaptureSummary[]> {
  let entries: string[] = [];
  try {
    entries = (await fs.readdir(capturesDir())).filter((e) => CAPTURE_ID_RE.test(e));
  } catch (e: any) {
    if (opts?.strict && e.code !== 'ENOENT') throw e;
    return [];   // captures dir not created yet = empty list
  }
  const out: CaptureSummary[] = [];
  for (const id of entries) {
    try {
      const row = summarize(await readManifest(id));
      if (row.status === 'discarded' && !opts?.includeDiscarded) continue;
      out.push(row);
    } catch (e) {
      // Destructive decisions must not treat unreadable manifests as absent.
      if (opts?.strict) throw new Error(`Unable to inspect capture ${id}`, { cause: e });
    }
  }
  out.sort((a, b) => b.started_at - a.started_at);
  return out;
}

/** Cross-device capture state (pill on the laptop while the phone
 *  records, list refreshes) rides the same fanout as everything else.
 *  `kind` distinguishes lifecycle steps so clients can badge/update
 *  without refetching on every segment. */
type CaptureChangeKind = 'created' | 'activated' | 'patched' | 'stopped' | 'completed' | 'discarded' | 'restored' | 'deleted' | 'stalled' | 'recovered' | 'reopened';

function notifyChanged(
  m: CaptureManifest,
  kind: CaptureChangeKind,
  opts?: { linkChanged?: boolean },
): void {
  try {
    pushEnvelope({
      type: 'capture_changed',
      kind,
      chat_id: m.linked_chat || '',
      capture: summarize(m),
    } as any);
  } catch { /* fanout unavailable (unit tests) — state on disk is still truth */ }
  syncArtifact(m, kind, opts);
}

// ── Transcript card (docs/ARTIFACTS.md) ────────────────────────────────
//
// A meeting has ONE card in its linked chat, made when the recording
// starts and placed at started_at. Every lifecycle step that reaches
// notifyChanged re-states what the card should be; the agent's message
// store (artifacts.ts → POST /v1/artifacts/capture) makes it so and says
// what changed, which goes out as `capture_changed {kind: 'artifact'}` —
// the only notice a client gets at the start of a recording, when no
// doc_show exists yet.

/** What the meeting's card should be after `kind`, or null when this
 *  step says nothing about it. Pure; exported for the tests.
 *
 *  A card is MADE only when a recording starts, when a chat is linked,
 *  or while the meeting is still running (the agent was down at the
 *  start). Any other step keeps an existing card in step and never
 *  makes one — so a rename or a storage sweep of a meeting from before
 *  cards existed does not put a card into an old chat. */
export function captureArtifactState(
  m: CaptureManifest,
  kind: CaptureChangeKind,
  opts?: { linkChanged?: boolean; force?: boolean },
): CaptureArtifactInput | null {
  if (kind === 'created' || kind === 'stalled' || kind === 'recovered') return null;
  if (kind === 'deleted') return { capture_id: m.id, chat_id: null, present: false, purge: true };
  // Never activated = never announced = never had a card. Nor has a
  // meeting without a chat, unless this step is what took the chat away.
  if (m.status === 'pending' || (!m.activated_at && !m.segments.length && !opts?.force)) return null;
  if (!m.linked_chat && !opts?.linkChanged) return null;
  const present = !!m.linked_chat
    && m.status !== 'discarded'
    && !(m.status === 'failed' && m.segments.length === 0);
  if (!present) return { capture_id: m.id, chat_id: m.linked_chat, present: false };
  const live = m.status === 'recording' || m.status === 'transcribing';
  // The artifact store needs a stable card identity. Calls have no document path.
  const file = captureKind(m) === 'live-call' ? null : transcriptFilePath(m.id);
  return {
    capture_id: m.id,
    chat_id: m.linked_chat,
    present: true,
    create: kind === 'activated' || !!opts?.linkChanged || !!opts?.force || live,
    title: displayTitle(m),
    live,
    doc_id: docIdFor(file ?? `call:${m.id}`, displayTitle(m)),
    ...(file ? { path: file } : {}),
    format: 'markdown',
    started_at: m.started_at,
    ...(captureKind(m) === 'live-call' ? {
      capture_kind: 'live-call' as const,
      duration_ms: captureDurationMs(m),
      ...(m.text_only ? { text_only: true } : {}),
      video: (m.frames?.count ?? 0) > 0,
    } : {}),
  };
}

// Per-capture order: "activated" must reach the store before "stopped".
const artifactTails = new Map<string, Promise<unknown>>();

function syncArtifact(m: CaptureManifest, kind: CaptureChangeKind, opts?: { linkChanged?: boolean; force?: boolean }): Promise<CaptureSyncResult | null> {
  const want = captureArtifactState(m, kind, opts);
  if (!want) return Promise.resolve(null);
  const summary = summarize(m);
  const tail = artifactTails.get(m.id) ?? Promise.resolve();
  const next = tail.then(async () => {
    const r = await syncCaptureArtifact(want);
    if (r && r.artifact_id && r.chat_id && r.cause !== 'none' && r.cause !== 'unchanged') {
      try {
        pushEnvelope({
          type: 'capture_changed',
          kind: 'artifact',
          chat_id: r.chat_id,
          capture: { ...summary, ...(r.cause === 'removed' ? {} : { artifact_id: r.artifact_id }) },
          artifact_id: r.artifact_id,
          artifact_cause: r.cause,
          ...(r.previous_chat_id ? { previous_chat_id: r.previous_chat_id } : {}),
        } as any);
      } catch { /* fanout unavailable */ }
    }
    return r;
  }).catch(() => null);
  const stored = next.then(() => { if (artifactTails.get(m.id) === stored) artifactTails.delete(m.id); });
  artifactTails.set(m.id, stored);
  return next;
}

export interface CaptureBackfillOptions {
  ids?: string[];
  /** The backfill tool's rules (scripts/backfill-artifact-cards.mjs):
   *  only FINISHED meetings with a transcript on disk, and only those
   *  the store has no card for. A meeting that has a card is not
   *  re-stated, and when the store cannot be asked nothing is written.
   *  Implied by `dryRun`. Without it every linked, activated meeting is
   *  re-stated to the store, as before. */
  missingOnly?: boolean;
  /** Report what would be created; write nothing. */
  dryRun?: boolean;
  /** At most this many cards created (or reported as would-be) per run. */
  limit?: number;
  /** Only meetings that started at or after this instant (epoch ms). */
  since?: number;
}

export interface CaptureBackfillRow {
  id: string;
  /** created | would_create | exists | skipped | unavailable — or, without
   *  `missingOnly`, whatever the store answered (created / updated / …). */
  cause: string;
  artifact_id: string | null;
  /** Why a row was skipped: no_chat | pending | in_progress | discarded |
   *  failed | no_transcript | before_since | limit. */
  reason?: string;
}

async function hasTranscript(id: string): Promise<boolean> {
  try { return (await fs.stat(transcriptFilePath(id))).size > 0; } catch { return false; }
}

/** Give meetings from before cards existed their card (at the time each
 *  started, in its linked chat). Idempotent — a meeting that has a card
 *  keeps it. NOT called at startup; run it on purpose (the tool is
 *  scripts/backfill-artifact-cards.mjs, through handleCaptureBackfill).
 *  Returns what happened per capture, newest first. */
export async function backfillCaptureArtifacts(opts?: CaptureBackfillOptions): Promise<CaptureBackfillRow[]> {
  const strict = !!(opts?.missingOnly || opts?.dryRun);
  const limit = typeof opts?.limit === 'number' && opts.limit >= 0 ? Math.floor(opts.limit) : Infinity;
  const out: CaptureBackfillRow[] = [];
  const skip = (id: string, reason: string) => { out.push({ id, cause: 'skipped', artifact_id: null, reason }); };
  const wanted: CaptureManifest[] = [];
  for (const row of await listCaptures({ includeDiscarded: strict })) {
    if (opts?.ids && !opts.ids.includes(row.id)) continue;
    let m: CaptureManifest;
    try { m = await readManifest(row.id); } catch { continue; }
    if (typeof opts?.since === 'number' && m.started_at < opts.since) { skip(m.id, 'before_since'); continue; }
    if (m.status === 'pending') { skip(m.id, 'pending'); continue; }
    if (strict) {
      if (m.status === 'discarded' || m.status === 'failed') { skip(m.id, m.status); continue; }
      // A running meeting gets (or has) its card from its own lifecycle.
      if (m.status !== 'complete') { skip(m.id, 'in_progress'); continue; }
    }
    if (!m.linked_chat) { skip(m.id, 'no_chat'); continue; }
    if (strict && !(await hasTranscript(m.id))) { skip(m.id, 'no_transcript'); continue; }
    wanted.push(m);
    out.push({ id: m.id, cause: 'unavailable', artifact_id: null });
  }
  const slot = new Map(out.map((r, i) => [r.id, i]));
  const put = (r: CaptureBackfillRow) => { out[slot.get(r.id)!] = r; };
  let have: Record<string, { artifact_id: string }> = {};
  if (strict && wanted.length) {
    const found = await lookupArtifacts({ captureIds: wanted.map((m) => m.id) });
    if (!found) return out;                 // cannot tell who is missing one → write nothing
    have = found.captures;
  }
  let made = 0;
  for (const m of wanted) {
    if (have[m.id]) { put({ id: m.id, cause: 'exists', artifact_id: have[m.id].artifact_id }); continue; }
    if (made >= limit) { put({ id: m.id, cause: 'skipped', artifact_id: null, reason: 'limit' }); continue; }
    if (opts?.dryRun) { made += 1; put({ id: m.id, cause: 'would_create', artifact_id: null }); continue; }
    const r = await syncArtifact(m, 'patched', { force: true });
    if (r && (r.cause === 'created' || r.cause === 'restored')) made += 1;
    put({ id: m.id, cause: r ? r.cause : 'unavailable', artifact_id: r ? r.artifact_id : null });
  }
  return out;
}

/** `artifact_id` for capture rows going out over HTTP. */
async function withArtifactIds<T extends { id: string }>(rows: T[]): Promise<Array<T & { artifact_id?: string }>> {
  if (!rows.length) return rows;
  const found = await lookupArtifacts({ captureIds: rows.map((r) => r.id) });
  if (!found) return rows;
  return rows.map((r) => (found.captures[r.id] ? { ...r, artifact_id: found.captures[r.id].artifact_id } : r));
}

// ── HTTP handlers (server.ts dispatch) ─────────────────────────────────

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof CaptureError) return sendJson(res, err.status, { error: err.message, message: err.message, code: err.code });
  sendJson(res, 500, { error: String((err as Error)?.message || err) });
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > maxBytes) {
        // Reject WITHOUT destroying the socket: a destroyed request
        // never carries the 413 back, so the client uploader read it
        // as a network error and retried the same oversized segment
        // forever, damming its serial queue (audit 2026-07-09 #14).
        // The handler's 413 makes it a permanent 4xx drop instead.
        req.removeAllListeners('data');
        req.resume();
        reject(new CaptureError(413, 'body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<any> {
  const buf = await readBody(req, 1_000_000);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw new CaptureError(400, 'invalid json body'); }
}

/** Caller identity for the audit log (postmortem P0 #3: handlers must
 *  stop ignoring `_req`). `x-parley-client` is the cooperative
 *  self-identification header the PWA recorder sends; UA + remote are
 *  what the transport knows regardless.
 * */
export function actorFromReq(req: IncomingMessage, reason?: string): CaptureActor {
  const src = req.headers['x-parley-client'];
  const fwd = req.headers['x-forwarded-for'];
  return {
    source: typeof src === 'string' && src ? src : 'api',
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    remote: typeof fwd === 'string' && fwd ? fwd : (req.socket?.remoteAddress ?? undefined),
    ...(reason ? { reason } : {}),
  };
}

// A single 45s segment at 32kbps is ~180KB; iOS can ignore the bitrate
// hint and emit much fatter AAC (chunkedTranscribe's SIZE_THRESHOLD
// lesson), and interruption-sealed segments can be long. 32MB is a
// generous ceiling that still stops a runaway client.
const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;

/** POST /api/parley/captures — start. Body {title?, linked_chat?, diarize?}.
 *  linked_chat: "new" mints a fresh session id (the PWA's chats are
 *  lazily created server-side on first message, so minting = issuing
 *  an id in the same `parley:<uuid>` shape the composer's new-chat
 *  path uses — see src/main.ts new-chat). */
export async function handleCaptureCreate(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = await readJson(req);
    let linkedChat: string | null = null;
    let mintedSession = false;
    if (body.linked_chat === 'new') {
      linkedChat = `parley:${crypto.randomUUID()}`;
      mintedSession = true;
    } else if (typeof body.linked_chat === 'string' && body.linked_chat) {
      linkedChat = body.linked_chat;
      // An offline-first client mints the chat id itself (same shape as
      // "new" would have produced) and says so, so titling still treats
      // the session as this meeting's own.
      mintedSession = body.minted_session === true;
    }
    if (body.kind !== undefined && !CAPTURE_KINDS.includes(body.kind)) {
      throw new CaptureError(400, `kind must be one of ${CAPTURE_KINDS.join(', ')}`);
    }
    const { manifest, created } = await createOrGetCapture({
      text_only: body.text_only === true,
      kind: body.kind === 'live-call' ? 'live-call' : undefined,
      id: typeof body.id === 'string' && body.id ? body.id : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      linkedChat,
      mintedSession,
      diarize: typeof body.diarize === 'boolean' ? body.diarize : undefined,
      autoIngest: typeof body.auto_ingest === 'boolean' ? body.auto_ingest : undefined,
      actor: actorFromReq(req),
    });
    sendJson(res, created ? 201 : 200, { capture: manifest });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/activate — the client proved a
 *  running recorder (mic acquired, MediaRecorder.start() succeeded).
 *  pending→recording, once; fires the "Recording started" hook. */
export async function handleCaptureActivate(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    sendJson(res, 200, { capture: await activateCapture(id, actorFromReq(req)) });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/abort-start — body {reason}.
 *  Startup failed before a recorder ran: fail the pending capture IN
 *  PLACE. Never deletes; never touches an activated capture. */
export async function handleCaptureAbortStart(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    sendJson(res, 200, { capture: await abortStartCapture(id, actorFromReq(req, reason)) });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/discard — body {reason?}. Soft
 *  delete to Recently Deleted; recoverable via /restore. */
export async function handleCaptureDiscard(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const actor = actorFromReq(req, reason);
    const capture = reason === 'user_discard_document'
      ? await deleteMeeting(id, actor) : await discardCapture(id, actor);
    sendJson(res, 200, { capture });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/restore — undo a discard. */
export async function handleCaptureRestore(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    sendJson(res, 200, { capture: await restoreCapture(id, actorFromReq(req)) });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/purge — deliberate irreversible
 *  deletion of a capture already in Recently Deleted. Management-UI
 *  verb; 409 for anything not discarded. */
export async function handleCapturePurge(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    await purgeCapture(id, actorFromReq(req, reason));
    sendJson(res, 200, { ok: true, purged: id });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/segments/{seq} — raw bytes.
 *  Headers: content-type (segment mime), x-parley-t0-ms,
 *  x-parley-next-t0-ms (overlapping web rotation only),
 *  x-parley-sha256 (optional integrity check). */
export async function handleCaptureSegment(
  req: IncomingMessage, res: ServerResponse, id: string, seqRaw: string,
): Promise<void> {
  try {
    const seq = Number(seqRaw);
    const body = await readBody(req, MAX_SEGMENT_BYTES);
    const { duplicate } = await putSegment(id, seq, body, {
      nextT0Ms: Number(req.headers['x-parley-next-t0-ms']),
      t0Ms: Number(req.headers['x-parley-t0-ms'] ?? 0),
      mime: String(req.headers['content-type'] || 'application/octet-stream'),
      sha256: typeof req.headers['x-parley-sha256'] === 'string'
        ? req.headers['x-parley-sha256'] : undefined,
    }, actorFromReq(req));
    sendJson(res, 200, { ok: true, seq, duplicate, code: duplicate ? 'duplicate' : 'stored' });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/stop */
export async function handleCaptureStop(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try { sendJson(res, 200, { capture: await stopCapture(id, actorFromReq(req)) }); }
  catch (err) { sendError(res, err); }
}

/** Session rename used by PATCH's rename_session. Default goes through
 *  the configured upstream and the user-titled marker; tests inject. */
let renameSessionFn: (chatId: string, title: string) => Promise<boolean> = async (chatId, title) => {
  const { getUpstream } = await import('./index.ts');
  const up = getUpstream();
  if (!up) return false;
  const result = await up.renameConversation(chatId, title);
  try {
    const { markUserTitled } = await import('./userTitles.ts');
    await markUserTitled(chatId, result.title);
  } catch { /* marker is advisory */ }
  return true;
};
export function __setRenameSessionForTests(fn: typeof renameSessionFn | null): void {
  if (fn) renameSessionFn = fn;
}

/** PATCH /api/parley/captures/{id} — rename / re-link / diarize
 *  toggle (the annotate-later sheet, §3.4). */
export async function handleCapturePatch(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const manifest = await patchCapture(id, {
      speaker_names: body.speaker_names,
      title: typeof body.title === 'string' ? body.title : undefined,
      linkedChat: body.linked_chat === undefined ? undefined
        : (typeof body.linked_chat === 'string' && body.linked_chat ? body.linked_chat : null),
      diarize: typeof body.diarize === 'boolean' ? body.diarize : undefined,
    });
    // rename_session (2026-10-09): one rename from the transcript reader
    // names the meeting AND its chat, and marks the chat user-titled so
    // the pipeline's topical re-title never overwrites it.
    let sessionTitled = false;
    if (body.rename_session === true && typeof body.title === 'string' && body.title.trim() && manifest.linked_chat) {
      try {
        sessionTitled = await renameSessionFn(manifest.linked_chat, body.title.trim());
      } catch (e: any) {
        console.warn(`[capture] ${id}: session rename failed: ${e?.message || e}`);
      }
    }
    sendJson(res, 200, { capture: manifest, session_titled: sessionTitled });
  } catch (err) { sendError(res, err); }
}

/** DELETE /api/parley/captures/{id} — legacy hard delete, now guarded
 *  (postmortem P0 #2): 409 for live/discarded/segment-bearing captures;
 *  only a terminal zero-segment husk is removable here. Real deletion
 *  is the two-step /discard → /purge lane. */
export async function handleCaptureDelete(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    await deleteCapture(id, actorFromReq(req));
    sendJson(res, 200, { ok: true, deleted: id });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/health — client self-report.
 *  Fire-and-forget from the client's perspective: it must never block
 *  or fail a recording, so even an error answers 200-shaped. */
export async function handleCaptureHealth(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    await recordHealth(id, {
      phase: body.phase, recorder_state: body.recorder_state,
      track_ready_state: body.track_ready_state,
      track_muted: body.track_muted, track_enabled: body.track_enabled,
      chunks: body.chunks, last_chunk_age_ms: body.last_chunk_age_ms,
      pending_uploads: body.pending_uploads, sealed_segments: body.sealed_segments,
      mime: body.mime,
      // Engine / build / upload diagnostics (2026-11-18). The whitelist
      // above silently dropped the engine fields added on 11-16, which is
      // why two days of lost-meeting trails could not say which recorder
      // ran. Everything the client reports about its uploads rides too.
      engine: body.engine ?? null, engine_state: body.engine_state ?? null,
      build: body.build ?? null,
      visibility: body.visibility ?? null, keepalive: body.keepalive ?? null,
      upload: body.upload && typeof body.upload === 'object' ? body.upload : null,
      // The native recorder's own state (2026-12-09): why it is interrupted,
      // how often, for how long, the OS error, category, route, app state.
      native: body.native && typeof body.native === 'object' ? body.native : null,
    });
    sendJson(res, 200, { ok: true });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/journal — {lines: string[]} from the
 *  native recorder. Never fails a recording: errors answer quietly. */
export async function handleCaptureJournal(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const n = await recordJournal(id, Array.isArray(body.lines) ? body.lines : []);
    sendJson(res, 200, { ok: true, lines: n });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/frames?t_ms=<ms> — one JPEG. 200 {ok, t_ms, duplicate}. */
export async function handleCaptureFrame(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const q = new URL(req.url || '', 'http://x').searchParams;
    const body = await readBody(req, MAX_FRAME_BYTES);
    const tMs = parseFrameTime(q.get('t_ms'));
    if (!validFrameTime(tMs)) throw new CaptureError(400, 't_ms is required: whole milliseconds since the capture began');
    const r = await putFrame(id, tMs, body);
    sendJson(res, 200, { ok: true, ...r });
  } catch (err) { sendError(res, err); }
}

/** GET /api/parley/captures/{id}/frames — [{t_ms, bytes}] oldest first. */
export async function handleCaptureFrameList(
  _req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const m = await readManifest(id);
    sendJson(res, 200, { capture_id: id, frames: m.audio_purged ? [] : await listFrames(id) });
  } catch (err) { sendError(res, err); }
}

/** GET /api/parley/captures/{id}/frames/{t_ms}.jpg */
export async function handleCaptureFrameGet(
  _req: IncomingMessage, res: ServerResponse, id: string, tRaw: string,
): Promise<void> {
  try {
    const m = await readManifest(id);
    if (m.status === 'discarded') throw new CaptureError(404, 'capture is discarded');
    const data = await fs.readFile(framePath(id, Number(tRaw))).catch(() => {
      throw new CaptureError(404, `no frame at ${tRaw}`);
    });
    res.writeHead(200, {
      'content-type': 'image/jpeg', 'content-length': data.length,
      // A frame at a time never changes (frames are write-once).
      'cache-control': 'private, max-age=86400, immutable',
    });
    res.end(data);
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/live-notes — {reconnect?|counters?|ended?} */
export async function handleCaptureLiveNotes(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const m = await recordLiveNote(id, await readJson(req));
    sendJson(res, 200, { ok: true, live: m.live });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/{id}/marks — {t_ms} */
export async function handleCaptureMark(
  req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const body = await readJson(req);
    const manifest = await addMark(id, Number(body.t_ms));
    sendJson(res, 200, { ok: true, marks: manifest.marks });
  } catch (err) { sendError(res, err); }
}

/** Which kinds a capture list shows. Live calls are NOT user-facing
 *  records the way meetings are: a meeting is what the
 *  user creates and manages; a call is recorded on the side and replayed
 *  from its card in the chat. So every list a person sees (the web app's
 *  Meetings index, Recently Deleted, the iPhone app's Meetings screen)
 *  gets meetings only, and tools opt in with `?kind=`:
 *    (none) | meeting → meetings · live-call → calls only · all → both.
 *  An unknown value is the default, never "everything". Pure. */
export type CaptureListKind = 'meeting' | 'live-call' | 'all';
export function captureListKind(url: string | undefined): CaptureListKind {
  const m = /[?&]kind=([^&#]*)/.exec(url || '');
  const v = m ? decodeURIComponent(m[1]).trim().toLowerCase() : '';
  return v === 'live-call' || v === 'all' ? v : 'meeting';
}
export function filterCapturesByKind<T extends { kind?: string }>(rows: T[], kind: CaptureListKind): T[] {
  if (kind === 'all') return rows;
  return rows.filter((r) => (r.kind === 'live-call' ? 'live-call' : 'meeting') === kind);
}

/** Ids of every live-call capture (discarded ones included), for the
 *  lists that only know a capture by id (the docs shelf's Recently closed,
 *  artifact search). Cached briefly: search asks on every keystroke. */
export interface LiveCallFacts { duration_ms: number; video: boolean; text_only?: boolean }
let liveCallIdsCache: { at: number; facts: Promise<Map<string, LiveCallFacts>> } | null = null;
const LIVE_CALL_IDS_TTL_MS = 5_000;
/** Every live call by id, with what its card says (length, video) —
 *  the transcript page uses it to label call cards the agent's store
 *  holds without those facts (cards made before it kept them). */
export function liveCallFacts(): Promise<Map<string, LiveCallFacts>> {
  if (liveCallIdsCache && Date.now() - liveCallIdsCache.at < LIVE_CALL_IDS_TTL_MS) return liveCallIdsCache.facts;
  const facts = listCaptures({ includeDiscarded: true })
    .then((rows) => new Map(rows.filter((r) => r.kind === 'live-call')
      .map((r) => [r.id, { ...(r.text_only ? { text_only: true } : {}), duration_ms: r.duration_ms, video: (r.frame_count ?? 0) > 0 }] as [string, LiveCallFacts])))
    .catch(() => new Map<string, LiveCallFacts>());
  liveCallIdsCache = { at: Date.now(), facts };
  return facts;
}
export function liveCallCaptureIds(): Promise<Set<string>> {
  return liveCallFacts().then((f) => new Set(f.keys()));
}
/** Test seam. */
export function __resetLiveCallIdsCacheForTests(): void { liveCallIdsCache = null; }

/** GET /api/parley/captures[?include=discarded][&kind=meeting|live-call|all]
 *  — default view hides Recently Deleted (the management surface opts in)
 *  and live calls (captureListKind). */
export async function handleCaptureList(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const includeDiscarded = /[?&]include=discarded\b/.test(req.url || '');
    const rows = filterCapturesByKind(await listCaptures({ includeDiscarded }), captureListKind(req.url));
    sendJson(res, 200, { captures: await withArtifactIds(rows) });
  } catch (err) { sendError(res, err); }
}

/** GET /api/parley/captures/{id} */
export async function handleCaptureGet(
  _req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const m = await getCapture(id);
    const capture = captureKind(m) === 'live-call' ? { ...m, ...summarize(m) } : m;
    sendJson(res, 200, { capture: (await withArtifactIds([capture]))[0] });
  }
  catch (err) { sendError(res, err); }
}

/** GET /api/parley/captures/{id}/transcript — the transcript as data,
 *  not fanout. The finished doc_show push is a ONE-SHOT SSE envelope:
 *  a client that wasn't connected when the meeting ended misses it
 *  (the 128-entry replay ring churns fast — every reply_delta rides
 *  it) and its localStorage-persisted shelf doc stays titled "(live)"
 *  forever ("Meeting 2026-08-24 (live)" Regression; same
 *  missed-envelope class as the answered-question replay bug fixed
 *  2026-08-25). This endpoint lets any client reconcile a persisted
 *  capture doc against reality on demand.
 *
 *  200 {capture_id, status, title, format:'markdown', content};
 *  discarded → status + title WITHOUT content (Recently Deleted — the
 *  client should drop its shelf entry, not resurrect the words);
 *  404 when the capture or its transcript file doesn't exist. */
export async function handleCaptureTranscript(
  _req: IncomingMessage, res: ServerResponse, id: string,
): Promise<void> {
  try {
    const m = await readManifest(id);   // CaptureError(404) on unknown ids
    if (captureKind(m) === 'live-call') throw new CaptureError(404, 'Live calls have no transcript document');
    if (m.status === 'discarded') {
      sendJson(res, 200, { capture_id: m.id, status: m.status, title: m.title });
      return;
    }
    let content: string;
    try {
      content = await fs.readFile(transcriptFilePath(id), 'utf8');
    } catch {
      throw new CaptureError(404, `capture ${id} has no transcript`);
    }
    sendJson(res, 200, {
      capture_id: m.id,
      status: m.status,
      title: displayTitle(m),
      format: 'markdown',
      content,
      duration_ms: captureDurationMs(m),
      // Reopen support (2026-10-09): a client that closed the shelf doc
      // rebuilds it from here — path is the doc's identity key.
      path: transcriptFilePath(id),
      chat_id: m.linked_chat,
      started_at: m.started_at,
    });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/backfill-artifacts — {apply?, limit?, since?, ids?}.
 *  The transcript-card backfill (docs/ARTIFACTS.md), for
 *  scripts/backfill-artifact-cards.mjs. It runs inside the proxy because
 *  the proxy is the only writer of cards: the same upstream call, and
 *  the same per-capture ordering, as a live recording's own steps.
 *
 *  A DRY RUN unless the body says `apply: true` exactly. Machine-local
 *  callers only — no client has a reason to call this. */
export async function handleCaptureBackfill(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    if (!isLocalCaller(req)) throw new CaptureError(403, 'backfill-artifacts is for a local caller only');
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CaptureError(400, 'body must be an object');
    for (const key of Object.keys(body)) {
      if (!['apply', 'limit', 'since', 'ids'].includes(key)) throw new CaptureError(400, `unknown field: ${key}`);
    }
    if (body.apply !== undefined && typeof body.apply !== 'boolean') throw new CaptureError(400, 'apply must be true or false');
    if (body.limit !== undefined && !(Number.isInteger(body.limit) && body.limit >= 0)) throw new CaptureError(400, 'limit must be a whole number');
    if (body.since !== undefined && !(typeof body.since === 'number' && Number.isFinite(body.since))) throw new CaptureError(400, 'since must be epoch milliseconds');
    if (body.ids !== undefined && !(Array.isArray(body.ids) && body.ids.every((x: unknown) => typeof x === 'string'))) throw new CaptureError(400, 'ids must be a list of capture ids');
    const dryRun = body.apply !== true;
    const rows = await backfillCaptureArtifacts({
      missingOnly: true, dryRun,
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
      ...(body.since !== undefined ? { since: body.since } : {}),
      ...(body.ids !== undefined ? { ids: body.ids } : {}),
    });
    const byId = new Map((await listCaptures({ includeDiscarded: true })).map((c) => [c.id, c]));
    const summary: Record<string, number> = { scanned: rows.length, created: 0, would_create: 0, exists: 0, skipped: 0, unavailable: 0 };
    for (const r of rows) summary[r.cause] = (summary[r.cause] || 0) + 1;
    sendJson(res, 200, {
      ok: true,
      dry_run: dryRun,
      data_home: isLiveDataHome() ? 'live' : 'isolated',
      captures_dir: capturesDir(),
      summary,
      rows: rows.map((r) => {
        const c = byId.get(r.id);
        return { ...r, title: c ? c.title : '', linked_chat: c ? c.linked_chat : null, started_at: c ? c.started_at : 0 };
      }),
    });
  } catch (err) { sendError(res, err); }
}

/** POST /api/parley/captures/control — {action: 'start'|'stop', ...}.
 *  External-trigger control plane (§3.3): broadcasts over the fanout;
 *  whichever device's PWA is foregrounded picks it up and drives its
 *  recorder. API clients that own their own mic don't need this —
 *  they call create/segments/stop directly. */
export async function handleCaptureControl(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const body = await readJson(req);
    // STRICT validation (audit 2026-07-09): defaulting unknown actions
    // to 'start' made any malformed body a start-the-microphone
    // broadcast — a privacy footgun on a public endpoint.
    const action = body.action;
    if (action !== 'start' && action !== 'stop') {
      throw new CaptureError(400, `action must be 'start' or 'stop', got: ${JSON.stringify(action ?? null)}`);
    }
    pushEnvelope({
      type: 'capture_control',
      action,
      chat_id: '',
      title: typeof body.title === 'string' ? body.title : undefined,
      capture_id: typeof body.capture_id === 'string' ? body.capture_id : undefined,
    } as any);
    sendJson(res, 202, { ok: true, action });
  } catch (err) { sendError(res, err); }
}
