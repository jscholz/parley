# Artifact cards

A document the agent shows in a chat, and a meeting recorded in a chat,
is a **row of that chat's transcript** at the moment it happened. A
client draws it as a card that opens the document, and can jump from an
open document back to its place in the conversation.

This page is the contract for client authors (web and native). The
server side is `backends/hermes/plugin/parley_artifacts.py` (the rows)
and `proxy/parley/artifacts.ts` (the only writer).

## The row

`GET /api/parley/sessions/{chat}/messages` returns card rows among the
messages, in time order:

```json
{
  "id": 1797000010000,
  "role": "notification",
  "kind": "artifact",
  "content": "📄 **Q3 plan**",
  "timestamp": 1797000010,
  "parley_id": "art_5b0c7e19a4d2f381",
  "artifact": {
    "doc_id": "9c1f02ab",
    "title": "Q3 plan",
    "format": "markdown",
    "path": "/w/q3-plan.md"
  }
}
```

A meeting's card:

```json
{
  "id": 1797000000000,
  "role": "notification",
  "kind": "artifact",
  "content": "🎙️ **Meeting 2026-12-14 10:30**",
  "timestamp": 1797000000,
  "parley_id": "art_91d4c0aa37be6f02",
  "artifact": {
    "doc_id": "cafe0001",
    "title": "Meeting 2026-12-14 10:30",
    "format": "markdown",
    "path": "/home/me/.parley/captures/cap_1797000000000_a1b2c3/transcript.md",
    "source": "capture",
    "capture_id": "cap_1797000000000_a1b2c3",
    "live": true
  }
}
```

| Field | Meaning |
|---|---|
| `role` + `kind` | `notification` + `artifact` identify a card. Test both. |
| `parley_id` | The card's id, `art_<hex>`. Opaque, unique per card, stable for the card's life. Use it as the row key, and as `?around=`. |
| `id` | Paging cursor like any other row's (`before=` / `after=`). Not an identity. |
| `timestamp` | When it was shown (seconds). For a meeting: when the recording started. Never changes. |
| `content` | Fallback text for a client that does not know cards. Do not parse it. |
| `artifact.doc_id` | The Docs-shelf id of the document (`GET /api/parley/docs/{doc_id}` for the cached content). |
| `artifact.title` | Current title. A meeting's title never carries the "(live)" suffix here — see `live`. |
| `artifact.format` | `markdown`, `html`, `text`, … as on `doc_show`. |
| `artifact.path` | The file, when the document is one. |
| `artifact.source` | `capture` for a meeting transcript; absent otherwise. |
| `artifact.capture_id` | The meeting (`/api/parley/captures/{id}`, `/transcript`, `/audio`). |
| `artifact.live` | Meetings only. `true` while it is recording or its transcript is still being written — show "Recording…". `false` once finished. |
| `artifact.capture_kind` | `live-call` for a live voice call's card (docs/LIVE_VOICE.md §10); absent for meetings. |
| `artifact.duration_ms` | Live calls: how long the call was (once finished). |
| `artifact.video` | Live calls: whether camera frames were recorded. A call card opens like a meeting's (transcript + audio) plus a frame scrubber (`GET /api/parley/captures/{id}/frames`). |

A card is not a message: it is never unread, never pushes, never enters
the Activity pane, is not searched, and is not part of what the model
sees. Deleting the chat deletes its cards.

## When a card is created, and when one is reused

For a document shown in a chat:

- The chat already has a card for that document **and the user has not
  sent a message in that chat since that card** → the same card is
  updated in place (title, format). It does not move.
- Otherwise a new card is created at the moment of showing. The earlier
  card stays where it was, as it was.

So showing a document five times while the agent works on it is one
card; the same document coming up again later in the conversation is a
second card further down. Any user message counts: typed on any device,
dictated, a voice turn, or the turn the meeting pipeline sends when a
recording ends.

A re-delivered `doc_show` (same `displayed_at`, or an older one) never
makes a card.

## Meetings

- Exactly **one card per meeting**, in its linked chat, created when the
  recording starts (the recorder is confirmed running), at the time the
  meeting began, `live: true`.
- Every transcript push for that meeting updates that card — whatever
  the user has said in between. When the meeting finishes it gets its
  final title and `live: false`.
- Re-linking the meeting to another chat moves the card there (same id,
  same time).
- Discarding the meeting, a recording that failed with no audio, or
  removing its chat link withdraws the card; restoring brings the same
  card back. Purging the meeting forgets it.
- A meeting with no linked chat has no card.
- Meetings recorded before cards existed have none. They get one only
  when a chat is linked to them, or through the explicit backfill, never
  run automatically: `node scripts/backfill-artifact-cards.mjs` (a dry
  run; `--apply` to write, `--since <date>`, `--limit N`). It asks the
  running proxy (`POST /api/parley/captures/backfill-artifacts`, local
  callers only), creates a card only for a finished meeting that has a
  chat and a transcript and no card yet, and can be run again safely.

## Live updates

Nothing needs to be refetched to draw or update a card.

