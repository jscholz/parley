# Abstract Agent Protocol

This document defines the contract that any agent backend must satisfy
to plug into parley. Parley (the PWA + proxy + audio bridge) is
agent-agnostic; it talks to a single endpoint:

    POST /v1/responses

Implementers include:

- **hermes-agent** — the reference implementation
  (`gateway/platforms/api_server.py:_handle_responses`).
- **openclaw** — historic, may return after a stability pass.
- **Third-party backends** — implementers reading only this document.

The protocol is OpenAI-compatible (a strict subset of the OpenAI
Responses API) so existing tooling slots in without translation. There
is **no mention** of WebRTC, Deepgram, parley UX behavior, or
microphone audio in this contract. Agents are pure text-in / text-out.

---

## Endpoint

```
POST /v1/responses
Content-Type: application/json
Authorization: Bearer <token>     (optional)
```

### Request body

| Field                    | Type             | Required | Description |
| ------------------------ | ---------------- | -------- | ----------- |
| `input`                  | `string \| array` | yes     | The user message. String for one-shot; array of `{role, content}` objects for explicit prompting. Parley sends a string. |
| `conversation`           | `string`         | no       | Stable session key. The backend MUST honor this as a chaining identifier — repeated calls with the same `conversation` continue the same logical thread, with prior turns visible to the agent. Parley uses `parley-<slug>` names (e.g. `parley-example-2026-04-26`). |
| `stream`                 | `boolean`        | no       | Default `false`. When `true`, the response is an SSE stream (see below). When `false`, the response is a single JSON object. Parley sends `true` for live conversation. |
| `previous_response_id`   | `string`         | no       | Alternative chaining mechanism — pass the `id` of the previous response. **Mutually exclusive with `conversation`.** |
| `instructions`           | `string`         | no       | System-prompt override for this turn. Parley does not currently send this. |
| `attachments`            | `array`          | no       | Optional inline attachments. **Backends that don't support attachments MUST return a 400 with a clear error message rather than silently dropping them.** Parley sends image / file attachments here when present. |
| `store`                  | `boolean`        | no       | Default `true`. When `true`, the backend persists the response for later GET / chaining. Backends that don't persist responses can ignore this. |
| `metadata`               | `object`         | no       | String-valued Parley extensions, safe for any Responses server to store and ignore: `user_message_id` (the client's id for the user row, for dedup), `voice: "true"` (dictated; the backend may tag it for charitable reading), `origin` (who put the turn when the user did not type or dictate it: `parley` = Parley's own instruction, e.g. the meeting hand-off; `live_ask` = a live call asking the agent, text = the call's digest + the request). A backend that keeps `origin` returns it on the turn's `user_message` envelope and its items row, so clients can show the turn as what it is (a quiet note / one "asked during the call" line) instead of the user's bubble. |

### Response — non-streaming (`stream: false`)

```json
{
  "id": "resp_<24 hex chars>",
  "object": "response",
  "status": "completed",
  "created_at": 1777203774,
  "model": "<implementation-defined>",
  "output": [
    {
      "type": "message",
      "role": "assistant",
      "content": [
        { "type": "output_text", "text": "Hello, world!" }
      ]
    }
  ],
  "usage": {
    "input_tokens": 14587,
    "output_tokens": 5,
    "total_tokens": 14592
  }
}
```

The shape is OpenAI Responses API compatible. Tool-call items
(`{type: "function_call", ...}`) MAY appear in `output` for backends
that support tool use; parley renders them but does not require them.

### Response — streaming (`stream: true`)

`Content-Type: text/event-stream`. Frames follow the SSE convention:

```
event: <event-name>
data: <single-line JSON>

event: <event-name>
data: <single-line JSON>
```

#### Required events

| Event                        | When                        | Notes |
| ---------------------------- | --------------------------- | ----- |
| `response.output_text.delta` | Each text chunk             | `{type, item_id, output_index, content_index, delta, logprobs?}` — parley concatenates `delta`s into the visible reply. |
| `response.completed`         | Terminal event              | `{type, response: <full envelope as in non-streaming response>}`. **Backends MUST emit this exactly once at end-of-stream.** Parley / the audio bridge use it to end the assistant streaming bubble; absence yields a permanent thinking-cursor. |

#### Optional events

OpenAI-compatible backends may also emit `response.created`,
`response.in_progress`, `response.output_item.added`,
`response.output_text.done`, `response.output_item.done`, and the
function-call equivalents. Parley is tolerant of additional event
types and ignores any it doesn't render.

---

## Conversation chaining

A `conversation` name (e.g. `parley-example-2026-04-26`) is a stable
identifier for a multi-turn thread. The backend SHOULD:

1. On the first POST with a given `conversation`, treat it as a fresh
   thread.
2. Persist the response under that conversation.
3. On subsequent POSTs with the same `conversation`, prepend the prior
   thread's history to the LLM context.

`previous_response_id` is an alternative for stateless callers; pass
the `id` returned by the previous turn. The two mechanisms are
mutually exclusive — backends MUST return a 400 if both are supplied.

---

## Auth

A `Bearer <token>` header is optional; backends MAY require it.
Parley injects the configured token from its proxy when one is set.
The bridge does not authenticate to the agent directly — it goes
through the proxy and the proxy adds the token.

The hermes plugin requires it on every route except the liveness probe
`GET /health` (since 2026-12-31: push, unread, pins, activity, questions
and transcript-ops were "loopback-only + unauthenticated" until a
tokenless test posted real alerts through `POST /v1/push/system`).
Anything else that calls the plugin directly — the box's backup and
memory checks — sends `PARLEY_PLATFORM_TOKEN`.

---

## Conversation lifecycle endpoints

The following endpoints exist alongside `POST /v1/responses` so a
parley deployment can populate its drawer (chat list), replay
transcripts on resume, and delete chats. Backends that don't
implement them MUST return `404` consistently — parley degrades
gracefully (drawer becomes IDB-cached only, deletes become local-
only). Backends that implement them MUST cascade through any
ancillary stores they own (hindsight memory, transcript jsonl,
search index) so a delete is durable across the whole agent.

The shape mirrors a subset of the OpenAI Conversations API. Field
names are normative; parley parses them by name.

### `GET /v1/conversations`

Returns the agent's list of conversations sorted most-recent-first.

**Query parameters:**

| Field   | Type    | Required | Description |
| ------- | ------- | -------- | ----------- |
| `limit` | integer | no       | 1..200, default 50. |

**Response (200):**

```json
{
  "object": "list",
  "data": [
    {
      "id": "<opaque conversation id>",
      "object": "conversation",
      "created_at": 1777203774,
      "metadata": {
        "title": "Trip planning",
        "message_count": 14,
        "last_active_at": 1777290174,
        "first_user_message": "let's plan the trip..."
      }
    }
  ]
}
```

**Field semantics in `metadata`:**

- `title` — human-readable label. Empty string is allowed; parley
  falls back to `first_user_message` for display.
- `message_count` — visible message count (excluding internal context-
  compaction rows). Zero for empty conversations.
- `last_active_at` — UNIX seconds of the most recent message. Drives
  the drawer sort order.
- `first_user_message` — first user-role message text, truncated to
  ≤ 80 chars. Optional. Parley uses this when `title` is empty.

`id` is opaque to parley; the backend MAY use the same value as the
`conversation` parameter passed to `POST /v1/responses`, or it MAY
mint distinct ids. Parley stores this verbatim for use on
subsequent `/v1/conversations/{id}/items` and `DELETE` calls.

`object: "conversation"` is informational; parley doesn't validate
the field but it SHOULD be present for OpenAI compatibility.

### `GET /v1/conversations/{id}/items`

Returns the message transcript for a conversation, oldest-first. Used
on resume to repaint the chat surface from server state.

**Path parameter:**

- `id` — the conversation id (URL-encoded if it contains special chars).

**Query parameters:**

| Field      | Type    | Required | Description |
| ---------- | ------- | -------- | ----------- |
| `limit`    | integer | no       | 1..500, default 200. |
| `before`   | string  | no       | Cursor for pagination — return items strictly before this id. Used by load-earlier on long transcripts. |

**Response (200):**

```json
{
  "object": "list",
  "data": [
    {
      "id": "msg_<opaque>",
      "object": "message",
      "role": "user" | "assistant" | "system",
      "content": "...",
      "created_at": 1777203774
    }
  ],
  "first_id": "msg_<opaque>",
  "has_more": false
}
```

`turn_active` (bool, optional) — whether the agent is working on this
conversation **right now**. Authoritative: parley shows an in-flight
indicator ("Thinking", streaming dots, a progress line) only while this
is true, and clears it the moment a fetch says false — history alone
(an unanswered user row, an unfinished tool row) never implies activity.
Backends that track turns SHOULD send it on every items page; `inflight`
envelopes SHOULD be empty whenever it is false.

`first_id` is the id of the oldest item in `data` (used for the next
`?before=` cursor). `has_more` is true when older items exist.

`content` is plain string for the simple case. The OpenAI Responses
API also supports a structured `content: [{type, text}]` shape; parley
accepts both — backends MAY emit either. For tool-call items the
content shape follows the same structure as the `output` array in
`response.completed` (see `POST /v1/responses` above).

Backends that compress or fork conversations (e.g. context-window
rotation) MUST traverse the fork chain server-side and return the
flattened, replayable transcript here. Parley does not walk forks.

**404** — unknown conversation id.

### `DELETE /v1/conversations/{id}`

Hard-delete a conversation and all data the agent stores against it.

**Required cascade:** the backend MUST delete:

1. The conversation row + transcript items.
2. Any external memory the agent has retained from this conversation
   (e.g. embeddings in a vector store, summarization caches).
3. Any filesystem artifacts (jsonl transcripts, etc.) keyed by this
   conversation id.

This is non-negotiable for privacy: parley exposes "Delete chat"
as a user-facing affordance and the user reasonably expects the
agent to forget. A delete that leaves memory traces is a privacy bug.

**Response (200):**

```json
{ "ok": true }
```

**Error responses:**

- `404` — unknown conversation id.
- `500` — partial failure (some cascade steps succeeded, some didn't).
  The response body SHOULD include an `error.message` describing
  which steps failed. Parley treats 500 as "do not remove the
  drawer entry" so the user can retry.

---

## Optional search extension — `GET /v1/conversations/search`

Cross-conversation search behind the PWA's cmd+K palette and the
drawer's filter box. Backends that don't implement it return `404`;
parley then falls back to filtering the cached session list
client-side and leaves the Messages section empty.

**Request:** `GET /v1/conversations/search?q=<text>&limit=<1..50>`

**Response (200):**

```json
{
  "sessions": [
    {
      "id": "parley:709f…",
      "source": "parley",
      "title": "Fix Q7 investor calendar cron",
      "snippet": "please look at the calendar sync",
      "messageCount": 12,
      "lastMessageAt": 1757650000.0,
      "match": "title",
      "highlights": [[0, 3], [25, 29]]
    }
  ],
  "hits": [
    {
      "session_id": "parley:2ae9…",
      "message_id": 48211,
      "role": "user",
      "snippet": "…the cron job that failed again…",
      "highlights": [[4, 8]],
      "timestamp": 1757640000.0,
      "session_title": "Daily recap",
      "session_source": "parley",
      "more_in_session": 2
    }
  ]
}
```

**Semantics the client relies on:**

- `sessions[]` are conversations whose **visible name** matched
  (`match: "title"` — the same string `GET /v1/conversations` would
  show as the row label, user rename applied) or whose id contains the
  query (`match: "id"`). A conversation is NOT a session hit merely
  because one of its messages matched; that is what `hits[]` is for.
  Order most-recent-first.
- `hits[]` are individual messages whose **conversational text**
  contains every query term. `snippet` is plain text (no markup);
  `highlights` are `[start, end)` code-unit ranges into it. Tool-call
  payloads, tool results and backend-synthesised system envelopes
  must not surface as hits. `session_id` MUST be a conversation id
  the client can open (`GET /v1/conversations/{id}/items`), never an
  internal sub-session. Backends MAY cap hits per conversation and
  report the remainder on that conversation's first hit as
  `more_in_session`.
- `match`, `highlights` and `more_in_session` are optional for older
  backends; the client then treats every session as a title match and
  marks query terms itself.
- How a backend finds matches (full-text index, trigram, LIKE) is not
  part of the contract. The client only paints what it is told.

**Error responses:** `404` — not implemented. `500` with
`{ "sessions": [], "hits": [], "error": "…" }` — index unavailable;
the client shows the error beside the Messages heading and keeps its
client-side session matches.

---

## Optional gateway extension — `/v1/gateway/*`

A second contract layered on top of the channel contract above.
Implementing it makes an agent a "gateway" — its state spans
multiple platforms and parley should surface them in a single
drawer with per-row source badges.

The extension is **strictly optional**. Single-channel agents leave
it unimplemented; parley probes, gets 404, and falls back to
`GET /v1/conversations` with `source: "parley"` stamped on each
row. Other failure codes propagate (transient outages must not
silently degrade the drawer to channel-only).

The namespace prefix `/v1/gateway/*` is reserved for this contract
so future gateway-shaped capabilities (e.g. `GET /v1/gateway/sources`,
cross-source delete) have a documented home and don't scatter as
optional flags on the channel endpoints. Parley squats on the
prefix; OAI doesn't use it.

### `GET /v1/gateway/conversations`

Cross-platform drawer list. Same OAI row shape as
`GET /v1/conversations`, plus `metadata.source` and
`metadata.chat_type`:

```json
{
  "object": "list",
  "data": [
    {
      "id": "telegram:1000000001",
      "object": "conversation",
      "created_at": 1777290174,
      "metadata": {
        "title": "Trip planning",
        "message_count": 14,
        "last_active_at": 1777290174,
        "first_user_message": "let's plan the trip...",
        "source": "telegram",
        "chat_type": "dm",
        "native_chat_id": "1000000001"
      }
    }
  ]
}
```

**Required `metadata` fields:** `source` (lowercase string —
`parley`, `telegram`, `slack`, `whatsapp`, etc.), `chat_type`
(`dm`, `group`, agent-defined). All other fields match
`/v1/conversations`.

**Query params:** `limit` (1..200, default 50). Most-recent-first
ordering required.

**Cross-platform send is NOT part of this extension.** Parley's
composer goes read-only when `source !== 'parley'`. Agents that
want bidirectional cross-platform messaging would extend further
(future: `POST /v1/gateway/responses?source=...`).

#### Multi-identity rule for `id` (CRITICAL for plugin authors)

`ConversationSummary.id` is **globally unique** — that's the contract
parley consumes. The drawer keys per-row state on it, click
handling assumes one LI per `id`, and resume/delete URLs route by it.

When a backend natively keys sessions on a compound `(source,
native_chat_id)` (multi-channel gateways: hermes, openclaw, anything
that aggregates Slack + Telegram + WhatsApp + … under one agent),
**plugins MUST encode the compound into the contract's `id`**.
Convention:

```
id = "${source}:${native_chat_id}"
```

Surface the platform-native identifier separately as
`metadata.native_chat_id` so clients that need to display or
correlate it (badges, debug overlays) still have access. Per-chat
URL handlers (`/v1/conversations/{id}/items`, DELETE, send dispatch)
decode the prefix server-side to disambiguate source.

**Why this matters:** when the same `native_chat_id` appears under
two sources (e.g. a parley test session whose chat_id happens to
collide with a WhatsApp `@lid`), exposing `id := native_chat_id`
silently violates uniqueness. The drawer renders two LIs sharing
`data-chat-id`, click activates both, and history fetch — having
nothing else to disambiguate by — picks one source arbitrarily and
returns the wrong session's content. Single-platform backends
(stub, openai-compat third-parties) where source is constant get
the same encoding for free; the prefix is a no-op disambiguator.

The reference plugin (`backends/hermes/plugin/__init__.py`,
`_format_gateway_id` / `_parse_gateway_id`) shows the pattern.
Frontend treats `id` as opaque, so plugins can change the encoding
later (e.g. introduce a separator escape) without a frontend change.

---

## Optional settings extension — `/v1/settings/*`

Lets the agent declare its own user-facing knobs and have parley
render them generically in the Settings panel. Replaces the
pre-refactor pattern of hardcoding agent-owned options (e.g. the
model picker) into the PWA — which made every cross-agent setting
a frontend change.

The extension is **strictly optional**. Agents that don't expose
settings return 404 on the schema endpoint; the PWA hides the
"Agent" settings group. Single-purpose agents (the in-tree stub)
typically leave it unimplemented or return an empty list.

Settings owned by the PWA itself (theme, hotkeys, mic device, TTS
voice) stay in the local UI and are NOT part of this contract —
the schema is for **agent-owned** settings only.

### `GET /v1/settings/schema`

Lists the settings the agent supports. The PWA fetches this when
the Settings panel opens (and on close, to surface drift caused
by other clients changing the same agent state).

**Response (200):**

```json
{
  "object": "list",
  "data": [
    {
      "id": "model",
      "label": "Model",
      "description": "LLM used for replies",
      "category": "Agent",
      "type": "enum",
      "value": "anthropic/claude-opus-4-6",
      "options": [
        { "value": "anthropic/claude-opus-4-6", "label": "Claude Opus 4.6" },
        { "value": "google/gemini-3-flash-preview", "label": "Gemini 3 Flash" }
      ]
    }
  ]
}
```

**Setting fields:**

- `id` (string, required) — opaque identifier, also the URL fragment
  on the write endpoint. `[a-z0-9_]+` recommended.
- `label` (string, required) — short user-facing label (`"Model"`).
- `description` (string, optional) — hint text rendered next to /
  beneath the input.
- `category` (string, optional) — group key for the UI. Defaults to
  `"Agent"`. Same string across multiple settings groups them. The
  value is free-form — an agent that owns a distinct subsystem can
  name a section for it (e.g. `"Memory"`) and the PWA renders that
  section from the schema alone. `"Tasks"` rows render at the top of
  the scheduled-jobs section (e.g. the jobs' default model, which a
  run `diagnosis.fix.setting_key` can point at).
- `type` (string, required) — one of:
  - `enum` — dropdown. `options[]` required.
  - `slider` — numeric range. `min`, `max`, `step` required.
  - `toggle` — boolean.
  - `text` — free-form string.
  - `string-list` — list of free-form strings (chip UI). The PWA
    POSTs the entire updated list on each add/remove.
- `value` — current value. Type matches `type`: string for
  `enum`/`text`, number for `slider`, boolean for `toggle`,
  `string[]` for `string-list`.
- `options[]` (enum only, required) — `{value, label, description?}`.
- `min`, `max`, `step` (slider only, required).
- `placeholder` (text/string-list only, optional) — hint text in
  the input box.
- `group` (string, optional) — sub-heading WITHIN a category, for
  agents that declare enough settings in one category to want them
  clustered. The client renders it as a heading above the first
  setting carrying that value; settings without one sit above the
  first group.
- `advanced` (boolean, optional, default `false`) — a power-user knob.
  Parley hides it unless the user turns on Settings › Advanced mode and
  shows "N more in Advanced mode" in the section. The agent owns this
  classification; Parley never decides which agent settings are advanced.
  The tier of a whole section follows from its rows: a section in which
  every row (built-in or agent-published) is advanced is hidden in basic
  mode together with its nav entry, and one basic row from the agent
  brings it back — so a fork changes what basic mode shows by setting
  this flag, not by editing the client.
- `readonly` (boolean, optional, default `false`) — the setting is
  reportable but not writable. The client renders it as a value line
  (label + current value) instead of an input, whatever `type` says,
  and never POSTs it; the agent SHOULD still reject a write to it
  with a `400`. Use it for state the agent derives or forwards from
  elsewhere rather than accepts edits on (a computed status line, a
  value that follows some other setting).

**Response (404):** Agent doesn't implement the extension. Parley
hides the "Agent" settings group entirely.

### `POST /v1/settings/{id}`

Update one setting. Body is `{"value": <new>}` matching the
declared `type`.

**Request:**

```json
{ "value": "anthropic/claude-opus-4-6" }
```

**Response (200):** the updated `SettingDef` (same shape as one
entry in `GET /v1/settings/schema`'s `data[]`). Returning the full
def lets the agent surface side-effects — e.g. setting a model that
caps `max_tokens` lower than its current value can return a
secondary `max_tokens` setting in a follow-up panel refresh.

**Refusals:** `400` for a value the setting does not accept; `403` when
the agent's configuration cannot be written from here (managed install,
read-only file) and `409` when its config backend has the key locked —
both with `{"error": {"message": …}}`, which the client shows as is.

```json
{
  "id": "model",
  "label": "Model",
  "type": "enum",
  "value": "anthropic/claude-opus-4-6",
  "options": [...]
}
```

**Error responses:**

- `400` — value doesn't match the declared `type` (e.g. string sent
  to a slider, value not in `options[]` for an enum).
- `404` — unknown setting id.
- `500` — server-side failure applying the change. The PWA reverts
  the optimistic UI state and surfaces the error.

**Idempotency:** same value re-submitted is a no-op (still 200).

**Validation is the agent's job.** The proxy forwards verbatim; if
the agent doesn't validate, malformed values land in agent state.

---

## Optional scheduled-jobs extension — `/v1/jobs/*`

Lets an agent that runs scheduled work (cron-style jobs, reminders,
recurring syncs) expose those jobs so parley can render a **Cron**
section in Settings: what is scheduled, when it last ran and how it
went, where it reports to, which model it uses, plus pause/resume, a
manual run, and a redirect of its delivery target. The agent owns the
job list, the option catalogs AND validation; parley is a thin
renderer and never encodes agent-specific concepts (hermes' cron store
is one implementation; a reminders service is another).

Strictly optional: agents without a scheduler return 404 on
`GET /v1/jobs` and parley shows "This agent does not expose scheduled
jobs." in the Cron section.

### `GET /v1/jobs`

**Response (200):**

```json
{
  "object": "list",
  "data": [
    {
      "id": "c06b4603e054",
      "name": "Press radar — daily briefing",
      "schedule": "45 3 * * *",
      "enabled": true,
      "state": "scheduled",
      "next_run_at": "2026-09-06T03:45:00+01:00",
      "last_run_at": "2026-09-05T03:45:12+01:00",
      "last_status": "ok",
      "last_error": null,
      "prompt": "Collect overnight press mentions…",
      "deliver": "parley:c31cd523-15fa-4758-822b-c1159b595b1c",
      "model": "",
      "provider": "",
      "skills": ["gog"],
      "origin": { "platform": "parley", "chat_id": "e50f5646-…", "label": "parley:e50f5646" }
    }
  ],
  "options": {
    "deliver": [
      { "value": "origin", "label": "Origin chat (where the job was created)", "group": "Routing" },
      { "value": "local",  "label": "Save only — no delivery", "group": "Routing" },
      { "value": "parley:c31cd523-…", "label": "Press radar", "group": "Parley chats" }
    ],
    "model": [
      { "value": "", "label": "Follow default (gpt-6-astra via openai-codex)", "group": "Default" },
      { "value": "gpt-5.6-sol", "label": "GPT-5.6 Sol", "group": "OpenAI Codex" }
    ]
  },
  "default_model": "gpt-6-astra via openai-codex"
}
```

**Job fields:**

- `id` (string, required) — opaque, `[A-Za-z0-9_-]{1,64}`; the URL
  fragment on the write endpoints.
- `name`, `schedule` (strings) — display only. `schedule` is whatever
  the agent shows its users (cron expression, "every 2h", …).
- `enabled` (bool) and `state` (string) — `state` is free-form but the
  UI recognises `scheduled`, `paused`, `running`, `error`, `done`.
- `next_run_at`, `last_run_at` (ISO-8601 or null); `last_status`,
  `last_error` (strings or null). A non-null `last_error` renders as a
  red line under the job.
- `prompt` (string) — what the job does; the agent may truncate.
- `deliver` (string) — where results go. Must be one of the
  `options.deliver[].value`s, or an agent-accepted target the agent
  ALSO lists (agents should always include a job's current value so
  the picker can show the truth).
- `model` (string) — `""` when the job follows the agent's default;
  otherwise a pinned model id present in `options.model`.
- `origin` (object or null) — `{platform, chat_id, label}` of the chat
  the job was created from. When `platform` is `"parley"` the UI
  deep-links to it (`?chat=<chat_id>`), likewise for a `deliver` value
  of the form `parley:<chat_id>`.

`options.deliver` / `options.model` follow the settings-extension
option shape (`value`, `label`, optional `group` → `<optgroup>`).

### `POST /v1/jobs/{id}`

Body: any subset of `{ "enabled": bool, "deliver": string, "model": string }`
(`"model": ""` clears a pin). Returns the updated job object (200).
`404` when the id is unknown; `400` with `{"error":{"type":
"invalid_request_error","message":…}}` when the agent rejects a value
— parley reverts the control and shows the message.

### `POST /v1/jobs/model`

"Model for all jobs" — repoints EVERY scheduled job at one model in a
single action, instead of the caller clicking through each job's `model`
picker one at a time. Body: `{ "model": string }`, using the same picker
values as a per-job `model` (one of `options.model[].value` from `GET
/v1/jobs`, or `""` for "follow the agent default").

The agent MUST resolve the value through the identical catalog/validation
path a per-job pin uses — the two pickers show the same options, so they
must accept the same values. A successful call:

1. clears every job's per-job `model`/`provider` pin, so no job is left
   behind on its old model;
2. persists the new value as the agent's own default for jobs that don't
   pin (an unpinned job's fire-time model), so every job — pinned or not —
   now runs the chosen model; `""` means "go back to whatever the agent's
   general default is" and clears that stored default too.

**Response (200):** the SAME shape as `GET /v1/jobs` (`object`, `data`,
`options`, `default_model`), reflecting every job's now-cleared pin and the
new default — parley re-renders the whole Cron section from this one
response rather than re-deriving what changed from the request it just
sent.

**Error responses:**

- `400` — the value isn't recognised (not `""` and not one of
  `options.model[].value`), or the field is missing/not a string. The
  agent MUST reject this BEFORE writing anything — this is bulk-scale, so
  a value that doesn't resolve must never leave the store half-changed.
- `404` — agent has no scheduler (same as `GET /v1/jobs`).
- `500` — a write partway through failed unexpectedly. Agents SHOULD make
  this explainable per their own store's semantics (e.g. hermes' reference
  implementation guarantees a failure never leaves a MIX of jobs already on
  the new model and jobs silently still pinned to the old one — see
  `parley_route_jobs.py`'s `apply_bulk_model_update` docstring for the
  exact ordering that gets it).

