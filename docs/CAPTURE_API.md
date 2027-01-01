# Meeting Capture API

Parley's meeting capture is **proxy-owned and backend-neutral**: the
pipeline (storage → two-pass transcription → optional diarization →
ingest turn) runs entirely in the proxy + audio-bridge, and everything
agent-facing is plain files + ordinary chat messages. The PWA's
recorder is just the **first client** of this HTTP API — a Shortcut, a
desk-mic daemon, or a meeting bot can drive the same endpoints and get
the same pipeline.

All endpoints live under `/api/parley/captures` on the proxy (same
trust model as the rest of `/api/parley/*`: designed for
localhost/LAN/tailnet, no per-route auth).

## Lifecycle

Two-phase activation (2026-08-18 data-loss postmortem): creating the
entity and *actually recording* are separate facts. Nothing announces
"recording started" until a client proves a running recorder.

```
POST /captures                    → status: pending  (placeholder — no announce)
POST /captures/{id}/activate      → status: recording (fires the start message)
POST /captures/{id}/segments/{n}  (repeat; sha-verified, idempotent;
                                   a first segment on a pending capture
                                   implies activation — legacy-client compat)
POST /captures/{id}/marks         (retired: accepted and ignored, see below)
PATCH /captures/{id}              (rename / re-link / diarize toggle)
POST /captures/{id}/stop          → transcribing → complete
POST /captures/{id}/abort-start   startup failed → pending becomes failed IN PLACE
POST /captures/{id}/discard       → status: discarded (Recently Deleted, restorable)
POST /captures/{id}/restore       discarded → complete/failed
POST /captures/{id}/purge         irreversible removal (discarded-only)
DELETE /captures/{id}             legacy verb, safety-mapped (see below)
```

`status` walks `pending → recording → transcribing → complete` (a
sweep-healed `complete` carries `healed_by_sweep: true` and reopens on a
late segment — see *Offline-first clients*) (or
`failed`, in place, with a `failed_reason`; or `discarded`, a
recoverable tombstone). A pending capture that never activates expires
to `failed` after ~2 minutes and is superseded immediately by a new
create — it is never deleted. With no transcription pipeline wired (no
`DEEPGRAM_API_KEY`), stop goes straight to `complete`; audio is stored
and retro-transcribable.

Every lifecycle transition is recorded in an **append-only audit log**
(`<capturesDir>/audit.log`, JSONL) that lives outside the capture
directories and survives purge: event id, timestamp, action, reason,
caller (send `x-parley-client: <name>` to self-identify — user-agent
and remote address are recorded regardless), prior→new status, and
pre-action segment/byte counts.

## Endpoints

### Offline-first clients (2026-10-05)

The PWA recorder no longer needs the server to **start**: it mints the
capture id itself (same `cap_<epoch ms>_<6 hex>` shape the server uses),
buffers five-second segments in IndexedDB, and registers the capture upstream
when a connection exists — `POST /captures` with `{id, …}`, `/activate`,
the segments, then the deferred `/stop`. Every step is replayed from a
durable per-capture ledger on the next launch, so a meeting recorded in a
room with no network syncs whenever the device gets one, however long
later. Server-side rules that make this safe:

- `POST /captures` accepts a client `id` (must match the id shape; `400`
  otherwise). A known id answers `200` with the existing manifest,
  untouched — a lost-ack retry is not a second meeting and never trips the
  one-active rule. Pass `minted_session: true` with a client-minted
  `linked_chat` so titling treats the session as the meeting's own.
- The 10-minute stale heal still completes a `recording` capture nothing
  has uploaded to, but it marks it `healed_by_sweep`. A segment arriving
  for such a capture **reopens** it (`recording`, `ended_at` cleared,
  `capture_changed` kind `reopened`) instead of answering `409 frozen` —
  the client was offline, not gone. `/stop` (from the client, or the next
  heal) closes it again and clears the flag; a capture the user stopped is
  frozen as before.

