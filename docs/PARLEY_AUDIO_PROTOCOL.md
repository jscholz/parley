# Parley Audio Bridge Protocol

The contract between a Parley client (the web app, the native iOS app)
and the Parley audio bridge for hands-free **call mode**: a WebRTC
connection that carries the microphone up, the agent's voice down, and a
data channel of JSON messages both ways.

`audio-bridge/` (Python, aiortc) is the reference implementation. This
document describes what that code does; where they disagree, the code is
right and this file needs fixing. File references are to functions, not
line numbers.

Contents: [Roles](#roles) · [Signalling](#signalling) ·
[Media](#media) · [Data channel](#data-channel) ·
[Turns](#who-ends-a-turn) · [How replies get spoken](#how-replies-get-spoken) ·
[Barge-in](#barge-in) · [Peer lifetime](#peer-lifetime) ·
[Compatibility](#compatibility-rules) · [Running the bridge](#running-the-bridge)

The last two sections (Hermes-Gateway WS contract, Listen mode) describe
neighbouring protocols, not the call protocol.

## Roles

```
   client ──── HTTP ────► parley proxy (:3001) ──► agent backend
     │                      ▲   │
     │ WebRTC               │   │ /api/rtc/*  →  bridge /v1/rtc/*
     │ (audio + "events"    │   ▼
     │  data channel)       │  audio bridge (:8643)
     └──────────────────────┼──►  STT provider (speech → text)
                            │     TTS provider (text → speech)
                            │
        bridge → proxy:  POST /api/parley/messages      (the user's turn)
                         GET  /api/parley/stream        (the agent's replies)
```

- The **client** captures the mic, plays the agent's voice, decides when
  the user's turn is over, and decides when the user has interrupted.
- The **bridge** turns mic audio into transcripts, posts the user's turn
  to the proxy when the client says so, and speaks the agent's replies.
- The **proxy** is the only thing that talks to the agent. The bridge
  never does; it re-enters through the proxy like any other client.

The client keeps its own connection to the proxy for everything else
(chat history, rendering the reply text, settings).

## Signalling

Plain JSON over HTTP. The client calls the proxy at `/api/rtc/*`; the
proxy forwards to the bridge at `/v1/rtc/*` (`handleRtcProxy` in
`server.ts`). Handlers are in `audio-bridge/signaling.py`. Errors are
`{"error": {"message", "type"}}` with a 4xx/5xx status.

### POST `/api/rtc/offer`

Opens a peer. `handle_offer`.

```json
{
  "sdp": "<offer SDP>",
  "type": "offer",
  "mode": "talk",
  "chat_id": "parley:c4527492-…",
  "keyterms": ["Parley", "Hermes"],
  "voice": "aura-2-thalia-en"
}
```

| field | required | meaning |
|---|---|---|
| `sdp`, `type` | yes | The client's offer. `type` must be `"offer"`. |
| `mode` | no (default `stream`) | `talk`: two-way call, the bridge adds an outbound audio track and speaks replies. `stream`: mic in and transcripts out only, no agent voice. `live`: a speech-to-speech model holds the call; different envelopes, see [LIVE_VOICE.md](LIVE_VOICE.md). |
| `chat_id` | for calls | The Parley chat this call belongs to. Turns are posted to it and its replies are spoken. |
| `keyterms` | no | Words to bias speech recognition towards, for this peer only. Non-strings and blanks are dropped. |
| `voice` | no | TTS voice id for this peer. Must match `[A-Za-z0-9._-]{1,64}`; anything else is ignored and the configured default is used. |
| `conv_name` | no | Legacy route only (see [Legacy route](#legacy-route-no-chat_id)). `session_id` is read as an old name for it. |

Response:

```json
{ "peer_id": "<32 hex chars>", "type": "answer", "sdp": "<answer SDP>", "mode": "talk" }
```

The offer must contain one audio m-line (send and receive in `talk`
mode) and a data channel labelled `events`, created by the client.
The bridge configures no STUN/TURN servers (`create_peer_connection` in
`peer.py`): client and bridge must be able to reach each other directly.

Unknown fields are ignored. The old fields `barge_enabled`,
`barge_threshold` and `client_owns_barge` are ignored.

### POST `/api/rtc/ice`

Trickles one client ICE candidate. `handle_ice`.

```json
{ "peer_id": "…", "candidate": { "candidate": "candidate:1 1 UDP …", "sdpMid": "0", "sdpMLineIndex": 0 } }
```

Response `{"ok": true}`. An empty or null `candidate` means
end-of-candidates and is accepted as a no-op. An unknown `peer_id`
returns 404 `peer_not_found`. The bridge does not trickle its own
candidates; they are all in the answer SDP.

### POST `/api/rtc/close`

Ends the call. `handle_close`. Body `{"peer_id": "…"}`, response
`{"ok": true, "closed": true|false}` (`false` if the peer was already
gone). Clients should call this on hang-up rather than rely on the
bridge noticing.

### GET `/api/rtc/health`

`{"ok": true, "peers": <count>, "providers": {"stt": "…", "tts": "…"}}`.

### Not part of a call

`POST /v1/transcribe` and `POST /v1/transcribe-diarized` on the bridge
transcribe a whole recording in one request (voice memos, meeting
capture). They share the STT provider with calls but have no peer.

## Media

- **Up (client → bridge):** one Opus audio track, the microphone. The
  bridge decodes it, resamples to 16 kHz mono, and streams it to the STT
  provider (`_pump_audio`, `_run_stt` in `stt_bridge.py`).
- **Down (bridge → client), `talk` mode only:** one Opus audio track
  carrying the agent's voice (`PCMTrack` in `tts_bridge.py`). It sends
  silence when there is nothing to say, so the track never stops.

**The mic is not transcribed while the agent is speaking.** While the
outbound track is active — a voice frame went out in the last 1.2 s
(`TTS_TAIL_GRACE_S`), or a barge halted it in the last 0.2 s
(`HALT_TAIL_GRACE_S`) — the bridge feeds the STT provider silence
instead of the mic (`_pcm_iter` in `stt_bridge.py`). This keeps the
agent's own voice, picked up by the phone's mic, from coming back as a
fake user transcript. Nothing captured in that window is replayed later.
So a client can trust every `user` transcript it receives; the cost is
that words spoken over the agent, before the barge lands, are lost.

## Data channel

One channel, label `events`, opened by the client in the offer. Each
message is one UTF-8 JSON object with a `type`. Receivers must ignore
types and fields they do not know.

### Bridge → client

| `type` | fields | sent when |
|---|---|---|
| `transcript` (`role:"user"`) | `text`, `is_final` | Speech recognised. |
| `transcript` (`role:"assistant"`) | `text`, `is_final` | A reply is about to be / has finished being spoken. |
| `listening` | — | The mic has just started reaching speech recognition. |
| `tts-playing` | `active` | The agent's voice started or stopped; repeated while it plays. |
| `speech-active` | `active` | The bridge's voice detector hears speech during playback. |
| `barge-vad` | `available` | Answer to `barge-vad-query`. |
| `link-quality` | `state`, `stalled_s?` | The mic audio stopped arriving, or resumed. |
| `stt-down` / `stt-up` | — | The speech-recognition connection dropped / came back. |

#### `transcript`, `role: "user"`

```json
{ "type": "transcript", "role": "user", "text": "turn the lights off", "is_final": false }
```

Straight from the STT provider (`_handle_transcript` in
`stt_bridge.py`). The bridge does not buffer, wait for silence, or look
for a send word.

- `is_final: false` — interim result for the utterance in progress. Each
  one replaces the previous interim. Empty interims are not sent.
- `is_final: true` with text — a finished segment. Append it.
- `is_final: true` with **empty text** — end-of-utterance marker. **It
  is sent**, and clients use it to close the current utterance.
- If the provider closes an utterance without ever finalising words it
  had shown as interims, the bridge sends the last interim as a normal
  final, then the empty marker. It is not marked as recovered.

#### `transcript`, `role: "assistant"`

```json
{ "type": "transcript", "role": "assistant", "text": "Sure, ", "is_final": false }
{ "type": "transcript", "role": "assistant", "text": "", "is_final": true }
```

A signal that a spoken reply is under way, not the reply itself.
`is_final: false` carries a piece of reply text that has been queued for
speech; `is_final: true` (always empty text) marks the end of one reply
message. A turn can contain several reply messages, so several finals.

Text that will not be spoken produces no `is_final: false` message:
markup-only pieces, and anything muted by a barge. The final is always
sent. Clients should render the reply from their own
`/api/parley/stream` subscription, which has message ids and everything
else; the web client uses these messages only to know that speech is
coming.

#### `listening`

```json
{ "type": "listening" }
```

Sent once each time the mic starts reaching speech recognition: at the
start of the call, and after each stretch of agent speech ends
(`_pcm_iter`). It is the cue for a "your turn" chime. It is an event,
not a state: it fires once per call in `stream` mode, and not at all
after a reply that produced no audio. Use `tts-playing` for state.

#### `tts-playing`

```json
{ "type": "tts-playing", "active": true }
```

Whether the agent's voice is currently going out — the same flag that
gates the mic (see [Media](#media)). Sent on every change, once per
second while `true` (`TTS_PLAYBACK_PING_S`), and once on the first mic
frame of every call in both modes. A client that suppresses anything
during playback should treat each `active: true` as renewing a short
deadline, so a lost message cannot leave it stuck.

#### `speech-active`

```json
{ "type": "speech-active", "active": true }
```

`talk` mode, and only if the bridge has a voice detector loaded
(`barge_policy.py`). While the agent is speaking, reports when sustained
speech starts and stops in the mic audio. One message per change. It is
**evidence, not a decision**: the detector cannot tell the user's voice
from the agent's own voice coming back through the mic. The client
decides whether it is a barge.

#### `barge-vad`

```json
{ "type": "barge-vad", "available": true }
```

Reply to the client's `barge-vad-query`: whether `speech-active`
messages will be sent for this peer. `false` in `stream` mode or when
the detector could not be loaded; the client should then detect speech
itself.

#### `link-quality`

```json
{ "type": "link-quality", "state": "degraded", "stalled_s": 3.2 }
{ "type": "link-quality", "state": "ok" }
```

`degraded`: no mic audio has arrived for 3 s (`LINK_DEGRADED_AFTER_S`) —
the user is talking into nothing. Repeated every second while it lasts.
`ok`: audio has flowed again for 2 s. Never sent before the first mic
frame. `stalled_s` is diagnostic. (`_LinkQualityMonitor` in
`stt_bridge.py`.)

#### `stt-down` / `stt-up`

```json
{ "type": "stt-down" }
```

The bridge's connection to the STT provider closed (`stt-down`) and
produced a transcript again after reconnecting (`stt-up`). The bridge
reconnects by itself, indefinitely, with backoff up to 8 s (`_run_stt`).
The most common cause is the provider's idle timeout during a long
silence, so this is routine; nothing is transcribed in between.

### Client → bridge

Handled by `_handle_inbound` in `audio-bridge/dispatch_listener.py`.

| `type` | fields | meaning |
|---|---|---|
| `dispatch` | `text`, `user_message_id?` | The user's turn is over; send this to the agent. |
| `barge` | — | The user interrupted; stop speaking. |
| `barge-vad-query` | — | Will you send `speech-active`? |
| `interrupt` | — | Reserved. Logged and ignored. |

#### `dispatch`

```json
{ "type": "dispatch", "text": "turn the lights off", "user_message_id": "umsg_…" }
```

`text` is the whole utterance, assembled by the client from the `user`
transcripts. Empty text is ignored. `user_message_id` is optional: an id
the client made up for this message, passed through so that the copy of
the message that comes back on the client's own stream can be matched to
the one it already shows.

#### `barge`

```json
{ "type": "barge" }
```

See [Barge-in](#barge-in). Ignored in `stream` mode.

#### `barge-vad-query`

```json
{ "type": "barge-vad-query" }
```

Answered with `barge-vad`. Send it after the channel opens.

## Who ends a turn

**The client.** The bridge never decides the user has finished.

1. The bridge sends `user` transcripts as they come.
2. The client collects the final segments and decides the turn is over:
   the user said the send word, or the mic has been quiet for the
   configured time (`src/audio/realtime/dictation.ts` in the web
   client).
3. The client sends `dispatch` with the full text.
4. The bridge posts it to the proxy (`_dispatch_to_agent` in
   `stt_bridge.py`):

   ```
   POST <proxy>/api/parley/messages
   { "chat_id": "…", "text": "…", "voice": true, "user_message_id": "…" }
   ```

   `voice: true` marks the turn as spoken. `user_message_id` is included
   only if the client sent one. The proxy answers `202` straight away.
   **The reply is not in this response.**

A client that never sends `dispatch` gets transcripts and no agent
turns.

## How replies get spoken

`talk` mode with a `chat_id`.

For the whole life of the peer the bridge holds one subscription
(`_run_parley_stream` in `stt_bridge.py`):

```
GET <proxy>/api/parley/stream?chat_id=<chat_id>&live_only=1
```

an SSE stream of everything the agent says in that chat. `live_only=1`
means "from now on" — nothing from before the call is replayed. If the
connection drops the bridge reconnects (backoff up to 8 s); replies sent
while it was down are not spoken.

Two events matter (`_ParleyStreamReader`):

- `reply_delta` `{message_id, text}` — `text` is the **whole message so
  far**. The bridge works out what is new, strips what should not be
  read aloud (markdown, tags, URLs, emoji, code blocks —
  `_sanitize_for_tts`), and queues the rest for speech.
- `reply_final` `{message_id}` — that message is complete; the speech
  for it is flushed.

Queued text goes to the TTS provider and the audio goes out on the
downlink track (`_run_tts` in `tts_bridge.py`).

Because the subscription belongs to the call and not to a turn:

- every message of a turn is spoken, including ones that follow a tool
  call;
- anything else the agent posts in that chat during the call (a
  scheduled message, say) is spoken too;
- messages typed into the same chat from another device get their
  replies spoken on the call.

### Legacy route (no `chat_id`)

If the offer had no `chat_id`, there is no subscription. Each `dispatch`
is posted to `<proxy>/api/<backend>/responses` as
`{"input", "stream": true, "conversation": <conv_name>}` (plus
`"metadata": {"user_message_id"}` if given) and the reply is read from
that response's SSE body (`response.output_text.delta`,
`response.completed`), one reply per turn. Current clients always send
`chat_id`.

## Barge-in

**The client decides; the bridge obeys.**

1. While the agent speaks, the client watches for the user's voice —
   from the bridge's `speech-active` messages if `barge-vad` said they
   are available, otherwise from its own detector.
2. When it decides the user is interrupting, the client mutes the
   agent's audio locally and sends `{"type":"barge"}`.
3. The bridge (`_handle_inbound` → `PCMTrack.halt`, `_run_tts`):
   - drops the audio it had queued and stops the speech being
     generated;
   - discards the text still waiting to be spoken;
   - keeps the mic gated for another 0.2 s (see [Media](#media)), then
     sends `tts-playing {active:false}` and `listening`;
   - **mutes the rest of the interrupted turn** (below).

The bridge does not send a `barge` message, and it does not tell the
agent to stop: the agent finishes its reply, which still appears as text
in the chat.

### What stays silent after a barge

The rule is in `audio-bridge/reply_mute.py`:

- Every reply message in progress at the barge is silent from then on,
  to its end.
- Every reply message that **starts** before the user's next `dispatch`
  is silent to its end. That covers the rest of the interrupted turn.
- A reply message that starts **after** the next `dispatch` is spoken
  normally.

A silenced message stays silent even if it is still streaming after the
next `dispatch`; the bridge never starts speaking a message from the
middle.

Known limits:

- The bridge cannot see which turn a reply message belongs to. If the
  interrupted turn posts a *new* message after the user's next
  `dispatch`, that message is spoken.
- A barge mutes until the next `dispatch` on this call. If the user
  interrupts and then says nothing, later agent messages in that chat
  are not spoken.

## Peer lifetime

A peer exists from a successful `/offer` until one of these
(`audio-bridge/peer.py`, `signaling.py`):

| cause | detail |
|---|---|
| Client hangs up | `POST /api/rtc/close`. |
| Connection lost | The peer connection reports `failed` or `closed`. |
| Too many peers | At most 4 (`MAX_CONCURRENT_PEERS`). A fifth offer evicts the least recently active. |
| Idle sweep | No activity for 600 s (`PEER_TTL_SECONDS`), checked once a minute. |

Activity is any of:

- mic audio arriving (recorded every 5 s, `_pump_audio`);
- any well-formed data-channel message from the client;
- agent speech going out (`_run_tts`);
- a `/api/rtc/ice` request for the peer.

A connected call sends mic audio continuously, so **a live call is never
swept, however long it runs** and however quiet the user is. The sweep
is for peers that are really gone without the connection saying so —
for example an offer whose ICE never completed.

When a peer ends, the bridge closes its STT stream, its TTS, its
`/api/parley/stream` subscription and the peer connection. The client
sees the connection close; `peer_id` is then unknown (404 on `/ice`). To
continue, send a new offer; nothing carries over between peers except
the chat itself.

Clients need no keep-alive.

## Compatibility rules

Two clients ship against this protocol and the iOS web bundle is frozen
on the device until rebuilt, so:

- Fields and message types may be added. Nothing is renamed or removed.
- Both sides ignore what they do not understand.
- New bridge → client messages must be safe to never receive (an older
  bridge will not send them).

## Running the bridge

`audio-bridge/bridge.py`, a standalone aiohttp service; systemd unit
`parley-audio.service`.

| env var | default | |
|---|---|---|
| `PARLEY_AUDIO_HOST` | `127.0.0.1` | bind address |
| `PARLEY_AUDIO_PORT` | `8643` | bind port |
| `PARLEY_PROXY_URL` | `http://127.0.0.1:3001` | where turns are posted and replies are read |
| `PARLEY_BACKEND` | `hermes` | backend slug, legacy route only |

STT and TTS providers live in `audio-bridge/providers/`. Tests:
`pytest audio-bridge/tests` (see `CONTRIBUTING.md`).

---

## Hermes-Gateway WS contract

Separate protocol from the audio bridge above. This is the wire shape
between the **parley proxy** (Node, port 3001) and the **hermes
parley platform adapter** (Python, in-process inside hermes-gateway,
port 8645 by default). The adapter is a peer of telegram/slack/signal
in hermes-agent's gateway/platforms/* — not an audio thing.

Reference implementation of the adapter: `backends/hermes/plugin/__init__.py`.

### Connection

- Transport: persistent WebSocket from proxy → adapter, single
  connection for the lifetime of the proxy.
- URL: `ws://127.0.0.1:<port>/ws`. Default port `8645`. Override via
  the `PARLEY_PLATFORM_URL` env var on the proxy or
  `PARLEY_PLATFORM_PORT` on the adapter.
- Auth: shared-secret bearer token in the WS upgrade `Authorization`
  header — `Authorization: Bearer <PARLEY_PLATFORM_TOKEN>`. Both
  sides read the same env var name; the adapter rejects upgrades
  without it (constant-time compare).
- Reconnect: proxy-side exponential backoff capped at 30s
  (1, 2, 4, 8, 16, 30, 30, …). The adapter accepts new connections
  and closes any stale predecessor on its side.
- Heartbeat: 30s WS ping (set by the adapter via aiohttp's
  `WebSocketResponse(heartbeat=30)`). Optional application-level
  `{type:'ping', chat_id}` / `{type:'pong', chat_id}` envelopes for
  RTT measurement.

### Inbound (proxy → adapter)

JSON text frames, all keyed on `chat_id` for per-conversation
multiplexing.

```json
{ "type": "message",        "chat_id": "<uuid>", "text": "...", "attachments": [] }
{ "type": "command",        "chat_id": "<uuid>", "command": "new", "args": "" }
{ "type": "voice_dispatch", "chat_id": "<uuid>", "text": "..." }
{ "type": "ping",           "chat_id": "<uuid>" }
```

`message` / `command` / `voice_dispatch` all dispatch to the gateway's
standard `handle_message(MessageEvent)` path. The gateway resolves
`(Platform.PARLEY, chat_id)` to a session_id internally and persists
history per chat_id — there is no `previous_response_id` plumbing
because the gateway owns conversation state.

### Outbound (adapter → proxy)

```json
{ "type": "hello",          "protocol_version": 1 }
{ "type": "reply_delta",    "chat_id": "...", "text": "<full so far>", "message_id": "...", "edit"?: true }
{ "type": "reply_final",    "chat_id": "...", "message_id": "..." }
{ "type": "image",          "chat_id": "...", "url": "...", "caption": "..." }
{ "type": "typing",         "chat_id": "..." }
{ "type": "status",         "chat_id": "...", "message_id": "status_<chat>", "text": "⏳ Working — 3 min — iteration 4/60, terminal", "state": "working" }
{ "type": "notification",   "chat_id": "...", "kind": "cron", "content": "..." }
{ "type": "session_changed","chat_id": "...", "session_id": "...", "title": "..." }
{ "type": "pong",           "chat_id": "..." }
```

`reply_delta` carries the FULL text-so-far (not a per-token
diff) — this matches `BasePlatformAdapter.edit_message`'s contract.
Callers replace the bubble's text on each delta. `reply_final` marks
the end of a turn — unless it carries `"interim": true`, which flags a
mid-turn advisory (gateway inactivity warning) that owns a bubble but
does not end the turn.

`status` is the optional, ephemeral working indicator. The hermes
plugin converts the gateway's per-iteration heartbeat ("⏳ Working — N
min — iteration i/n, tool") into one `status` per chat (fixed
`message_id`, text replaced each beat) instead of a reply bubble. The
PWA renders it as the bottom turn-status line; it is never pushed,
persisted, or honoured on replay.

`session_changed` is emitted when the gateway compresses an active
chat_id's session, which mints a new `session_id` and (often) a new
title. The proxy fans this to the PWA so the drawer can re-key the
row + refresh title without requiring a manual reload. See the
"session_changed sourcing" section below for how the adapter detects
the event.

### Proxy → PWA mapping

The proxy exposes the WS surface to the PWA over plain HTTP/SSE so
the existing fetch+EventSource code path applies unchanged:

- `POST /api/parley/messages` body `{chat_id, text, attachments?,
  voice?, user_message_id?}` hands the turn to the agent and returns
  `202 {ok, message_id}` at once (`proxy/parley/messages.ts`). The
  reply is not in the response.
- `GET /api/parley/stream[?chat_id=…][&live_only=1]` is the persistent
  SSE channel every outbound envelope arrives on (`event:` = envelope
  `type`; `data:` = JSON envelope verbatim). `live_only=1` skips replay
  of earlier envelopes (`proxy/parley/stream.ts`).
- `GET /api/parley/sessions[?limit=N]` returns drawer enrichment
  rows from state.db (`{chat_id, session_id, title, message_count,
  last_active_at, created_at}`). PWA-side IDB owns the canonical chat
  list; this endpoint adds gateway metadata.
- `DELETE /api/parley/sessions/<chat_id>` drops the matching state.db
  row + messages (best-effort; a fresh chat_id reuse mints a new
  session automatically).

### session_changed sourcing

The adapter detects compression by polling `state.db.sessions` for
known chat_ids — see the `session_changed envelope` section in
`backends/hermes/plugin/__init__.py` for cadence + envelope shape.
Trade-off: ~1s lag on title refresh after compression, no hermes-core
patch required.

## Listen mode

Listen is the third handsfree mic mode (alongside Memo and Talk/Stream).
It records locally with `MediaRecorder` — same primitives as Memo —
and runs the Web Speech API in parallel for sendword detection. On
commit (silence elapses or sendword fires), the FULL buffered audio
blob is shipped to the existing `POST /transcribe` endpoint. The
returned transcript drops into `composer.appendText` + `composer.submit`,
so the rest of the send pipeline (agent dispatch, reply rendering,
text TTS) runs unchanged. Reply playback drives re-arm via
`listen.notifyReplyPlayback` plus a 500ms grace.

### Why not WebRTC

Listen is **wiring on top of existing primitives, not a new pipeline**.
WebRTC (talk + stream modes) stays untouched and remains the path for
inevitable duplex-model backends (Gemini Live, OpenAI Realtime). Listen
trades real-time interaction for **zero-packet-loss transcription**:
the user's full utterance is captured locally and uploaded as one blob,
so a flaky cell connection that would corrupt a streaming session
either commits or queues the blob (offline-capable, like Memo).

### State machine

```
   idle  ───start()───►  armed  ──silence/sendword──►  committing
    ▲                      ▲                              │
    │                      │                              │
    │                  cooldown ◄──audio.ended+grace── playing
    │                                                     │
    └─────────────cancel()/stop()─────────────────────────┘
```

Disarm is `stop()` (mic-button tap or menu-toggle off). Listen has
**no barge logic** — the mic is implicitly muted during TTS playback
and re-armed when the audio element fires `ended`.

### Settings

- `listenMode` (per-user, mic-menu toggle): when true, mic-button taps
  arm Listen instead of opening a call.
- `listenSendword` (per-user): word/phrase that fires commit.
  Empty = falls back to `commitPhrase`.
- `listenSilenceSec` (per-user): silence cutoff in seconds, default 8.
- `listenSttEngine` (per-device): `'local'` (Web Speech) or
  `'silence-only'` (opt-out path). `'server'` is reserved for v1.

### iOS notes

- First arming each browser session needs a user gesture (audio prime).
  After a screen-lock cycle the user wakes the device and re-arms once.
- Sendword detector pauses on `visibilitychange → hidden` and re-arms
  on `visible`. Silence detection is unaffected — a memo recorded while
  pocketed still commits.
- Web Speech API session lifetime is ~30s on Safari; the detector's
  `onend` handler auto-restarts unless `stop()` was explicitly called.

### Reply cache

`text-tts.ts` memoizes `(text, voice) → mp3 Blob` in an LRU
(`src/audio/replyCache.ts`, cap 10 / 5MB). Repeated identical replies
play instantly without re-hitting `/tts`. Listen amplifies the value:
hands-free "wait, what did you say?" is a common pattern.