### `POST /v1/jobs/{id}/run`

Run the job **now**. Body may carry `{"note": "…"}` — a one-off addition
to the job's prompt for this run only (parley's "Run with note…"). Results
deliver through the agent's normal path. Returns the updated job (200)
with `last_run` set to the run just started, so the client can show
progress immediately. `409` when the job is already running; `503` when
the scheduler cannot fire it right now.

Every job in `GET /v1/jobs` may carry `last_run` (a **run view**, or
null). Run view:

```json
{
  "id": "faf73758…", "job_id": "0123456789ab",
  "status": "running",              // queued | running | succeeded | failed | unknown
  "source": "manual",               // manual | scheduled
  "note": "focus on Slack",         // the run's note, or null
  "model": "gpt-5.4-mini",
  "started_at": "2026-09-12T21:18:40+01:00", "finished_at": null,
  "duration_ms": 14000,             // live for active runs
  "error": null,
  "delivery": { "status": "pending", "error": null },   // none | pending | delivering | delivered | failed
  "console": true,                  // whether …/console has anything to show
  "model_source": "observed",       // optional: observed | configured (see below)
  "models_tried": [                 // optional, failed runs: every model the run tried, in order
    { "model": "gpt-5.4-mini", "provider": "openai-codex", "outcome": "refused" }   // refused | no answer | sign-in failed | usage limit | failed
  ],
  "diagnosis": null                 // optional: why a failed run failed (below), or null
}
```