**`doc_show`** carries the card of the showing:

```json
{
  "type": "doc_show",
  "chat_id": "a47e0c11-0000-4000-8000-artifactrows",
  "title": "Q3 plan",
  "content": "# Q3",
  "format": "markdown",
  "path": "/w/q3-plan.md",
  "doc_id": "9c1f02ab",
  "displayed_at": 1797000010000,
  "artifact_id": "art_5b0c7e19a4d2f381",
  "artifact_new": true
}
```

- `artifact_new: true` → insert a card with `parley_id = artifact_id` at
  `displayed_at`, built from this envelope's own fields.
- `artifact_new: false` → update the card with that id if you have it
  (title, format, `live`). If you do not have it, it is further up the
  transcript than you have loaded; do nothing.
- Neither field present → the agent keeps no cards (older plugin, or a
  backend without them); behave as before.

Meeting pushes also carry `source: "capture"`, `capture_id`, `live`
(boolean) and `started_at` (ms) — place a meeting card at `started_at`.

**`capture_changed` with `kind: "artifact"`** reports a meeting's card
when there is no `doc_show` to carry it — above all at the start of a
recording:

```json
{
  "type": "capture_changed",
  "kind": "artifact",
  "chat_id": "a47e0c11-0000-4000-8000-artifactrows",
  "artifact_id": "art_91d4c0aa37be6f02",
  "artifact_cause": "created",
  "capture": {
    "id": "cap_1797000000000_a1b2c3",
    "title": "Pricing review",
    "linked_chat": "a47e0c11-0000-4000-8000-artifactrows",
    "status": "recording",
    "started_at": 1797000000000,
    "artifact_id": "art_91d4c0aa37be6f02"
  }
}
```

| `artifact_cause` | Do |
|---|---|
| `created` | Insert the card in `chat_id` at `capture.started_at`, live while `capture.status` is `recording` or `transcribing`. |
| `updated` | Refresh title / live from `capture`. |
| `moved` | Remove it from `previous_chat_id`, insert it in `chat_id`. |
| `removed` | Remove the card from `chat_id`. |
| `restored` | Insert it again in `chat_id`. |

`chat_id` is always the chat the card is in (for `removed`: was in). The
other `capture_changed` kinds are unchanged and do not carry the card.

## Jumping back from a document

"Show in chat" needs a chat and a card id; then
`GET /api/parley/sessions/{chat}/messages?around={artifact_id}` returns
the window around the card (`targetFound: false` if it is gone).

| Where | Fields |
|---|---|
| `GET /api/parley/docs/shelf` — each entry of `docs` and `closed` | `artifactId`, `artifactChatId` |
| `GET /api/parley/docs/{id}` | `artifact_id`, `artifact_chat_id` |
| `GET /api/parley/captures`, `GET /api/parley/captures/{id}` | `artifact_id` (the chat is `linked_chat`) |

Each is the document's **most recent** card, read from the message store
at request time, and absent when the document has no card. When the
store cannot be asked the shelf and the cached doc fall back to the last
id they were told.

## Order within a turn

A card sits after the user message and the tool call that caused it and
before the reply that follows. Do not re-sort by `timestamp` alone: rows
share seconds; keep the order the API returns.

## A client that does not know cards

The row is an ordinary `notification` row with markdown text. The web
client before cards renders it as a small system line labelled
"artifact" with the title in bold. It does not open anything.

## Agent side (for backend authors)

Optional route family `artifacts` on the upstream agent
(`proxy/parley/contract/routes.ts`); without it there are simply no
cards. All three are called by the proxy only.

| Route | Body | Answer |
|---|---|---|
| `POST /v1/artifacts/show` | `{chat_id, doc_id, title, format?, path?, source?, capture_id?, live?, displayed_at?, started_at?}` (times in ms) | `{artifact_id, created, cause, chat_id}` |
| `POST /v1/artifacts/capture` | `{capture_id, chat_id\|null, present, create?, purge?, title?, live?, doc_id?, path?, format?, started_at?, capture_kind?, duration_ms?, video?}` | `{artifact_id, cause, chat_id, previous_chat_id?}` |
| `POST /v1/artifacts/lookup` | `{doc_ids?: [], capture_ids?: []}` | `{docs: {id: {artifact_id, chat_id, created_at}}, captures: {…}}` |

`capture_kind` / `duration_ms` / `video` (live calls only) are stored
with the card and returned on the row's `artifact`; a backend that
ignores them shows the call as a meeting card.

A live call's spoken lines are a different thing — not cards but rows of
their own (`kind`/`origin` `live`), appended through the optional
`POST /v1/live-rows` (ABSTRACT_AGENT_PROTOCOL §live-rows).

The hermes plugin stores the card as a `msg_links` row (role
`notification`, kind `artifact`, status `final`, no `agent_row_id`) plus
a record in the `artifacts` table of `parley.db`. It never writes
hermes' own `state.db`, and a card is never sent as a `notification`
envelope. The Claude Code backend has no message store of its own for
this and keeps no cards.