### `POST /api/parley/captures` — start
Body (all optional):
```json
{ "title": "Board sync", "linked_chat": "new", "diarize": true, "kind": "meeting" }
```
- `kind`: `"meeting"` (default; what every capture without the field is)
  or `"live-call"` — see *Live calls* below. Anything else → `400`.
- `title` defaults to `Meeting <date>` (instant-start; rename later via PATCH).
- `linked_chat`: `"new"` mints a fresh `parley:<uuid>` session (what
  the PWA's app-level button sends), a chat id links an existing
  session, omitted/null = no chat (bare API capture: no start message,
  no ingest turn).
- `diarize` (default `true`): enable settled-window speaker corrections and the full-audio speaker pass at stop.

Returns `201 {capture: <manifest>}` with `status: "pending"` — a
placeholder. Nothing is announced and no session is titled until the
capture **activates**. **One active (recording) capture at a time**; a
second create returns `409` (a crashed capture auto-heals after 10
idle minutes — to `complete` if it has audio, `failed` if empty). A
zero-segment *pending* capture never blocks: a new create supersedes
it (failed in place, reason recorded).

### `POST /api/parley/captures/{id}/activate` — confirm a real recorder
Call this AFTER your recorder is actually running (mic acquired,
recording loop started). `pending → recording`, atomically, once —
this transition opens the live transcript document and attempts the session
title update. Start is silent: no agent turn, acknowledgement, or TTS is
requested; existing recording indicators are unchanged. Capture metadata and
`transcript.md` remain available for mid-meeting questions. Finish still
requests auto-ingest when enabled. Idempotent for retries; `409` if the capture already failed
(e.g. superseded/expired — treat as "stand down, start over"). If you
skip this (legacy clients), your first uploaded segment implies it.

### `POST /api/parley/captures/{id}/abort-start` — startup failed
Body `{reason: "mic permission denied"}`. Marks a still-pending,
zero-segment capture `failed` in place with the reason — the correct
rollback for "my recorder never started". Never deletes anything;
`409` once the capture activated or has segments (use `/discard`).

### `POST /api/parley/captures/{id}/segments/{seq}` — upload audio
Raw audio bytes as the body. Each segment must be a **self-contained
file** (own container header — a fresh recorder per segment, not a
byte-sliced stream). Headers:

| Header | Meaning |
|---|---|
| `Content-Type` | segment mime (`audio/mp4`, `audio/webm`, `audio/wav`) |
| `x-parley-t0-ms` | capture-relative start of this segment, ms |
| `x-parley-sha256` | optional integrity hash; mismatch → `409` (retry) |

Idempotent: re-uploading the same bytes acks `{duplicate: true}` —
safe-by-construction for at-least-once uploaders (delete your durable
copy only on a 2xx). Segments are accepted while `recording`/
`transcribing` (late tail uploads after stop are fine); a
`complete`/`failed` capture answers `409 …frozen` — treat that as
"keep your copy, stop retrying". Max 32MB/segment (`413`).

### `POST /api/parley/captures/{id}/stop`
Idempotent. Upload everything **before** stopping — stop hands the
capture to the pipeline (drain remaining units → optional
diarize pass → ingest turn into `linked_chat`).

### `PATCH /api/parley/captures/{id}`
`{title?, linked_chat?, diarize?}` — annotate-later. `diarize` freezes
once the capture finishes (use retro-diarize below instead).

### `POST /api/parley/captures/{id}/marks` (retired)
The "mark this moment" button was removed on 2026-12-25. The route stays
as a no-op that answers `200 {ok: true, ignored: true}` so an iPhone app
built before the removal can still drain marks it queued and go on to
`/stop` (it treats a 4xx as terminal). Nothing is stored. Recordings made
before the removal keep their `marks[]`, and their transcripts still show
them as `[MARK m:ss]` lines.

### `GET /api/parley/captures` / `GET /api/parley/captures/{id}`
List summaries / full manifest.

The list is what users see as their meetings (web Meetings index,
Recently Deleted, the iPhone app's Meetings screen), so by default it
holds **meetings only**: live calls (`kind: live-call`) are recordings on
the side, not records the user manages. `?kind=live-call` lists calls
only, `?kind=all` both; any other value is the default. `?include=discarded`
works with either. `GET /captures/{id}` answers for any kind.

### `GET /api/parley/captures/{id}/audio`
The whole meeting as one mono m4a (lazily stitched, cached, HTTP Range
supported — scrubbing works). Available once the capture is terminal.

### `POST /api/parley/captures/{id}/diarize`
Retro-diarize a **finished** capture (raw segments persist forever, so
speakers can be added — or re-computed — any time). Rewrites
`transcript.md` (plain version preserved as `transcript.plain.md`).

### `POST /api/parley/captures/{id}/discard` — Recently Deleted
Body `{reason?}`. Soft delete: the capture becomes `discarded` — a
tombstone. Directory, audio, and transcripts stay on disk; segments
freeze (`409 …frozen`); default `GET /captures` hides it (opt in with
`?include=discarded`). Recoverable via `/restore` for ~7 days, after
which the retention sweep purges it (audited). This is what the pill's
✕ (cancel) and any UI "delete" call.

### `POST /api/parley/captures/{id}/restore`
Undo a discard. A capture that was live when discarded restores to
`complete` (it has audio — a real meeting) or `failed` (empty), never
to a phantom `recording`.

### `POST /api/parley/captures/{id}/purge` — irreversible
Body `{reason?}`. Permanently removes the capture directory. Only
valid on a `discarded` capture (two deliberate steps by construction);
unreachable from automatic/error paths. The audit log survives.

### `DELETE /api/parley/captures/{id}` — safety-mapped legacy verb
Pre-2026-08-18 this hard-deleted unconditionally — it is the verb that
erased a healthy 20-minute recording. Old clients keep calling it, so
the server maps it to safe semantics instead of trusting the caller:

| Capture state | DELETE now does |
|---|---|
| live or has segments | soft **discard** (tombstone, restorable) |
| pending, empty | **failed in place** (startup rollback) |
| discarded | `409` — use `/purge` |
| terminal, zero segments | actually removed (nothing at stake) |

New clients should call `/discard` / `/purge` explicitly.

### `POST /api/parley/captures/control`
`{action: "start"|"stop", title?, capture_id?}` — broadcasts a
`capture_control` envelope over the SSE fanout; a foregrounded PWA
starts/stops its recorder. This is how a hardware button or an iOS
Shortcut triggers a *phone-mic* recording. Anything else (strictly
validated; unknown actions → `400`). API clients that own their own
mic don't need this — call the endpoints above directly.

## Meeting transcription from recorder uploads

Web and iPhone seal self-contained files about every five seconds.
Web restarts MediaRecorder on the same stream after each stop event.
The one-second slices inside the file depend on its container header.
A busy event loop can delay restart and leave a gap. There is no
deliberate overlap. Native rotates AAC files between complete tap
buffers without restarting the engine. Always use actual recorder
offsets, including after pauses. Never compute offsets from sequence
numbers or arrival time.

Each accepted file drives one serial batch STT job. The proxy caches
text in `seg/<seq>.txt` for crash recovery and imports existing caches
on restart. A recording from an older 45-second client follows the
same path. A retry with identical bytes does not enqueue another job.
Silent units advance the drain without adding a line.

### `GET /api/parley/captures/{id}/lines`

For meetings this returns the current live rows in recorder time order.
The proxy alone writes them. POST to this route is reserved for live
calls. Each row carries `peer: "recorder"`, a half-open sequence range
`[first, stop)`, `settled`, `t_ms`, estimated `end_ms`, `text` and optional
positive `speaker`. The first pass uses the uploaded start offset exactly.
With diarization enabled the proxy replaces settled ranges of about
30 seconds, leaving at least ten seconds behind the latest unit start.
It skips long legacy files. Replacement and append are idempotent.
The proxy renders the live document solely from these rows (and, for recordings
made before 2026-12-25, their marks).
Clients receive coalesced `doc_show` updates. After stop, use the
transcript document for the canonical full-recording result.

See [Live meetings](MEETING_LIVE.md) for timing, speakers and recovery.

## Camera frames for meetings and live calls

Video meetings upload directly from the browser at 1 Hz after capture
registration. While the camera runs, up to 8 MiB of pending JPEGs can
wait locally in memory for retry. Time is relative to the recorder start, like segment
`t0_ms`. Frames neither activate a pending capture nor count as audio.
Text-only calls reject frames. Both kinds count frames in `capture_audio`
and remove them with audio on purge or expiry.

### `POST /api/parley/captures/{id}/frames?t_ms=<ms>`
One camera frame, raw JPEG body (must start `FF D8`; ≤ 4 MB), at `t_ms`
on the capture clock. Stored as `frames/<t_ms>.jpg`; the manifest's
`frames` counts them (`{count, bytes, first_t_ms, last_t_ms}`). Same bytes
at the same time → `{duplicate: true}`; a different frame at a taken
millisecond moves to the next free one. Frozen (`409`) once the capture
is finished.

### `GET /api/parley/captures/{id}/frames` · `GET …/frames/{t_ms}.jpg`
The list `[{t_ms, bytes}]` oldest first (empty after an audio purge),
and one frame (`image/jpeg`, immutable). The document player shows the same
frame scrubber for meetings and live calls when frames exist.

## Live calls (`kind: "live-call"`, 2026-12-20)

A live voice call (docs/LIVE_VOICE.md §10) is recorded as a capture of
its own kind. Its client is the audio bridge (`x-parley-client:
live-bridge`, `audio-bridge/live_recording.py`): create → activate →
segments → lines / frames / live-notes → stop, the same lifecycle as any
client. What differs:

- **No meeting pipeline.** Transcription, speaker detection, chat
  titling and the post-meeting ingest turn never run for a call (the
  hooks are routed by kind to `captureLive.ts`; boot recovery and
  retro-diarize skip calls). Its transcript is the call's own text.
- **Not part of the one-active rule.** A call records beside a meeting;
  neither blocks the other, and a meeting's create never supersedes a
  call's pending placeholder. `diarize` is always false; the default
  title is `Live call <date>`.
- **No stall push.** A call whose bridge died is still healed by the
  sweep (through the call's pipeline), without a "recording may have
  stopped" notification.
- Summaries (`GET /captures`, `capture_changed`) carry `kind` (always —
  `meeting` for older captures) and `frame_count`.

Live-call request formats (meetings use the separate line schema above)

### `POST /api/parley/captures/{id}/lines`
`{lines: [{item_id, role: "user"|"assistant", text, t_ms, at?, interrupted?}]}`
— the call's final transcript lines. Idempotent on (role, `item_id`, the
Realtime item id). Kept in `lines.jsonl`, rendered into `transcript.md`
in time order (`**[+m:ss]** **You:** …`, `**Voice:**`, `_(cut off)_`,
reconnects marked), pushed to the Docs shelf as the capture's doc, and —
when the capture has a `linked_chat` — appended to that chat as live
rows (`proxy/parley/liveRows.ts` → the agent's optional
`POST /v1/live-rows`; see ABSTRACT_AGENT_PROTOCOL §live-rows).
Answers `{ok, added, total}`.

### `POST /api/parley/captures/{id}/live-notes`
`{reconnect: {t_ms, connection}}` | `{counters: {name: number}}` |
`{ended: {t_ms, reason}}` — what the recorder says about the call,
merged into the manifest's `live` block (reconnects appended, counters
merged, the end recorded once).

Storage: a call's frames are capture media like its audio — counted in
`capture_audio`, removed by `purge-audio` and the storage policy's
audio TTL; the transcript and lines stay.

## On disk

```
<capturesDir>/<capture_id>/
  manifest.json          source of truth (id, title, linked_chat, diarize,
                         status, segments[] w/ per-segment sha;
                         legacy marks[] on older recordings)
  seg/<seq>.<ext>        raw audio segments (never deleted by the pipeline)
  seg/<seq>.txt          batch text cache for restart recovery
  transcript.md          THE transcript (stitched; replaced in place by
                         the diarize pass)
  transcript.plain.md    pre-diarize stitched version (when diarized)
  audio.play.<n>.m4a     stitched playback/diarize audio (n = segment count)
  frames/<t_ms>.jpg      camera frames (1 per second while on)
  meeting-lines.json     meetings: recorder lines and corrected spans
  lines.jsonl            live calls: the call's transcript lines (append-only)
<capturesDir>/index.json rebuildable list cache
<capturesDir>/audit.log  append-only lifecycle audit (JSONL) — OUTSIDE the
                         per-capture dirs; survives discard/purge/delete
```

`capturesDir` = `$PARLEY_CAPTURES_DIR`, else `<data home>/captures`.
Point it inside your agent's workspace and any backend with file tools
reads transcripts natively — that's the backend-neutrality trick.

## Events (SSE `/api/parley/stream`)

- `capture_changed` `{kind: created|activated|patched|stopped|completed|discarded|restored|deleted, chat_id, capture}`
  (`capture.kind` says meeting or live-call)
- `live_rows` `{chat_id, rows: [{parley_id, item_id, role, content, created_at, origin: "live", kind: "live", capture_id?, interrupted?}]}`
  — a live call's lines newly appended to the chat
- `capture_control` `{action, title?, capture_id?}`
- `doc_show` with `source: "capture"` + `capture_id` — the live
  transcript pushes (the PWA's Docs shelf renders these with a player).
  They also carry `live`, `started_at` and the meeting's transcript card
  (`artifact_id`, `artifact_new`).
- `capture_changed` `{kind: "artifact", chat_id, artifact_id, artifact_cause, capture}`
  — the meeting's card in its linked chat was created / updated / moved /
  removed / restored. `GET /captures` and `GET /captures/{id}` carry
  `artifact_id`. See [ARTIFACTS.md](ARTIFACTS.md).

## Client architecture: orchestrator + engine (2026-11-16)

The bundled client splits capture into two halves with one seam,
`src/capture/engine.ts`:

* **Orchestrator** (`src/capture/recorder.ts`): capture identity and the
  durable ledger, the server conversation (register / activate /
  stop via the shared uploader), the pill's UI state, health pings, and the
  one verdict the server may hand down — that the capture was finalized or
  discarded elsewhere, so a recorder describing it must stand down. A stall
  flag or a stale-heal is information for the user, never an order to the
  engine.
* **Engine** (`CaptureEngine`): owns the microphone, cuts ~5 s
  self-contained segments, keeps every sealed segment durable on the device
  until the server acknowledges it, and reports state (`recording`,
  `interrupted`, `paused`, `stopped`) upward. Every entry into
  `interrupted` has an owner that leaves it (re-acquire poll, OS resume
  signal). One implementation in the web client:
  * `engines/web.ts` — getUserMedia + MediaRecorder, IndexedDB durability,
    delivery through the shared uploader. PWA and desktop.

  The native iPhone app records in Swift (`mobile/ios/ParleyNative/Meetings/
  NativeRecorder.swift`, `SegmentUploader.swift`): AVAudioEngine writes AAC
  segment files under the app sandbox and a background `URLSession` posts
  them to `/segments/{seq}` and `/journal` with the same headers the web
  uploader sends, so it speaks this API directly.

Health pings carry `engine`, `engine_state` and `build` so the audit trail
can tell an old bundle or a dead recorder from a server-side fault.

Native segment and journal uploads identify as `x-parley-client: cap-recorder`
(the name predates the native app; the server's journal audit keys on it), and
its lifecycle calls as `native-recorder`.

## Writing your own capture client

1. `POST /captures` (keep the id). Send an `x-parley-client` header
   so the audit log can name you.
2. Start your recorder. Once it is REALLY running, `POST /activate`
   (skip it and your first segment activates implicitly — but then the
   start message waits for that segment). If startup fails, `POST
   /abort-start {reason}` — never DELETE.
3. Every ~5s seal a self-contained file and `POST` it with `t0_ms` +
   sha. Buffer durably; delete your copy only on a 2xx; treat
   `409 …frozen` as keep-and-stop.
4. `POST /stop` **after** your queue drains.
5. Watch `capture_changed` (or poll `GET /captures/{id}`) for
   `complete`; fetch `/audio` or read `transcript.md`.
6. To throw a recording away, `POST /discard` (recoverable) — reserve
   `/purge` for a deliberate, user-confirmed, permanent delete.

## Missing audio is detected and said out loud (2026-12-09)

Two meetings that day finalized as `complete` with most of their audio
absent (39:21 holding 19:25; 1:47:35 holding ten seconds). The native
recorder had been interrupted and could not restart with the phone locked,
and nothing downstream noticed: durations were wall clock and the transcript
was whatever arrived.

- **Coverage.** `captureCoverage(manifest)` (proxy/parley/capture.ts) walks
  the segment ledger: every stretch longer than the conservative legacy segment allowance (45 s) plus 10 s
  slack with no segment in it is a gap. It is a floor — a segment sealed
  early by an interruption counts as full.
- **The transcript says so.** When a minute or more is missing, both
  transcript renders carry a banner under the meta line
  (`⚠ Incomplete recording — no audio for 19:56 of 39:21 (19:25–39:21)…`),
  and the ingest turn tells the agent to say it first, with the recorder's
  reason when the phone reported one.
- **The recorder's journal.** `POST /api/parley/captures/{id}/journal`
  `{lines: string[]}` — sent by the Swift recorder itself (not the page,
  which is frozen when it matters). One line per transition: wall clock,
  offset, event, and `cat= opts= in= out= app=` (session category, options,
  input/output route, foreground/background). Appended to
  `captures/<id>/journal.log`; lines containing INTERRUPTED / RESUMED /
  FAILED / re-acquire failed / notification also become `recorder` rows in
  `audit.log`. Health pings gained a `native` object with the same story
  (reason, interruptions, lost_ms, last_error, category, route, app state).
- **On the phone.** A recording that cannot get the microphone back within
  15 s posts a local "Recording paused" notification (time-sensitive, with
  sound); "Recording resumed — N s were not recorded" replaces it.
- **Verdict from the server.** `node scripts/capture-verify.mjs [id]` prints
  the gaps, the journal's turning points and WHOLE / INCOMPLETE (exit 0/1);
  `--last N` one line per recording; `--digest` feeds the daily health
  digest's `recordings` check.
- **Writing off a known loss.** `node scripts/capture-verify.mjs
  --acknowledge <id> "<reason>"` writes `loss-ack.json` beside the manifest
  (manifest and journal untouched). `--digest` then reports that recording
  as acknowledged and exits 0; the single-capture verdict stays INCOMPLETE
  and shows the acknowledgement. It covers the loss as measured then: more
  missing audio later is reported again. Delete the file to take it back.
- **Getting the microphone back (2026-12-31).** The policy is
  `mobile/ios/ParleyNative/Core/MicReacquire.swift`, replayed against that
  day's journal in `MicReacquireTests` (`swift test`): an attempt is always
  scheduled while interrupted (0.5, 1, 2, then every 3 s), pulled in by
  "interruption ended", the app coming to the front and route changes;
  every attempt is a journal line; a session that keeps activating with no
  input is rebuilt. iOS limits it cannot change: nobody else records during
  an answered call, and a backgrounded app that is not recording is
  suspended after about 30 s — the notification then says "open Parley".

### Acceptance test for any change to the native recorder

Swift cannot be compiled or run on the server. Compile on the Mac
(`xcodebuild -project mobile/ios/App/App.xcodeproj -scheme App -sdk iphoneos
-destination generic/platform=iOS CODE_SIGNING_ALLOWED=NO build`), then on
the phone, after an Xcode build from `a capture test branch`:

1. Start a recording, **lock the phone**, leave it 3 minutes, unlock, stop.
2. Start another, lock, **call the phone and decline (or take a 20 s
   call)**, leave it 2 more minutes, stop.
3. `node scripts/capture-verify.mjs --last 2` on the server: both must read
   WHOLE (test 2 may show an interruption that RESUMED; the gap must be the
   length of the call, not the rest of the meeting).

A recording made with the screen on proves nothing about a locked phone.