**`model` / `model_source`.** `observed` (failed runs the agent recorded):
the model the run first tried; `models_tried` shows every route it tried,
so a fallback shows. `configured`: the agent did not observe the run, so
`model` is the job's model as configured *now* — clients label it as the
current setting, never as a fact about the run.

**`diagnosis`** (optional, failed runs only). The agent's cause for a
failure, computed from its own evidence; null/absent means "show `error`
as it is" — a client never derives one itself, and an agent never invents
one the evidence does not support:

```json
{
  "code": "model_refused_fallback_unreachable",   // model_refused | provider_auth | rate_limited | fallback_unreachable | provider_unreachable | …
  "summary": "<Provider> no longer serves <model> on this account. The fallback model is not answering, so the run could not continue. Change the cron model.",
  "detail": "The fallback model <name> (<route>) did not answer.",   // or null
  "fix": { "label": "Change the cron model", "setting_key": "cron_model" },   // or {label, job_id}, or null
  "evidence": ["12:30:58 — <model> via <provider> at https://<host>: refused for this account (HTTP 400)"]
}
```

`fix.setting_key` names a `/v1/settings` row (focus it); `fix.job_id` names
the job whose own model to change. Codes are open-ended; render `summary`.
`evidence` lines are sentences the agent composes from what it recorded
(time, model, provider, route host, status) — never provider error text,
URLs with paths/queries, headers or content.

**Same cause across jobs.** `GET /v1/jobs` may carry `"failure_groups":
[{"id", "code" | null, "title", "summary", "detail", "fix", "evidence",
"count", "job_ids", "job_names", "since"}]` — jobs whose latest run failed
for the same diagnosis (or, undiagnosed, the same raw error), two or more
live (not paused/disabled) jobs per group; each member job carries `"failure_group": "<id>"`. Clients show
ONE notice per group and a short reference on the member rows. A group
disappears when its jobs succeed again; clients re-read `GET /v1/jobs`
after a run finishes.

### `GET /v1/jobs/{id}/runs/{run_id}`

One run view (200) or `404`.

### `GET /v1/jobs/{id}/runs/{run_id}/console?after=N`

The run's console: what the run did, as the agent recorded it — prompt,
tool calls, tool results, errors, final text. `{"lines": [{"id", "ts",
"kind", "text"}], "next_after": N, "done": bool}`; `kind` is one of
`prompt | user | assistant | tool_call | tool_result | error`. Pass the
previous `next_after` to receive only new lines; poll while `done` is
false. Ephemeral by design: the client renders and discards, the agent
serves from records it already keeps.

### Scheduled output

A `notification` with `kind: "cron"` may carry
`"job": {"job_id":"j1","task_name":"Morning brief","body":"First line\nSecond line"}`.
Use the same object on message and activity rows. Keep the original
`content` (activity `body`) for compatibility. Clients use the job name
and clean body when present. Legacy wrapper detection applies only to
output, never user messages.

### Push visibility

`POST /v1/push/visibility` takes `{"state":"visible","viewer_id":"v1","chat_id":"parley:c1"}`.
A tab or native view keeps one ID for its lifetime and refreshes every
eight seconds. A new chat replaces that viewer's previous lease.
`{"state":"hidden","viewer_id":"v1"}` releases it immediately, even
without a chat ID. Suppress push while any fresh lease covers the chat.
Reports without a viewer ID share one legacy slot.

### Stream envelope `job_run`

When it tracks runs, the agent pushes `{"type": "job_run", "chat_id",
"job_id", "job_name", "run": <run view>}` on the events stream whenever a
run's status or delivery status changes. `chat_id` is where the job
reports (or a placeholder when it reports nowhere parley can show) and is
not used for routing.

### `DELETE /v1/jobs/{id}`

Remove the job permanently. Returns `{"deleted": true, "id": …}` (200)
or `404`. Parley asks the user to confirm before calling this.

### `GET /v1/jobs/{id}/runs?limit=N`

Recent runs, newest first: `{"object":"list","data":[<run view>, …]}`.
Optional; parley tolerates 404.

Reference implementation: `backends/hermes/plugin/parley_route_jobs.py`
over hermes' `cron.jobs` store (the same store `hermes cron …` and the
hermes dashboard mutate). Proxy forwarders: `proxy/parley/jobs.ts`
(`/api/parley/jobs*`). Renderer: `src/tasksSettings.ts` (Settings › Tasks).

## Optional capability discovery — `GET /v1/capabilities`

Lets an upstream say which route families it implements, so the proxy
and the PWA gate features instead of discovering each one by 404 or 502.

```json
{ "object": "capabilities",
  "extensions": ["responses", "events", "liveness", "conversations", "search", "settings",
                 "jobs", "health", "integrations", "pins", "unread", "activity", "questions",
                 "user-settings", "push", "models", "upload", "capabilities"],
  "turn_lifecycle": true,
  "timestamp_units": "s",
  "agent": { "name": "hermes", "version": "0.21.6", "plugin_version": "0.4.0" } }
```

- `extensions` — route-family names from the contract summary below
  (`proxy/parley/contract/routes.ts`). The hermes plugin computes the list
  from the routes it actually registered.
- `turn_lifecycle` — the upstream emits `turn_start` / `turn_end`; the PWA
  stops inferring liveness from replies.
- `timestamp_units` — units of `created_at` / `timestamp` on items.

The proxy probes it once the upstream is ready (and on a 5-minute TTL)
and hands the answer to the PWA on `/config` as `agent.capabilities`.
`404` → `null`: everyone falls back to probing per feature, exactly as
before this endpoint existed. An upstream reachable only in-process (the
claude-code adapter) answers from a literal and has no HTTP extensions, so
the proxy answers `404 unsupported` for pins / unread / activity /
user-settings / push and the PWA hides those surfaces.

---

## Optional health extension — `/v1/health/*` (status + integrations)

Lets the agent expose ONE status surface that parley renders as
Settings › **Integrations**: the agent's integrations (MCP servers, chat
platforms, model providers, plugins holding credentials, user-made custom
ones) and its system health checks — each item's latest report, when it
ran, its worst status, and a "Test" / "Run now" button. The agent owns
the item list, the reports and how an item is probed; parley only
renders. Items that carry an `integration` block render as integration
cards; items without it are system checks.

Strictly optional: agents without it return 404 on `GET /v1/health` and
the section says so.

### `GET /v1/health`

```json
{ "object": "list", "data": [
  { "id": "hermes", "name": "hermes health", "worst": "FAIL",
    "last_run_at": "2026-09-05T07:11:34+00:00",
    "report": "🔴 hermes health — myhost — …\nFAIL hindsight_llm — …\nOK   gateway — …",
    "can_run": true, "counts": { "fail": 1, "warn": 2, "ok": 15 } }
] }
```

- `id` — `[a-z0-9_-]{1,32}`, the URL fragment on the run endpoint.
- `worst` — `OK` | `WARN` | `FAIL` | `CRASHED` | `UNKNOWN`.
- `report` — plain text; lines starting with `FAIL `, `WARN `, `OK ` are
  colour-coded by the UI, everything else renders verbatim.
- `can_run` — whether `POST …/run` is available for this check.

**Integration items** (2026-10-26) add an `integration` object:

```json
  { "id": "int-mcp-notion", "name": "notion", "worst": "UNKNOWN",
    "last_run_at": null, "report": "stdio · npx\ncredentials present (NOTION_API_KEY)\nnot tested yet",
    "can_run": true, "counts": { "fail": 0, "warn": 0, "ok": 0 },
    "integration": { "kind": "mcp", "provider": "notion", "connected": true,
                     "account": "alex@…", "docs_url": "https://…",
                     "description": "…", "setup_markdown": "…" } }
```

- `kind` — `mcp` | `platform` | `model-provider` | `plugin` | `custom` | `other`
  (parley shows it as a tag; unknown kinds render verbatim).
- `provider` — stable key (server / platform / provider slug / registry name).
- `connected` — `true` / `false` from configuration and credentials, or
  `null` when only a probe can tell (press Test).
- `account`, `docs_url`, `description`, `setup_markdown` — optional;
  `setup_markdown` is rendered under a "setup" disclosure (custom
  integrations' instructions).
- `worst` for an integration is its health: `OK` connected and probed,
  `WARN` connected but degraded / credential missing, `FAIL` probe failed
  or credential revoked, `UNKNOWN` never probed. `POST …/run` on an
  integration id probes it (connect + list tools for MCP, the registry's
  `status.command` for custom ones); `400` for items whose status comes
  from configuration only.
- Ids: `int-<kind>-<name>`, same charset as other checks. Nothing probes
  on `GET`; the agent caches probe results and re-probes on `run`.

### Connect / add flows (2026-10-26, phase 2)

Integration items may list `integration.actions`
(`[{id, label, flow, danger?}]`); `flow` is one of `oauth` (browser
sign-in), `run` (same as Test), `confirm`. Parley renders a button per
action and drives it through:

```
GET  /v1/health/catalog                    → { data: [CatalogEntry] }   addable integrations
POST /v1/health/catalog/{provider}/add     { env: {FIELD: value}, origin } → Flow (202)
POST /v1/health/{id}/actions/{action}      { origin } → Flow (202) | { item } for run-type (200)
GET  /v1/health/flows/{flow_id}            → Flow
POST /v1/health/flows/{flow_id}/cancel     → { ok, status }
GET  /v1/health/oauth/callback/{server}?code&state&error&iss → { ok, status, message }
```

`CatalogEntry`: `{provider, name, kind, description?, setup: oauth|api-key|url|none,
fields: [{id, label, secret, required}], installed, needs_install, docs_url?}`.
`fields` are collected by Parley and sent once in `add`; the agent writes
them into its own secret store and never echoes them back. `setup: url` is a
generic entry the agent fills from its non-secret fields (the hermes plugin's
`mcp-by-url`: `name` + `url` of any remote MCP server); Parley renders it like
any other entry.

`Flow`: `{flow_id, item_id, kind: oauth|install, status: starting|waiting|
done|error|cancelled, authorization_url?, error?, message?}`. For an
`oauth` flow Parley opens `authorization_url` away from the app (a popup on
the web) and polls `flows/{id}` every 2 s;
the provider redirects the browser to
`<origin>/api/parley/integrations/oauth/callback/<server>` on the proxy,
which forwards the query to the callback route above and renders a small
script-free "you can close this tab" page (no-referrer, not frameable; the
pane's poll wakes when the user returns to it). `origin` is derived by the
proxy from the request it received — its Host (https when it terminates TLS),
or X-Forwarded-Host/-Proto only from a loopback TLS front, with a browser
Origin required to match exactly or be in PARLEY_TRUSTED_ORIGINS — never
taken from the client; https only except a loopback host; the agent refuses
anything else (fallback: `PARLEY_PUBLIC_ORIGIN`). The callback completes only
a flow waiting for exactly that server, by the state the flow's OAuth client
minted, once, within 10 minutes. There is no browser-session binding (no
login on this deployment): the state stops forged, stale or replayed
callbacks, not someone who can already read the flow.

Per-item `actions` with `flow: confirm` (e.g. `remove`) answer
`{flow_id: null, kind: "confirm", status: "done", message}` directly.

Reference: `backends/hermes/plugin/parley_integration_flows.py` (the flow
document, routes' logic, actions) over `parley_integration_backends.py` (one
adapter per hermes line: 0.23 — `tools.mcp_dashboard_oauth`,
`hermes_cli.mcp_catalog`; 1.0 — `tools.mcp.auth.flows.DashboardOAuthFlow`
with hermes' own worker `tools.connectors.mcp_oauth.run_worker`,
`tools.connectors.mcp_ops`, no MCP catalog). Device-code OAuth and
api-key/instructions flows for non-MCP kinds are phase 3.

### `POST /v1/health/{id}/run`

Re-run the check synchronously (may take minutes) and return the fresh
check object. `400` when the check is read-only or timed out, `404` for
an unknown id.

Reference implementation: `backends/hermes/plugin/parley_route_health.py`
(system checks) + `parley_integrations.py` (integrations: hermes'
`mcp_servers`, `gateway_state.json` platforms, the provider catalog's auth
status, installed plugins' manifests + `auth.json`, and the custom registry
`$HERMES_HOME/integrations/<name>.yaml`). The health module
reads the digest state written by your OWN health-check scripts
(`<name>.last-run`, `<name>.report.txt` — an ops-repo concern outside this
contract; the reference deployment's live at `scripts/lib/health.sh` in a
private repo) and re-runs the configured scripts with `--no-alert`
(`PARLEY_HEALTH_STATE_DIR`, `PARLEY_HEALTH_RUNNERS`).

## Optional setup extension — `/v1/setup` (connect a chat model)

Lets a freshly installed agent be given a working chat model from Parley's
first-run wizard instead of a command line, and lets the connection be
changed or repaired later from Settings. The agent declares whether setup
is needed and the ways to connect; Parley renders that and knows nothing
about providers.

Strictly optional: an agent without it returns 404 on `GET /v1/setup` and
Parley behaves exactly as it does today (no wizard, no "Model connection"
row). Parley's own slots (speech keys, notifications) do not involve the
agent at all.

### `GET /v1/setup`

```json
{
  "needs_setup": true,
  "chat": { "status": "missing", "provider": "openai-api", "provider_label": "OpenAI", "model": "gpt-6-astra" },
  "options": [
    { "id": "openrouter", "group": "key", "label": "OpenRouter",
      "description": "One key, many models. The easiest way to start.",
      "kind": "api-key",
      "fields": [ { "name": "api_key", "label": "API key", "type": "secret", "required": true,
                    "placeholder": "sk-or-…", "help_url": "https://openrouter.ai/keys" } ],
      "default_model": "anthropic/claude-sonnet-5.5",
      "model_choices": ["anthropic/claude-sonnet-5.5", "openai/gpt-6-astra"] },
    { "id": "chatgpt", "group": "subscription", "label": "ChatGPT",
      "description": "Sign in with your ChatGPT plan. No key needed.",
      "kind": "device-code", "fields": [], "default_model": "gpt-6-astra" },
    { "id": "endpoint", "group": "self-hosted", "label": "Your own server",
      "description": "Any OpenAI-compatible endpoint.", "kind": "endpoint",
      "fields": [ { "name": "base_url", "label": "Server address", "type": "url", "required": true },
                  { "name": "api_key", "label": "API key", "type": "secret", "required": false },
                  { "name": "model", "label": "Model", "type": "text", "required": false } ] }
  ]
}
```

- `needs_setup` — true **only** when no chat model can answer. When in
  doubt the agent answers false: Parley opens its wizard on true, and the
  wizard must never appear on a working install.
- `chat.status` — `ready`, `missing`, or `error` (a credential exists but
  is unusable, e.g. out of credit; `detail` carries the provider's own
  words). `error` does not imply `needs_setup`. It describes the chat model
  itself: a credential for some unrelated provider does not make it `ready`.
- `chat.fallback` — optional `{provider, provider_label, model}`: the chat
  model is `missing` but a configured fallback route can answer now (a
  self-hosted server that responds, or a hosted provider with a usable
  credential). Then `needs_setup` is false. Without a working fallback, a
  `missing` chat model means `needs_setup` true.
- `?detail=1` asks for the slower, more thorough answer (the agent may
  only then check whether a present credential is exhausted). Parley sends
  it when the user opens the connection screen, never at page load.
- `options[].group` is `key`, `subscription` or `self-hosted`; `kind` is
  `api-key` or `endpoint` (a form built from `fields`) or `device-code`
  (no form: a code and a link). `fields[].type` is `secret`, `text` or
  `url`. `default_model` is what gets activated when the client sends no
  `model`; `model_choices` is an optional short list to offer.

### `POST /v1/setup/connect`

Body `{ "option_id": "openrouter", "values": { "api_key": "…" }, "model": "…"? }`.
Returns a **Flow** — the shape Parley already polls for integrations:

```json
{ "flow_id": "…", "kind": "device-code", "option_id": "chatgpt",
  "status": "waiting", "message": "Waiting for you to approve the sign-in…",
  "verification_url": "https://auth.openai.com/codex/device", "user_code": "AFFT-6CGBM",
  "expires_at": 1766147200.0, "created_at": 1766146300.0, "updated_at": 1766146302.5 }
```

`status` is `starting`, `waiting` (device-code: show `user_code` and
`verification_url`; the user approves on any device while the agent
polls), `verifying` (the agent is checking the credential with the
provider), then `done`, `error` (`error` = what to show, verbatim) or
`cancelled`. On `done` the agent has stored the credential **and** made
that provider/model the active chat model; `message` says what is
connected. A validation that cannot reach the provider must not block:
the agent stores the credential and says so in `message`.

A 4xx with `{ "error": { "message" } }` is a rejected request (unknown
option, missing required field). At most one connection attempt is live:
starting another ends the previous one.

### `GET /v1/setup/flows/{flow_id}` · `POST /v1/setup/flows/{flow_id}/cancel`

Poll (about every 2 s) and cancel. A cancelled device-code flow stops
waiting immediately. Unknown or expired id: 404 on GET, `{ "ok": true,
"status": "expired" }` on cancel. Flows expire 30 minutes after creation.

### `POST /v1/setup/probe` (optional)

Body `{ "option_id", "values" }` for an `endpoint` option → `{ "ok": bool,
"models": ["…"], "detail": "…" }` — what the user's server lists at
`GET <base_url>/models`, so the form can offer its models before
connecting. 404 → Parley shows a plain text field.

### Secrets

Write-only. A secret arrives in a POST body and is never returned by any
GET (not in a Flow, not in `/v1/setup`), never logged (not even
truncated) and never placed in a URL.

### Proxy surface

`GET /api/parley/setup/status[?detail=1]` returns one merged document:
the agent's `needs_setup`, `chat` and `options` (`source: "agent"`), plus
Parley's own speech part, built from the audio bridge's provider catalogue
(`GET /v1/providers`, `audio-bridge/catalogue.py`) by
`proxy/parley/speechCatalogue.ts`:

```
speech: {
  source: "bridge" | "fallback", detail?,
  slots: [ { id: "stt"|"tts"|"live", label,
             status: "ready"|"pending"|"missing"|"unavailable",
             provider?, provider_label?,            // what the audio service runs now
             pending?: { provider, provider_label }, // saved; starts at its next restart
             usage?,
             options: [ { id, label, description, kind: "api-key"|"endpoint",
                          fields, available, capabilities, configured,
                          state: "current"|"pending"|null, key_saved,
                          note?, caveats?, presets? } ] } ],
  restart_required }
```

Environment variable names never leave the server: in the bridge's
catalogue a field's `name` is the variable it fills and a slot has a
`select_env`; the browser gets neutral field names (`api_key`, `url`,
`model`, …) and the proxy maps them back. `source: "fallback"` means the
bridge did not answer and a built-in Deepgram entry is shown instead.
`POST /api/parley/setup/connect`, `/probe`, `GET /flows/{id}` and
`POST /flows/{id}/cancel` are pass-throughs.
`POST /api/parley/setup/speech` `{ slot, option_id, values }` chooses a
provider for one slot (never forwarded to the agent): validated against
the catalogue, the values and the slot's selector are written to the env
file the bridge loads at boot (0600), `PARLEY_AUDIO_RESTART_CMD` is run
when set, and the answer carries the new `speech` part plus
`state: "connected"|"saved"`, `restart_required`, `restart`, and
`verified` (false when the provider has no free key check). Empty
`values` re-uses a key that is already saved. With an upstream that
has no `/v1/setup`, the in-tree stub trial keeps its own options
(`source: "stub"`) and everything else reports `needs_setup: false`.

**Reference implementation.** The hermes plugin
(`backends/hermes/plugin/parley_setup.py`) drives hermes' public command
line — `hermes auth add <provider> --type api-key|oauth`, `hermes auth
list` — as a subprocess, checks a key with the provider's public
endpoint first (OpenRouter's reports remaining credit), and then writes
`model.provider` / `model.default` (`model.base_url` for an own server).

## Optional live-rows extension — `POST /v1/live-rows`

What the user and the speech model said during a live voice call
(docs/LIVE_VOICE.md §10) kept in the chat as Parley-owned rows. Called by
the proxy only (`proxy/parley/liveRows.ts`), from a live call's capture
(`POST /api/parley/captures/{id}/lines`) or the proxy route in front of it,
`POST /api/parley/sessions/{chat}/live-rows`.

```
POST /v1/live-rows
{ "chat_id": "parley:<uuid>",
  "rows": [ { "item_id": "item_7", "role": "user", "text": "What is on tomorrow?",
              "at": 1797000001200, "capture_id": "cap_1797000000000_abcdef", "interrupted": false } ] }
→ 200 { "rows": [ { "item_id": "item_7", "parley_id": "live_…", "created": true, "created_at": 1797000001.2 } ] }
```

- **Append-only, idempotent** on (`capture_id`, or the chat when absent;
  `item_id`, the Realtime item id, and `role`). Return the role alongside the id when available. A repeated row answers
  `created: false` with the existing row's id; the first copy stands.
- **Time-ordered**: each row is placed at `at` (epoch ms; a stamp in the
  future is pulled back to now) and served by every items read among the
  chat's other rows, with `kind: "live"` and `origin: "live"`.
- **Not turns.** The route starts no agent turn and emits no envelope;
  the rows are never in the agent's own conversation history, are never
  unread, and are never matched to the agent's own rows. **The agent does
  not see them** — what it learns of a call comes with each `ask_agent`
  request (a digest of the last lines, LIVE_VOICE.md §6).
- The proxy announces newly created rows on the stream as one
  `live_rows` envelope (`{chat_id, rows: [{parley_id, item_id, role,
  content, created_at, origin, kind, capture_id?, interrupted?}]}`).
- **`interrupted` is informational.** Hermes keeps it in the live row's
  JSON metadata and returns it on history reads. The call transcript
  marks a reply the user cut short with `_(cut off)_`.

**Sage 2.1 metadata.** A live line can include `live_ask` with
`version: 1`, `kind: "line"`, `live_call`, `generation`, `utterance_id`,
and optional `reply_id` or `validated`. A turn with origin `live_ask`
carries the same scope, kind `delegate` or `check`, `call_id`,
`user_message_id`, request, context, pictures and optional `command_id`,
`origin`, `voicedAnswer`, `sent_request` (the request exactly as sent) and,
on completions, `answered_ms`. Store the object as given: fields are
added without a version bump when an older reader cannot misread them. The Responses request encodes this object as
a JSON string in `metadata.live_ask`. Return the object on history rows
and envelopes for the user turn and assistant answer. Check replies are
silent for push and unread counts.

A separate `rows: [{completion: <live_ask>}]` POST on this route updates
that chat and user message's turn metadata with `answer` and an optional
`verdict` object with kind `confirmed` or `corrected` and a correction
for the latter. It returns empty rows. The proxy broadcasts `live_rows`
with `rows: []` and the same top-level `completion`. Repeated completions
create no rows. See [Live voice](LIVE_VOICE.md#7-transcripts).

`404` → a live call keeps no rows in the chat; its transcript, audio and
frames are still in the call's capture folder. The hermes plugin
implements it in `backends/hermes/plugin/parley_live_rows.py`
(`msg_links` rows, role user/assistant, kind + origin `live`, never
linked to a state.db row).

---

## Optional background extension — `background` envelope + `POST /v1/background/stop`

When the agent hands work to background sub-agents its turn ends, but work
goes on. An upstream that can see that work reports it per chat:

```json
{ "type": "background", "chat_id": "parley:<id>", "ts": 1767000000.0, "ttl_s": 45,
  "units": [ { "id": "deleg_1a2b3c4d", "kind": "delegation", "label": "Find primary evidence for the",
               "role": "leaf", "status": "running", "started_at": 1766999760.0, "age_s": 240.0, "idle_s": 1.2,
               "stoppable": true,
               "children": [ { "id": "deleg_1a2b3c4d:0", "label": "Find primary evidence for the home-office deduction",
                               "api_calls": 27, "tool": "web_search", "idle_s": 0.4 } ] } ] }
```

- Every envelope is the chat's **full** current state (idempotent, safe to
  replay); `units: []` clears it. `status` is `running`, `stalling`
  (no progress for a while; shown quiet) or `finalizing` (collecting
  results; not stoppable).
- **Live only.** It is never written to a replay ring (plugin or proxy): it
  is frequent and recoverable, and must not evict replies, turn brackets or
  pending questions. A client re-reads current state from the conversation
  list after every (re)connect, and ignores any replayed copy.
- The sender re-sends a chat's state at least every 20 s **while it has live
  units** (nothing is sent when nothing runs). A client drops the state
  `ttl_s` after it last heard one (a gateway restart empties the registry
  and sends nothing). `ts` (sender epoch seconds) is compared only with
  another `ts`: an envelope older than the one applied is ignored. A clear
  (`units: []`) is kept as a tombstone for `ttl_s`, so an older envelope, or
  a list response that was already in flight, cannot bring the work back.
- Elapsed time comes from `age_s` (the unit's age on the sender's clock when
  sent) plus the time since receipt — never `started_at` against the
  receiver's clock.
- Labels are short (the opening words of the hand-off's goal), never the
  prompt. `children` are the sub-agents; `tool` is present only while one
  runs a tool; `idle_s` is seconds since its last activity.
- Late joiners: the same `units` ride `metadata.background` on each
  `GET /v1/conversations` / `GET /v1/gateway/conversations` row (absent when
  idle), each with `age_s`; and `metadata.turn_active` says whether a turn is
  running in that chat now, so a client can clear a working mark whose
  `turn_end` it missed (only rows it lists count — a chat absent from a
  response is not evidence of anything; a working state known only from the
  list lapses about 16 s after the last row that confirmed it). The proxy passes both through (`background`,
  `turn_active`) on `GET /api/parley/sessions` rows.
- The work's end is not an envelope of its own: the unit leaves `units`,
  and the agent's own result turn (a stored "Background task finished"
  row, then an ordinary reply) follows.

`POST /v1/background/stop {"chat_id": "<id>"}` stops **all** background work
in that chat (the same as `/stop` with no turn running). `200 {ok, stopped,
units}`; `400` without a usable chat id; `404 {error: "nothing_running"}`; `503 {error: "ownership_unverified"}` when the upstream could not check which chat owns some running work (the stop is refused, never guessed);
`501` when the upstream cannot stop background work. Each stopped unit
returns through the agent's normal "interrupted" result turn. The proxy
route is `POST /api/parley/background/stop`.

---

## Contract summary (generated)

The single source of truth for the envelope types and the `/v1` route
families is `proxy/parley/contract/{envelopes,routes}.ts`. The proxy's
fan-out set, the PWA's subscription list and the hermes plugin's
`parley_envelopes.ENVELOPE_TYPES` are checked against it by
`proxy/parley/__tests__/contract-*.test.ts` and
`backends/hermes/plugin/tests/test_envelope_contract.py`. Regenerate the
tables below with `node --experimental-strip-types scripts/contract-tables.mjs`.

Every envelope carries `chat_id` (the proxy drops any that does not).
`GET /v1/events` is **required**: it is the only path for out-of-turn
envelopes (notifications, cross-device sync, `job_run`); an upstream
without it looks alive but never pushes anything.

### Stream envelope types

| Type | Origin |
|---|---|
| `reply_delta` | upstream agent |
| `reply_final` | upstream agent |
| `tool_call` | upstream agent |
| `tool_result` | upstream agent |
| `typing` | upstream agent |
| `status` | upstream agent |
| `turn_start` | upstream agent |
| `turn_end` | upstream agent |
| `image` | upstream agent |
| `notification` | upstream agent |
| `session_changed` | upstream agent |
| `user_message` | upstream agent |
| `error` | upstream agent |
| `agent_question` | upstream agent |
| `doc_show` | upstream agent |
| `unread_changed` | upstream agent |
| `pins_changed` | upstream agent |
| `activity_changed` | upstream agent |
| `conversation_deleted` | upstream agent |
| `job_run` | upstream agent |
| `background` | upstream agent |
| `doc_shelf_changed` | proxy (never crosses the upstream boundary) |
| `drafts_changed` | proxy (never crosses the upstream boundary) |
| `capture_changed` | proxy (never crosses the upstream boundary) |
| `capture_control` | proxy (never crosses the upstream boundary) |
| `live_rows` | proxy (never crosses the upstream boundary) |

### Upstream routes

| Family | Routes | Support | If absent | Spec |
|---|---|---|---|---|
| responses | `POST /v1/responses` | required | None — the turn fails with an `error` envelope carrying user_message_id. | ABSTRACT_AGENT_PROTOCOL §Endpoint |
| events | `GET /v1/events` | required | None — out-of-turn envelopes (notifications, cross-device sync, job_run) never arrive; the proxy retries the subscription forever. | ABSTRACT_AGENT_PROTOCOL §Events stream |
| liveness | `GET /health` | required | Proxy /health reports upstream down. | ARCHITECTURE |
| conversations | `GET /v1/conversations`<br>`GET /v1/conversations/{id}/items`<br>`GET /v1/conversations/{id}/items/{item_id}`<br>`DELETE /v1/conversations/{id}`<br>`PATCH /v1/conversations/{id}` | required | Drawer empty / transcript empty. items/{item_id} 404 → tool-output expansion unavailable; PATCH error → rename fails with the upstream status. | ABSTRACT_AGENT_PROTOCOL §Conversation lifecycle |
| search | `GET /v1/conversations/search` | optional | 404 → cmd+K Messages section empty (client-side title filter only). | ABSTRACT_AGENT_PROTOCOL §search |
| gateway | `GET /v1/gateway/conversations` | optional | 404 → channel-only drawer from /v1/conversations. | ABSTRACT_AGENT_PROTOCOL §gateway |
| settings | `GET /v1/settings/schema`<br>`POST /v1/settings/{id}` | optional | 404 → Settings hides the Agent group. | ABSTRACT_AGENT_PROTOCOL §settings |
| commands | `GET /v1/commands` | optional | 404 → no slash-command autocomplete. | ARCHITECTURE |
| jobs | `GET /v1/jobs`<br>`POST /v1/jobs/{job_id}`<br>`POST /v1/jobs/model`<br>`POST /v1/jobs/{job_id}/run`<br>`GET /v1/jobs/{job_id}/runs`<br>`GET /v1/jobs/{job_id}/runs/{run_id}`<br>`GET /v1/jobs/{job_id}/runs/{run_id}/console`<br>`DELETE /v1/jobs/{job_id}` | optional | 404 → Settings › Tasks says the agent has no scheduled jobs. | ABSTRACT_AGENT_PROTOCOL §jobs |
| usage | `GET /v1/usage` | optional | 404 → the Usage screen says the agent does not report usage (native: hidden). | ABSTRACT_AGENT_PROTOCOL §Upstream routes |
| skills | `GET /v1/skills` | optional | 404 → the Skills screen says the agent does not list its skills (native: hidden). | ABSTRACT_AGENT_PROTOCOL §Upstream routes |
| skill-files | `GET /v1/skills/file`<br>`PUT /v1/skills/file` | optional | 404 → a skill row shows its description only (no SKILL.md viewer or editor). | ABSTRACT_AGENT_PROTOCOL §Upstream routes |
| memory | `GET /v1/memory`<br>`GET /v1/memory/{file_id}`<br>`PUT /v1/memory/{file_id}` | optional | 404 → the Memory screen says the agent has no editable memory files. | ABSTRACT_AGENT_PROTOCOL §Upstream routes |
| capabilities | `GET /v1/capabilities` | optional | 404 → null; proxy and PWA discover each feature by probing, as before. | ABSTRACT_AGENT_PROTOCOL §capabilities |
| health | `GET /v1/health`<br>`POST /v1/health/{check_id}/run` | optional | 404 → Settings hides Integrations (liveness still works via GET /health). | ABSTRACT_AGENT_PROTOCOL §health |
| integrations | `GET /v1/health/catalog`<br>`POST /v1/health/catalog/{provider}/add`<br>`POST /v1/health/custom`<br>`POST /v1/health/{check_id}/actions/{action}`<br>`GET /v1/health/flows/{flow_id}`<br>`POST /v1/health/flows/{flow_id}/cancel`<br>`GET /v1/health/oauth/callback/{server}` | optional | 404 → no Connect / Add integration buttons; the status list still renders. | ABSTRACT_AGENT_PROTOCOL §health (flows) |
| setup | `GET /v1/setup`<br>`POST /v1/setup/connect`<br>`POST /v1/setup/probe`<br>`GET /v1/setup/flows/{flow_id}`<br>`POST /v1/setup/flows/{flow_id}/cancel` | optional | 404 → the agent has no setup surface: no first-run "connect a model" wizard and no Model connection row; Parley behaves as before. | ABSTRACT_AGENT_PROTOCOL §setup |
| llm-relay | `GET /v1/llm/models`<br>`POST /v1/llm/chat/completions`<br>`GET /v1/llm/status` | optional | Not called by the proxy: the Parley box's memory server uses it for fact extraction (served only with PARLEY_LLM_RELAY=1). Absent → that server has no model and memory saves fail visibly in Settings › Health. | ABSTRACT_AGENT_PROTOCOL §Upstream routes |
| models | `GET /v1/parley/auxiliary-models`<br>`GET /v1/parley/model-capabilities` | optional | Any failure → null → attach button follows the primary model only. | ARCHITECTURE |
| upload | `POST /v1/parley/upload` | optional | Status passthrough → the send fails with the upstream status. | ARCHITECTURE |
| push | `GET /v1/push/vapid-public-key`<br>`POST /v1/push/subscribe`<br>`POST /v1/push/unsubscribe`<br>`POST /v1/push/subscribe-native`<br>`POST /v1/push/unsubscribe-native`<br>`GET /v1/push/mutes`<br>`POST /v1/push/mute`<br>`GET /v1/push/prefs`<br>`POST /v1/push/prefs`<br>`GET /v1/push/health`<br>`POST /v1/push/visibility`<br>`POST /v1/push/test`<br>`POST /v1/push/system` | optional | Only used with PARLEY_PUSH_OWNED_BY_PLUGIN=true; 502 on failure. | APNS_SETUP |
| unread | `GET /v1/unread`<br>`POST /v1/unread/seen`<br>`POST /v1/unread/mark` | optional | 502 → badge/unread lens unavailable (no silent fallback yet — phase 2). | ARCHITECTURE |
| pins | `GET /v1/pins`<br>`POST /v1/pins`<br>`DELETE /v1/pins/{chat_id}/{msg_id}` | optional | 502 → pin drawer empty (phase 2: 404 → hide). | ARCHITECTURE |
| activity | `GET /v1/activity`<br>`POST /v1/activity`<br>`POST /v1/activity/resolve`<br>`POST /v1/activity/seen`<br>`POST /v1/activity/clear`<br>`DELETE /v1/activity/{item_id}` | optional | 502 → Activity tray empty (phase 2: 404 → hide). | ARCHITECTURE |
| background | `POST /v1/background/stop` | optional | 404 / 501 → the Activity Running group's stop control reports that the agent cannot stop background work; presence itself still shows. | ABSTRACT_AGENT_PROTOCOL §background |
| questions | `POST /v1/questions/{question_id}` | optional | 404 = question lapsed; pop-up closes. | src/questionPopup.ts header |
| user-settings | `GET /v1/user-settings`<br>`POST /v1/user-settings` | optional | 502 → synced prefs stay local to the device. | src/settings.ts |
| live-rows | `POST /v1/live-rows` | optional | 404 → a live call keeps no rows in the chat; its transcript, audio and frames are still in the call's capture folder. | ABSTRACT_AGENT_PROTOCOL §live-rows |
| artifacts | `POST /v1/artifacts/show`<br>`POST /v1/artifacts/capture`<br>`POST /v1/artifacts/lookup` | optional | 404 / timeout → no transcript cards: doc_show goes out without artifact_id, shelf and capture rows carry no jump-back id. Documents and meetings work as before. | docs/ARTIFACTS.md |
| transcript-ops | `GET /v1/transcript/health`<br>`POST /v1/transcript/repair`<br>`POST /v1/transcript/adopt-orphans` | optional | Ops-only (health digests, repair scripts); the proxy never calls these. | ABSTRACT_AGENT_PROTOCOL §Upstream routes |

## Errors

Errors use the OpenAI shape:

```json
{
  "error": {
    "message": "...",
    "type": "invalid_request_error" | "authentication_error" | ...,
    "code": "..."     // optional
  }
}
```

HTTP status codes:

- 400 — validation
- 401 — auth
- 404 — unknown endpoint or response id
- 500 — unhandled server error

---

## Reference implementation

Hermes-agent's [`gateway/platforms/api_server.py`](https://github.com/NousResearch/hermes-agent/blob/main/gateway/platforms/api_server.py)
implements this contract. Search for `_handle_responses` (the
non-streaming + streaming entrypoint) and the `response.completed`
SSE writer for the exact event shape. Implementers should treat this
as the canonical reference.
