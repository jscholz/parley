# Live voice

A call mode in which a speech-to-speech model holds the conversation in
real time and hands real work to your agent.

```
browser ⇄ WebRTC ⇄ audio bridge ⇄ WebSocket ⇄ Realtime-compatible server
                        │
                        └─ ask_agent ─▶ proxy /api/parley/messages ─▶ your agent
```

The bridge is the server's only client. The browser never talks to the
model server and never sees its key.

This document is the contract for anyone building a compatible server.
Its machine form is `audio-bridge/live_protocol.py`; the reference
client is `audio-bridge/live_session.py`; a small server that satisfies it
is `audio-bridge/tests/fake_realtime.py`.

**Status.** Written from OpenAI's documentation as read on 2026-12-19
and tested against the fake server. To check a real server against it,
run the probe (see "Checklist for a server"):

```
python audio-bridge/tools/realtime_probe.py --url wss://host/v1/realtime [--token KEY] [--wav speech.wav] [--image photo.jpg]
```

## Bridge structure

A call and a meeting both run one `VoiceSession` across provider reconnects.
The modules in `audio-bridge/` divide the work as follows.

- `live_context.py` builds a frozen `StartContext` from the admitted offer or
  socket start and `LiveConfig.from_env()`. Profile, speak mode and mute can
  change during a session. Retention stays fixed.
- `live_io.py` defines `VoiceIO`. `RtcIO` and `MeetingSocketIO` deliver
  control events and reply PCM. They report playout at track dequeue or
  after a socket write. Both feed mic PCM through `send_audio`.
- `live_sinks.py` selects `Sinks` once. Calls use the capture service for
  text and optional media. Meetings append assistant lines to chat and the
  existing document. Private calls have no durable outputs or hand-overs.
- `live_session.py` owns negotiation, seeding, reconnects, interruption,
  tools and idle handling. It gives `BridgeLink` an `AssistPort` and the
  transcriber receives a `SttPort`. These callbacks carry provider commands,
  transcripts, health events and diagnostics.
- `greeting.py` picks the short line a call opens with, only with
  `PARLEY_LIVE_GREETING=1` (see "Greeting").
- `live_cues.py` renders the call cues into the call audio for clients that
  ask (see §Call cues).

To **add a transport**, implement `VoiceIO`, validate its start message and
construct `VoiceSession(context, io, sinks_for(context))`. Start the agent
watcher if present. Tag queued mic chunks with `audio_generation` and discard
them when it changes or becomes unavailable.

To **add an output**, register a callable consuming `SpokenLine` in the
factory. Use `background()` for detached writes so shutdown drains them.
For media, use the mic, speaker and frame hooks on `Sinks`.

To **add a retention mode**, add a `CallOutputs` entry in `live_sinks.py`,
admit the value in the proxy and `LiveConfig`, and add cases to
`contracts/policy-fixtures.json` and the sink table test. A meeting's
`off` suppresses a duplicate recorder while its own capture stays active.

## Setting it up

The audio bridge reads these settings when it admits a session.

| Variable | Required | Meaning |
|---|---|---|
| `PARLEY_LIVE_URL` | yes | WebSocket URL of the server. `wss://api.openai.com/v1/realtime` for OpenAI, `ws://127.0.0.1:8000/v1/realtime` for a local one. `http(s)://` is read as `ws(s)://`. Unset = live voice off. |
| `PARLEY_LIVE_DECIDER_URL` | no | OpenAI-compatible base URL, defaults to `$PARLEY_PLATFORM_URL/v1/llm`. The bridge appends `/chat/completions` and sends the platform bearer token. Use only a trusted endpoint. |
| `PARLEY_LIVE_DECIDER_MODEL` | no | Requested model, default `hermes`. The Hermes relay always uses the connected model. |
| `PARLEY_LIVE_ASSISTS` | no | `client` (default on sage.2, uses Deepgram and the Hermes relay) or `server` (hosted). See §11. |
| `PARLEY_LIVE_API_KEY` | no | Sent as `Authorization: Bearer <key>`. |
| `PARLEY_LIVE_MODEL` | no | Sent as the `model` query parameter (OpenAI: `gpt-realtime-2.1`). |
| `PARLEY_LIVE_VOICE` | no | Output voice (OpenAI: `marin`, `cedar`, …). |
| `PARLEY_LIVE_TRANSCRIBE_MODEL` | no | Model that transcribes the user's speech. Default `gpt-transcribe`; `none` asks for no transcription. |
| `PARLEY_LIVE_AGENT_TIMEOUT_S` | no | How long `ask_agent` waits for the agent. Default 300. |
| `PARLEY_LIVE_RECORD` | no | `0` turns recording off (tests; a proxy without the capture API). Default on. The client chooses what to save (§10). |

In the app: the call button's options (the caret to its right, a
right-click, a long press on touch, or a tap during a call) pick the
**call style**, per device: *Turn-based* (your agent answers after you
finish speaking, read aloud) or *Realtime* — this mode. The picker shows
only when the box can do both: Realtime appears once a live server is
configured, and a box with a live server but no speech-to-text offers
Realtime alone (and can call with it). With Realtime picked, a *Camera*
switch makes it a video call (the call button shows a camera). How a
turn-based call is transcribed — while you speak (WebRTC, two-pass) or
when you stop (Listen) — is the one *Live transcription* switch it shares
with the mic button in Advanced Settings › Voice › Calls
(`dictateRealtime`, default on). Advanced call options also include
*Speak replies* and *Barge sensitivity* for turn-based calls.
A device that picked under the old three-style picker
is migrated once (streaming → Turn-based + live on, turn-based →
Turn-based + live off, duplex → Realtime); one that never picked follows
`liveVoice` (on → Realtime). One way ends a call: the call bar's *End*.
`src/audio/realtime/callStyle.ts` holds the rules.

Setting it up from the app: Settings › Voice services › Live voice. The
**Sage** preset fills in the shape of a Sage address (no key; voices Jon,
Thalia or the server's default). **Test connection** asks the audio bridge
— the machine that must reach the server during a call — to try it
(`POST /v1/live/test`, `audio-bridge/live_test.py`): the server's
`/api/health` when it has one (a full server is reported *busy* without
connecting, so the test never takes the last slot), the handshake (401/403
= key refused, 503 = busy), `session.update` → `session.updated`, and a
short voiced test signal's round trip. A model that waits for real words
may not react to the signal; that is reported, not counted as a failure —
but an explicit `error` for the audio, or the server closing the
connection during it, is (*Audio failed*). Switching presets empties the
key (a key typed for one server is never sent to another). The answer
never carries the server's own words (fixed sentences per error code), so
a provider that echoes the credential cannot leak it. Because the test
makes the bridge contact an address the caller chose, it takes only
http(s)/ws(s) URLs, follows no redirects, runs one at a time (a second
gets 429) and gives up after 25 s.

## The protocol, in one paragraph

The server speaks the **OpenAI Realtime API over WebSocket** in its
current form: `session.type` is `"realtime"`, audio goes in with
`input_audio_buffer.append` and comes out as
`response.output_audio.delta`. References:

- <https://developers.openai.com/api/reference/resources/realtime/client-events.md>
- <https://developers.openai.com/api/reference/resources/realtime/server-events.md>
- <https://developers.openai.com/api/docs/guides/realtime-websockets>
- <https://developers.openai.com/api/docs/guides/realtime-conversations>

It is **not** the "GPT-Live" API that the same guide page also describes
(`/v1/live/sessions`, `session.input_audio.append`,
`session.output_audio.delta`); the bridge does not speak that.

For output events the bridge also accepts the names of the earlier
preview of this API (listed under "Older names"). It never sends an
older name.

Everything is a JSON object in a WebSocket **text** frame with a `type`
field. There are no binary frames. Unknown event types and unknown
fields must be ignored by both sides.

## 1. Connection

```
GET <PARLEY_LIVE_URL>[?model=<PARLEY_LIVE_MODEL>]
Upgrade: websocket
Authorization: Bearer <PARLEY_LIVE_API_KEY>      (only if a key is set)
```

- `model` is added only when configured, and only if the URL does not
  already carry one. A server with a single model may ignore it.
- No `OpenAI-Beta` header and no subprotocol are sent.
- A server that rejects the key must fail the handshake with **401 or
  403**. The bridge then reports the failure and does not retry. Any
  other handshake failure is retried. A server that is full should
  answer **503**: the bridge retries, and when it gives up it says the
  server is busy rather than unreachable.
- The server must answer WebSocket ping frames (the bridge pings about
  every 20 s and drops a connection that stops answering).
- The bridge waits up to two seconds for `session.created` before
  configuring an ordinary server. Meetings and client assists require
  an explicit capability advertisement before the mic can open.

## 2. Session configuration

The bridge configures the socket with one initial `session.update`.

```json
{
  "type": "session.update",
  "session": {
    "type": "realtime",
    "instructions": "<text; see INSTRUCTIONS in live_session.py>",
    "output_modalities": ["audio"],
    "audio": {
      "input": {
        "format": { "type": "audio/pcm", "rate": 24000 },
        "turn_detection": { "type": "server_vad", "create_response": true, "interrupt_response": true },
        "transcription": { "model": "gpt-transcribe" }
      },
      "output": {
        "format": { "type": "audio/pcm", "rate": 24000 },
        "voice": "<PARLEY_LIVE_VOICE>"
      }
    },
    "tools": [ {
      "type": "function",
      "name": "ask_agent",
      "description": "…",
      "parameters": {
        "type": "object",
        "properties": { "request": { "type": "string", "description": "…" } },
        "required": ["request"]
      }
    } ],
    "tool_choice": "auto"
  }
}
```

- `voice` is present only when configured; `transcription` is absent
  when transcription is turned off.
- The server **must** reply `session.updated` (any body) or `error`.
  The bridge reports the call as ready at `session.updated`. (If none
  arrives it treats the first sign of conversation as ready.)
- The server must honour `instructions`, `tools` and the audio formats.
  It may ignore `voice`, the transcription `model` name and
  `tool_choice`.
- For ordinary calls the bridge sends `session.update` once per connection and never
  changes the session afterwards.

## 3. Audio

Both directions: **16-bit signed little-endian PCM, mono, 24 000 Hz**,
base64-encoded.

**To the server.** From the moment the socket is open, continuously,
including silence and while the model is speaking:

```json
{ "type": "input_audio_buffer.append", "audio": "<base64>" }
```

Chunks are 20 ms (480 samples, 960 bytes before encoding) but a server
must not rely on the size. The bridge never sends
`input_audio_buffer.commit` or `.clear`: the server owns turn taking.

The browser normally applies echo cancellation,
but some of the model's own voice can still leak in on a loudspeaker.
A server's speech detection should tolerate that.

**From the server.**

```json
{ "type": "response.output_audio.delta",
  "response_id": "resp_1", "item_id": "item_1",
  "output_index": 0, "content_index": 0,
  "delta": "<base64>" }
```

- `delta` may be any length, including an odd number of bytes; the
  bridge reassembles samples across deltas of one item.
- `item_id` and `response_id` are **required** in practice: the bridge
  uses them to tell replies apart, to discard audio of a cancelled
  reply, and to report how much of an item was heard.
- Audio may arrive faster than real time. The bridge queues up to five
  minutes and plays at real time.
- `response.output_audio.done` (same ids, no `delta`) ends an item's
  audio. Recommended; without it the last partial 20 ms of an item waits
  for the next item.

## 4. Turns

The server detects the start and end of the user's speech
(`turn_detection.type: "server_vad"`, or anything better it has) and
starts a response on its own when a turn ends (`create_response`).

| Server event | Required | The bridge's use |
|---|---|---|
| `input_audio_buffer.speech_started` `{item_id, audio_start_ms}` | **yes** | The interruption signal; see §5. |
| `input_audio_buffer.speech_stopped`, `input_audio_buffer.committed` | no | Ignored. |
| `response.created` `{response: {id}}` | **yes** | A reply has started. `response.id` identifies it. |
| `response.done` `{response: {id, status, status_details?, output?}}` | **yes** | The reply is over. `status` is `completed`, `cancelled`, `failed` or `incomplete`. Sent for every response, whatever the outcome. |

Between `response.created` and `response.done` the bridge considers the
model busy: it will not send `response.create` in that window.

## 5. Interruption

When `input_audio_buffer.speech_started` arrives while a reply is
playing or still being generated, the bridge, in this order:

1. stops playback at once and discards everything queued;
2. if any audio of the current item had been queued, sends

   ```json
   { "type": "conversation.item.truncate", "item_id": "item_1", "content_index": 0, "audio_end_ms": 1500 }
   ```

   where `audio_end_ms` is how much of that item the bridge had put on
   the wire to the listener (multiples of 20). The server should cut the
   item, and its own record of what it said, at that point. It may reply
   `conversation.item.truncated`; the bridge ignores it.
3. if a response is in progress, sends

   ```json
   { "type": "response.cancel", "response_id": "resp_1" }
   ```

   The server must stop generating that response and send its
   `response.done` with `status: "cancelled"`.

After that the bridge discards any further `response.output_audio.delta`
whose `response_id` or `item_id` belongs to the interrupted reply.

A server that already stopped by itself (`interrupt_response: true`) may
answer the `response.cancel` with an `error` whose `code` contains
`cancel` and `not_active`, or ignore it; the bridge treats both as
normal. A `speech_started` with nothing playing and no response in
progress produces no messages.

**A cancel the server starts.** A server that detects the barge-in
itself cuts its reply and sends `response.done` with
`status: "cancelled"` without being asked. The bridge then does steps 1
and 2 above (no `response.cancel` — the server already stopped): the
queued audio the user never heard is dropped and the item is truncated
at what was played, so the model's record, the recording (§10) and the
transcript line (marked as cut off) all match what the user heard.

The Parley client can also report an interruption it detected locally;
the bridge handles it exactly as above.

## 6. Function calling

The model has one function, `ask_agent(request: string)`. The session
instructions tell it when to use it.

**The call.** The server announces a call in any of these (the bridge
acts on the first it sees for a given `call_id`):

```json
{ "type": "response.function_call_arguments.done",
  "response_id": "resp_2", "item_id": "item_5", "output_index": 0,
  "call_id": "call_1", "name": "ask_agent", "arguments": "{\"request\":\"…\"}" }
```

```json
{ "type": "response.output_item.done", "response_id": "resp_2", "output_index": 0,
  "item": { "type": "function_call", "call_id": "call_1", "name": "ask_agent", "arguments": "{…}" } }
```

or `conversation.item.done` with the same `item`, or a `function_call`
item in `response.done` → `response.output`. `arguments` is a JSON
**string**. A compatible server needs to send at least one of the four,
complete (`call_id`, `name`, `arguments`).

**While it runs.** The bridge posts the request to the user's agent as a
normal chat turn and waits for the reply, by default up to 300 s. What
the agent receives:

- **text** — a short plain digest of the call so far (the last 12 lines,
  at most ~1500 characters, oldest dropped first), then the request:

  ```
  [Live call, the last things said (most recent last)]
  User: Can you check my calendar for tomorrow?
  Voice: Sure, one moment.

  [Request from the live call]
  What is on the calendar tomorrow?
  ```

  The agent needs this because the call's own lines are not in its
  history (§10): without it "book that" has no "that".

  The turn is posted with `origin: "live_ask"` (proxy `HTTP_ORIGINS`,
  forwarded as `metadata.origin`) and without the `voice` flag — the
  request is the speech model's wording, not a dictation, so no
  `[voice]` tag. The agent gets the whole text. Clients use the origin
  to render the hand-over (§7). Without it, the request appears as an
  ordinary user turn.
- **up to 3 camera frames**, when troubleshooting audio is enabled and the camera is on: the newest frame and
  the most recent earlier ones taken within the 10 s before the request
  (`live_frames.select_request_frames`, the one place the rule lives).
  They are **ordinary image attachments** on the same
  `POST /api/parley/messages` a picked image from the web client uses
  (`{type:"image", mimeType:"image/jpeg", fileName:"camera-<t_ms>.jpg",
  content:"data:image/jpeg;base64,…"}`), taken from recent frames in memory. These are the only frames that ever reach the agent's context. The
connection stays open, audio keeps flowing, the user can keep talking
and the model can keep answering. A server must not close a session
because a function result is outstanding.

**Reply ownership.** The proxy advertises `X-Parley-Reply-Ids: 1` on
the chat stream and carries the request's `user_message_id` on
`reply_delta` and `reply_final`. The bridge requires a match before using
the text. The assistant's `message_id` identifies a bubble within the
turn. Older proxies without this header can still use the quiet fallback.
They cannot reliably distinguish concurrent replies without identifiers.

**The result.** The bridge sends the function output below. Ordinary
Realtime servers also receive the second event to request a reply.
Sage 2.1 consumes the output directly. A grant could authorize unrelated
speech, so the bridge omits that second event on Sage 2.1.

```json
{ "type": "conversation.item.create",
  "item": { "type": "function_call_output", "call_id": "call_1", "output": "{\"reply\":\"…\"}" } }
```

```json
{ "type": "response.create" }
```

- `output` is a JSON string: `{"reply": "<the agent's reply>"}`, or
  `{"error": "<why there is none>", "partial_reply"?: "…"}`. The reply is
  **plain text, Markdown stripped, at most ~700 characters** (cut at a
  sentence end): duplex models read a tool result out nearly verbatim,
  and some servers cap it. The agent's full reply, as written, is in the
  chat as its normal turn.
- If the model is mid-response when the result is ready, the bridge
  sends the `function_call_output` at once and holds `response.create`
  until that response's `response.done` (at most 30 s).
- A call to a function other than `ask_agent`, or with unusable
  arguments, is answered the same way with an `error` output.

## 7. Transcripts

Optional, and recommended: without them the spoken conversation leaves
no text anywhere.

| Server event | Fields used |
|---|---|
| `conversation.item.input_audio_transcription.delta` | `item_id`, `delta` (appended per item) |
| `conversation.item.input_audio_transcription.completed` | `item_id`, `transcript` |
| `conversation.item.input_audio_transcription.failed` | — |
| `response.output_audio_transcript.delta` | `item_id`, `delta` |
| `response.output_audio_transcript.done` | `item_id`, `transcript` |

Completed events may arrive late and out of order relative to the
replies; they are matched by `item_id`.

What Parley does with them: each is forwarded to the client on the
call's data channel. The final ones (`…transcription.completed`, and
`…output_audio_transcript.done`) become spoken chat rows. Everything and
Text only also keep them in the capture's `lines.jsonl` (§10).

### Transcript rendering of hand-overs

On web and iPhone, user speech appears on the right and the voice model
gets a lighter bubble with a waveform on the left. The outline marks
provisional speech. Written replies remain plain. The call bar shows
status and microphone level while typed text stays in the composer.

The data channel sends cumulative text ahead of playback. WebRTC has
no per-item playhead, so clients reveal one word per 375 ms from detected
remote audio, falling back to a start 750 ms after the first transcript
if audio levels are unavailable or silent. A stored final can arrive
during playback. Interruption freezes the heard prefix and marks it
“cut off” only if words were revealed. Unconfirmed lines disappear at hang-up.
A fresh history load can only show flags the backend retains.

An `origin: "live_ask"` turn appears as a collapsed activity row under
the matching voice line. Expanded, it shows what the agent was given and
how it went, in order: **Request** (`live_ask.sent_request`: the request
exactly as sent, preamble lines included; older rows show the short
`request`), **Context from the call** (`context`: the digest lines as sent,
or "None"), **Camera** (`pictures`: "3 frames" / "None", with the frames
themselves when the chat keeps them as the turn's image attachments) and
**Outcome** (`answered_ms`, set with the completion, and `spoken` or a
check's verdict), then the tool steps and the agent's reply. The bridge
splits the text it sends (`sent_parts`): only the two bracketed section
headers are not shown. A delegation also keeps the agent's written answer
in the thread.

Sage 2.1 rows carry versioned `live_ask` metadata. Web and iPhone
scope each join to `live_call` and `generation`. The agent turn and
its written answer share a `call_id`. A check marks only the matching
`reply_id` in the specified utterance, including when the line arrives
after the check. Delegations without a source reply attach to the
user's `utterance_id`. A missing target or unknown verdict stays unmarked.
No command receipt creates an activity row.

**Spoken or not.** A delegation's answer is always in the chat once, as
the agent's written reply (its turn is an ordinary agent turn; the call
ending does not stop it). For a call's delegation the bridge writes ONE
completion to the hand-over row, with the answer and `spoken`, once it
knows: Sage 2.1 says which reply spoke a result (`sage.reply.done.source`:
`result` + `call_id`, or `inject` + `command_id` for an answer re-sent
after a reconnect, or for one Assist sends as `sage.inject` with the
`call_id` after it stopped the voice's own reply to a personal request —
the bridge ties that command id to the hand-over from Assist's
`assist.command` log; `sage.unit.admitted` names the reply that carries it).
A reply cut off in a call (barge-in, or stopped by Assist: decision
`silenced`) gets no transcript done from the server; the bridge records
what it had said as the voice's line marked `interrupted`, and a reply
Assist stopped is never attributed to an interrupting utterance.
`yes` when such a reply completes; at hang-up `cut` (some of its audio
went to the phone: cut off, or hung up mid-sentence, and never resumed)
or `no` (nothing of it played: the call ended first, the server dropped,
expired or cancelled it before any audio, the agent finished after the
call or after `PARLEY_LIVE_AGENT_TIMEOUT_S`). A server that never sends a
structured `source` gets the completion with no `spoken` at all. Writes
for one hand-over go out in order (each replaces the row's `live_ask`); a
completion that reaches the plugin before its row exists is applied when
the row is recorded. Clients add "not spoken" / "cut off" to the
hand-over row. Checks and meeting hand-overs (whose written answer is
folded into the row) carry no `spoken`.

The hosted verifier still communicates check intent in its request
and a verdict on the last line of the agent answer. The bridge converts
that convention once at ingestion. The clients use quote matching,
nearest-line placement and last-line parsing only for older rows
without this metadata. Client-owned checks use the verdict from `sage_assist`.

### Call cues

A call sounds three short synthesised cues, so a listener knows where the
call stands before anything is said:

* **ready** — the `listening` chime's two rising notes (A4→C5, 70 + 80 ms)
  once per call, when the call is first ready to listen (the first
  `listening` the client hears). Never on a reconnect. It replaced the
  spoken greeting (§Greeting).
* **hand-over** — one soft low note (D4, 150 ms) on `live-delegation`
  `started`: the question has gone to the agent, the moment its "Asked the
  agent" row appears. One per hand-over; the supervisor's other decisions
  never reach the client.
* **answer** — two quick rising notes (B4→E5, 2×90 ms) when the server's
  `sage.unit` first admits a hand-over's result into a reply
  (`admitted: [{kind: "result" | "inject"}]`). That unit precedes the
  reply's audio, so the cue lands just before the answer. It is played
  before **every** spoken hand-over result (whether the voice had already
  answered is not something the call can tell reliably). Once per
  hand-over.

All are quiet (about −24 dBFS peak; on the web scaled by the feedback
volume, silent at 0 or while feedback is muted) with linear fades at each
end, and never play in a meeting (the room would hear them).

**Where they are made.** A cue must reach the loudspeaker through the same
output as the agent's voice, so the phone's echo canceller has it as
far-end audio. A cue played by a second player beside the call is outside
the canceller's reference: on 2027-01-01 the iPhone app's `AVAudioPlayer`
cues coincided with the only two microphone leaks of a call (the answer's
first words at full level right after the answer cue). The client declares
in its live offer who makes them (`callCues`):

* `stream` (the iPhone app): the bridge renders all three
  (`audio-bridge/live_cues.py`) into the call audio it sends. Ready and
  hand-over are mixed onto the outgoing frames (`PCMTrack.overlay`), over
  whatever is playing, without moving it. The answer cue is queued as
  plain frames plus 60 ms of quiet ahead of the answer's first frame, so it
  cannot overlap its first words; it is skipped if some of that reply's
  audio already went out. Cue frames carry no reply id: no playout marker
  or playback report counts them. The app plays no cue of its own.
* `output` (the web): the page schedules them on the call's own Web Audio
  output (`realtime.ts callOutputContext`, `liveVoice.ts`), from
  `listening` and `live-delegation` `started` / `answering`. On iOS Safari
  that graph is the one the voice plays through. Desktop Chromium plays the
  voice from an `<audio>` element, so the cue goes to the shared context on
  the same output device; whether the browser's canceller includes it is
  not verified, and headphones make it moot. In a live call the ready cue
  replaces the `listening` WAV chime (a separate element).
* absent (a client that predates the field: the iPhone build of
  2026-12-25, a web page loaded before this change): the bridge renders
  ready and answer into the call audio and does **not** send
  `live-delegation` `answering`, the event such a client sounds its own
  answer cue on. Its own hand-over cue rides on `started`, which also
  drives its working status, so the bridge cannot switch that one off.
  `PARLEY_LIVE_LEGACY_CUES=0` restores the old behaviour for these clients
  (nothing rendered, `answering` sent). An old web page hears both its own
  `listening` chime and the rendered ready tone until it is reloaded.

## 8. Errors and lifetime

```json
{ "type": "error", "error": { "type": "invalid_request_error", "code": "…", "message": "…", "param": null } }
```

- An `error` event does not end the session. The bridge shows `message`
  to the user and carries on.
- A `response.done` with `status: "failed"` is shown the same way
  (`status_details.error.message`).
- When the socket closes for any reason while the call is up, the bridge
  stops playback, reconnects with backoff (0.5 s doubling to 5 s),
  configures the new session as in §2, and carries on. **A new
  connection is a new conversation**: the bridge does not replay
  history — unless the server advertises `context_seed` (§11), when
  the call's recent lines are re-sent before any audio. Ids are the
  server's per connection: a line's id in the recording and the chat is
  prefixed with the connection after a reconnect (`c2:item_1`), and
  everything the bridge keyed by item or call id (interrupted replies,
  answered calls, partial transcripts) starts empty on the new
  connection. After about a minute of retries it gives up and
  tells the user; the client then hangs up (mic and camera stop), and if
  it does not within 5 s the bridge ends the peer itself.
- OpenAI ends a session after 60 minutes; that is handled as any other
  close.
- The bridge holds pending function results until the next session is
  ready and sends them there. If the call ends, the reply remains in chat.
- When the call ends the bridge closes the socket.

## 9. Images (the camera)

When the user turns the camera on in a live call, the client sends one
JPEG a second (long side ≤ 768 px, short side ≥ 448 px, quality 0.85) to
the bridge, which forwards each to the server as a user message, with no
`response.create` (a frame is context, not a turn):

```json
{ "type": "conversation.item.create",
  "item": { "type": "message", "role": "user",
            "content": [ { "type": "input_image", "image_url": "data:image/jpeg;base64,…" } ] } }
```

A server may attach only the newest image to its next unit of
conversation, and may answer with `conversation.item.added` or nothing.
The bridge sends one frame at a time: a frame that arrives while the
previous one is still being sent, or while the server is not connected,
is **dropped** for the model (counted, never queued). Everything saves camera frames even when the model drops them (§10).

From the browser to the bridge, frames travel on the call's existing
data channel in JSON pieces — `{type:"live-frame", id, part, parts,
data}`, where the `data` of all parts concatenates to the frame's base64
— rather than as a WebRTC video track: the model and the recording both
want one still JPEG a second, which the page already has; a track would
carry 30 fps that the bridge would decode and re-encode. The client drops
(never queues) a frame while more than 256 KB are still waiting on the
channel. Only the newest frame is assembled: a newer frame abandons an
unfinished older one.

Camera permission denied: the call goes on audio-only and the client
says so. The choice (on/off) is remembered per device; it starts off.

**Camera off.** When the user turns the camera off during a call, the
client sends `{type:'live-camera-off'}` on the data channel. The bridge
then forgets the frames it kept for `ask_agent` requests and any frame
still arriving in pieces, so no picture taken before that moment reaches
the agent afterwards (`LiveSession.on_camera_off`). The recording keeps
what it recorded. An `ask_agent` request that is still waiting (behind
another one) when the camera goes off is sent without its frames. The
OpenAI protocol has no event to make the *server* drop the frames it
holds; a server that advertises `frames_clear` (§11) is sent
`sage.frames.clear`. `live_protocol.frames_forget()` is the one place
that decides.

**In the app.** A video call shows a floating self-view (draggable,
snaps to a corner, mirrored for the front camera; frames to the model
are not mirrored) with switch camera, camera off, minimize and end, and
an "Agent sees · 1/s" mark while snapshots are going out — one picture a
second, not video.

## 10. Recording

Calls default to text only. Settings › Voice › Calls has an Advanced
**Keep call audio for troubleshooting** switch. The Advanced **Off the
record** switch in call options takes precedence and stays visible while
on. Both preferences sync and changes apply to the next call. The offer
still carries `liveCallSave` with `mode: "live"`. At offer admission the Node
proxy reads the synced preferences from `/v1/user-settings` and forwards the more private choice to
the bridge. Off the record wins on either side. Audio requires both sides
to opt in. If settings cannot be read, the proxy caps retention at text.
Meeting voice uses its own recording capture and keeps its `off` handshake.

| Choice | Offer value | What Parley keeps |
| --- | --- | --- |
| Text only (default) | `text` | A call card, spoken lines and hand-overs |
| Everything (troubleshooting) | `full` | The same log plus stereo audio and camera snapshots |
| Off the record | `off` | No capture, call card, spoken lines or agent turns |

Off the record requires Realtime. The voice model still receives the
microphone and any enabled camera input. The bridge handles lookup
requests locally with a brief decline and never delegates to the agent.
Meetings own their recording and use a separate voice session.

For Everything and Text only, the bridge opens one capture. Text only
sets `text_only: true` on creation and the proxy includes this flag on the
capture and card. Audio and frames below apply only to Everything.

- **The capture.** When a call connects, the bridge opens a capture with
  `kind: "live-call"` linked to the chat (docs/CAPTURE_API.md), and
  closes it when the call ends — hung up, failed, or the server gone for
  good after the reconnect attempts. One call is one capture across
  model-server reconnects (servers cap sessions, e.g. at 30 min); each
  reconnect is noted in the manifest. On a browser disconnect the web
  client waits up to ten seconds for the original peer to recover. A
  failed peer ends the call. A new offer starts a new session.
  The meeting pipeline
  (transcription, speaker detection, the summary turn) does not run for
  a call.
- **Audio, both directions**, written as it happens in 30 s stereo AAC
  segments (left: the user's microphone as sent to the model; right: the
  model's voice **as played** — taken from the outbound track, so a reply
  cut by a barge-in, the client's or the server's, is cut in the
  recording). Both channels sit on one arrival clock; a gap in one (the
  model is quiet, ~1 s pauses are normal) is silence at its own time.
  Playback stitches the segments like a meeting's.
- **Frames**: every camera frame, at `frames/<ms since the start>.jpg`.
- **Text**: the final transcript lines, both sides, into the capture's
  `lines.jsonl` (time + speaker, interrupted replies marked). No
  transcript document is written during the call or at stop.
- **In the chat**: each line as a Parley row marked as from a live call
  (`kind`/`origin` `live`), plus one card for the call (duration, and
  whether video was recorded: "Live call · 1:05 · with video") that opens
  the **call player** — a sheet over the chat with audio playback, the
  frame scrubber synced to it and the call's lines (`GET
  /api/parley/captures/{id}/lines`), not the documents drawer. These rows are **not**
  agent turns and the agent does **not** see them in its own history —
  it gets the digest with each `ask_agent` request instead (§6). The
  chat rows need the agent's optional append route
  (ABSTRACT_AGENT_PROTOCOL §live-rows); without it there are no rows,
  and the transcript is still in the capture.
- **Storage**: audio and frames follow the storage policy for capture
  media (Settings › Storage counts both); the transcript stays.
- **Not a meeting.** A call's capture is kept (and backed up) like any
  capture, but it is not a record the user manages: `GET
  /api/parley/captures` leaves `kind: live-call` out unless asked
  (`?kind=live-call` or `?kind=all`), so it is not in the Meetings
  lists (web and iPhone), the meeting badges or Recently Deleted. **Nor is
  it a document** (owner, box round 1): no `doc_show` is sent for a call,
  so it is never auto-opened in the drawer, never a tab on the docs shelf,
  never in Recently closed or document search. Calls recorded before this
  rule are filtered at read time (shelf GET/PUT, cached-doc GET, and the
  client drops a call tab it still holds), and their chat cards are
  labelled as calls from the capture when the agent's store lacks the
  facts. The card in the chat is the way to replay a call.

The presence badge and composer identify **Off the record** calls.
The one-time audio and camera recording notice appears only for Everything.

Bridge side: `audio-bridge/live_recording.py` (the capture client — the
only place that has both directions as audio), `live_frames.py`;
proxy side: `proxy/parley/captureLive.ts`, `proxy/parley/liveRows.ts`.

## 11. Server extensions (advertised; used only when advertised)

A server may say what it can do beyond this protocol in `session.created`
/ `session.updated`, under `session.sage` (Sage,
github.com/jscholz/sage-realtime, does):

```json
{ "type": "session.created",
  "session": { "…": "…", "sage": { "capabilities": ["speak_control", "context_seed", "frames_clear", "idle_warning"],
                                   "max_session_seconds": 14400, "idle_seconds": 600 } } }
```

A server that advertises nothing is spoken to exactly as in §1–§10. For
one that does, per capability (`audio-bridge/live_protocol.py`, "Server
extensions"):

| Capability | The bridge | The server |
|---|---|---|
| `frames_clear` | sends `{"type":"sage.frames.clear"}` when the camera goes off (§9) | drops the frames it holds; answers `{"type":"sage.frames.cleared","dropped":N}` |
| `idle_warning` | passes `sage.idle_warning {seconds_left}` to the call ("Call ends in 60 s — Keep going"); Keep going sends `{"type":"sage.keepalive"}` | closes a call with no speech and no non-audio client event; warns first; ends with `sage.session_ending {reason: "idle"\|"max_seconds"}` and closes |
| `context_seed` | on a NEW connection of the same call, sends the call's recent lines as `conversation.item.create` messages (user `input_text`, assistant `text`, oldest first, ≤ ~2,000 tokens) BEFORE any audio; mic audio waits (held, at most 2 s for the server to say what it can do) | reads them as earlier turns; `sage.context_trimmed {dropped_items, kept_items, kept_tokens}` when it kept fewer |
| `speak_control` | meetings set `session.sage.speak` and `names` | gates replies and hand-overs, emits `sage.reply_held` / `sage.reply_dropped` |

For ordinary calls, `sage.session_ending` is not a dropped connection: the bridge does not
reconnect; it reports `live-state` `ended` with the reason, and the client
hangs up and says why.

### Sage 2.1 and client assists

Set `PARLEY_LIVE_URL=ws://127.0.0.1:18080/v1/realtime` when Sage runs on
the bridge host. The bridge retries a busy HTTP 503 with the existing
backoff and reconnect window. Each new socket starts a fresh generation.
Default calls retain legacy behavior on servers without `session.sage.protocol
= "sage.2"`. On Sage 2.1 the bridge sets `assists`, `units` and `speak`
before audio, checks the effective `session.updated` echo, restores mute
and quiet, seeds supported history, then drains buffered audio once.

Commands have a unique `event_id`. A queued outcome remains pending
until a terminal `sage.command`. Only `response.function_call_arguments.done`
dispatches `ask_agent`. The bridge retains its origin, command, utterance,
reply and call IDs. Sage reaps unanswered calls after 120 seconds.
An old socket's call ID cannot answer a new socket's call. Only
`sage.reply.done` with reason `completed` and source `model` can
trigger a check. Result and injection readbacks are excluded.

On Sage 2.1 the bridge defaults to client assists. Install the bridge
requirements with Python 3.11+ and Git available. The pinned `sage-assist`
client has no dependency on the Sage server or Torch. Set
`PARLEY_LIVE_ASSISTS=server` for hosted assistance on the next connection.
Explicit `client` requires sage.2.

Configure Deepgram STT and supply `PARLEY_PLATFORM_URL` and
`PARLEY_PLATFORM_TOKEN` for the Hermes `/v1/llm/chat/completions` relay.
The bridge passes the decider deadline as `timeout` in seconds. The Hermes
relay accepts positive numbers and caps the whole queued completion, including
JSON repair, at `PARLEY_LLM_RELAY_TIMEOUT` (default 300 seconds). A timeout
returns HTTP 504. Interrupted `sage.reply.done` log entries include the reply
ID, cause and Sage's acoustic evidence.

Microphone audio goes to Deepgram. Selected text goes to the relay for
decisions with `reasoning_effort=none`. When Sage requests an answer
check, the bridge sends its question through the same agent turn path
as a hand-over so the checker can consult the owner's records. Only
actual output transcripts create spoken lines.

`LiveSession` reads the socket once and passes ordered events to one
`sage_assist.Assist` per connection through `BridgeLink`. Streaming nova-3
uses the configured agent label and aliases. Deepgram result windows
can include seconds of leading silence. The bridge uses the midpoint
between first and last word timestamps on the `client_samples` clock
to supply `ExternalTranscripts` with the matching Sage utterance ID.
Assist owns voice filtering, address recognition, grants, delegation,
retries and checks.

Settings → Voice → Agent profile supplies up to eight aliases and
1,000 characters describing abilities. The agent name comes from the
deployment label. Without a name the bridge omits the profile.
`PARLEY_OWNER_LABEL` is optional. The profile uses `tell_model=none`.
Changes travel as `agent-profile` controls, with the latest values in
each new handshake. The bridge refreshes Deepgram hints after Sage
acknowledges a name change.

The pinned schemas and 24 server traces live under
`audio-bridge/tests/sage2/`. Run `pytest audio-bridge/tests/test_sage2.py`
to replay them and exercise the relay, STT and iPhone transport doubles.

### Meetings

A web meeting sends `mode: "live"`, the configured agent label in
`meeting`, `capture_id`, `chat_id` and `liveCallSave: "off"` in the RTC
offer. The proxy requires a recording meeting linked to that chat and
replaces the label with the one from the server profile. The bridge
disables separate call recording and sends each finalized assistant
line to both the meeting document and chat. Room transcripts feed the preview, the digest and reconnect context.
The meeting capture owns recording. While the camera is on, the web
client also sends §9 frames to the invited agent's channel for model
input and §6 hand-overs. Capture uploads and channel sends have separate
backlog limits. The captions-only peer gets no images.
The [iPhone meeting socket](../mobile/ios/MEETING_BRIDGE.md) carries PCM
and controls into the same session. See [Meeting live](MEETING_LIVE.md).

Meetings require `speak_control`. Hosted assists use `when_addressed`
with the configured aliases. Client assists use `never` and join
`sage.reply_held` to an accepted address by utterance in either order.
A name alone can introduce the next sentence. A direct address at the
start or between commas, or a trailing name after a comma, authorizes
one targeted `response.create` with the current `held_id`. A dropped,
replaced or expired hold cannot authorize another reply. The data
channel carries `live-reply-held` for a silent pulse.

`meeting-mute` flushes playback and uses the Assist mute setting on client-owned sessions.
Hosted Sage 2.1 sessions use `sage.mute`.
Older servers use cancellation and a speak setting change. Unmuting
restores name listening. Idle warnings trigger automatic keepalive.
At `max_seconds` the bridge silently opens a fresh socket, restores
speech settings and seeds recent context when supported.

**Owner disclosure.** Every meeting hand-over starts with a warning that
anyone in the room may have asked. The agent must put each sensitive line
on its own line starting with `PRIVATE:`, for example

```text
You're busy until four.
PRIVATE: The appointment is with your doctor.
```

The bridge removes marked lines before formatting or shortening the tool
result, including partial answers. With client assists, it substitutes
“I've put the details on the owner's screen.” The configured owner label
replaces “the owner” when provided. The full written answer stays
in chat with locked, highlighted notes. The owner can choose what to
share. This relies on the agent marking every private line. It does not
classify unmarked text or restrict who can read the chat.

## Older names

Accepted from the server, never sent:

| Older name | Read as |
|---|---|
| `response.audio.delta` | `response.output_audio.delta` |
| `response.audio.done` | `response.output_audio.done` |
| `response.audio_transcript.delta` | `response.output_audio_transcript.delta` |
| `response.audio_transcript.done` | `response.output_audio_transcript.done` |
| `conversation.item.created` | `conversation.item.added` |

## Checklist for a server

Must:

1. Accept the WebSocket at the configured URL; fail a bad key with 401/403.
2. Accept `session.update` as in §2 and reply `session.updated`.
3. Accept `input_audio_buffer.append` with 24 kHz mono PCM16, continuously.
4. Detect turns; send `input_audio_buffer.speech_started` when the user starts speaking.
5. Send `response.created`, `response.output_audio.delta` (24 kHz mono PCM16, with `response_id` and `item_id`), `response.done`.
6. Accept `response.cancel` and `conversation.item.truncate` at any time.
7. Announce function calls (§6) and accept `conversation.item.create` with a `function_call_output` followed by `response.create`.
8. Stay connected while a function result is outstanding.

Should: send `session.created`, `response.output_audio.done`, the
transcript events, `error` events with a readable `message`; accept an
`input_image` message item (§9) without an error.

`audio-bridge/tools/realtime_probe.py` checks a running server against
this list and prints PASS/FAIL per check (exit 0 when every "must"
passes). It needs nothing else of the bridge running; pass `--wav` with
real speech (16 or 24 kHz mono PCM16) so the server's turn detection has
something to detect, and `--image` for a real picture.

May ignore: `voice`, the transcription model name, `tool_choice`,
`output_modalities`, `content_index`, the `model` query parameter.

## What the client sees

### Client and bridge JSON inventory

The owners of the JSON contract are `audio-bridge/voice_protocol.py`,
`src/audio/realtime/voiceProtocol.ts` and `mobile/ios/ParleyNative/Core/VoiceProtocol.swift`.
All three read [the same examples](../contracts/voice-events-fixtures.json) in tests.
All three use their codecs in production. Web calls and meetings build messages
in wire order and decode incoming frames before dispatch. Unknown types and
extra fields are ignored. Older playout markers without a sample clock use
WebRTC sender statistics. The bridge forwards provider hold and drop extensions
intact.

Direction names the sender. DC means the WebRTC data channel for calls and
web meetings. Socket means the phone meeting WebSocket. Signaling covers
the HTTP live session handshake. Each row names the value of `type`.
A question mark marks a field that may be absent. Profile fields in the
handshakes have the same readers as `agent-profile`.

| Direction | Transport | Type | Fields | Readers and meaning |
|---|---|---|---|---|
| Client → bridge | Signaling | `offer` | `mode: live`, `sdp`, `chat_id?`, `conv_name?`, `session_id?`, `liveCallSave?`, `keyterms?`, `voice?`, `echoCancelled?`, `callCues?`, profile, `meeting?`, `capture_id?`, `recorder_ms?` | Signaling selects live mode and sets remote SDP. It reads nullable conversation name or legacy session ID, filters vocabulary, and stores the TTS voice (live provider voice comes from configuration). StartContext takes chat routing, echo status and who makes the call cues (`callCues`: `stream` from the iPhone app, `output` from the web, §Call cues). Live STT uses agent names for keyterms. Proxy and LiveConfig enforce saving (text by default, full or off, meetings off). Meeting fields follow the start row. |
| Bridge → client | Signaling | `answer` | `peer_id`, `sdp`, `mode` | Web and phone use peer ID for ICE and teardown and SDP for remote description. Web uses type, phone assumes answer. Neither needs the returned mode. |
| Client → bridge | Socket | `start` | `mode: live`, `liveCallSave: off`, `meeting`, `capture_id`, `chat_id`, `muted`, `continuous_pcm?`, `recorder_ms?`, `echoCancelled?`, profile | Proxy checks invitation, active capture and linked chat, replaces meeting and agent labels. MeetingSocket validates mode, save, IDs, label and initial mute. StartContext routes transcript to capture, aligns recorder offset (default 0 ms), sets identity and echo handling (default raw). VoiceSession uses mute and continuous PCM (default false) for audio gating and partial packets. |
| Bridge → client | Socket | `ready` | `speak_control` | Proxy opens binary forwarding on type. MeetingAgent requires true before audio or controls. This replaces the first ready state. |
| Bridge or proxy → client | Socket | `error` | `code` | MeetingAgent maps the code to a local failure reason. Bridge sends protocol or upstream, proxy can also refuse admission. |
| Client → bridge | Both | `agent-profile` | `agentLabel?`, `agentAliases?` (strings), `agentAbout?`, `meetingAgentSpeak?` | Identity updates label, alternate names, description and speak mode. Missing fields retain previous values. Speak mode is addressed (default) or free. A mode change alone is a valid patch. |
| Client → bridge | Both | `meeting-mute` | `muted` (boolean) | VoiceSession suppresses and cuts output while listening continues. |
| Client → bridge | DC | `barge` | — | Interrupts live playback. Shared with talk mode. |
| Client → bridge | DC | `live-audio-route` | `output` | iPhone reports `speaker`, `receiver`, `headphones`, `bluetooth` or `other`. Unknown strings decode as `other`. |
| Client → bridge | DC | `live-keepalive` | — | VoiceSession clears idle warning and requests continued listening. |
| Client → bridge | DC | `live-frame` | `id`, `part`, `parts`, `data` | Frame assembler groups by ID, orders zero-based pieces, checks count and decodes base64 JPEG (§9). |
| Client → bridge | DC | `live-camera-off` | — | VoiceSession clears camera backlog. |
| Client → bridge | Socket | `camera-frame` | `jpeg` | MeetingSocket rate and size checks a complete base64 JPEG and supplies frame ID and piece indices. |
| Client → bridge | Socket | `camera-off` | — | Same camera reset as DC. |
| Bridge → client | Both | `live-state` | `state`, `detail?` | Calls read connecting, ready, reconnecting, error (nonterminal), failed or ended and display detail (including idle or max_seconds). Web meeting reads terminal detail. Socket forwards reconnecting (relay flush), ready (reset mic count), failed and ended (leave). Phone meeting ignores detail. |
| Bridge → client | DC | `stt-down`, `stt-up` | — | Client-assist speech recognition is unavailable or has recovered. |
| Bridge → client | DC | `listening` | — | Web resets playout and signals readiness. Phone treats this as ready too. |
| Bridge → client | Both | `live-delegation` | `state`, `request?`, `detail?` | All clients use started, finished or failed for working status. Calls use failure detail. Meetings ignore detail. No client displays request from this frame. `answering` (calls only, since 2026-12-25): a hand-over's answer is about to be spoken; it never changes working status, and readers that predate it ignore it. Clients that play their own cues (`callCues: output`) sound them from `started` and `answering`; a client that declares no `callCues` is not sent `answering` (§Call cues). |
| Bridge → client | DC | `live-transcript` | `role`, `text`, `is_final`, `item_id`, `interrupted?`, `live_ask?` | Web speech store and phone call lines key user or assistant text by role and item, finalize and stop cut speech. Web meetings render assistant lines. Both attach live metadata. Phone meetings get text through history and SSE. |
| Bridge → client | DC | `live-recording` | `state`, `capture_id?`, `detail?` | Call panels use on/off and detail. Phone also stores capture ID and infers on from it if state is absent. Web requires explicit on. |
| Bridge → client | DC | `live-camera` | `state: dropped`, `dropped` | Both call UIs warn on state. Count is diagnostic only. |
| Bridge → client | DC | `live-idle-warning` | `seconds_left` | Call panels set deadline, falling back to 60 seconds for missing or nonpositive values. |
| Bridge → client | DC | `live-idle-cleared` | — | Call panels clear deadline. |
| Bridge → client | DC | `link-quality` | `state`, `stalled_s?` | Shared call indicator reads degraded or ok. Web diagnostics use stall duration. |
| Bridge → client | DC | `live-reply-held` | `held_id`, `held_seq`, `seq`, `utterance_id` (nullable), `expires_ms` | Web meeting pulses on type alone. No client consumes the forwarded provider fields. |
| Bridge → client | DC | `live-reply-dropped` | `held_id`, `seq`, `reason` | Forwarded for diagnostics. No client consumer. |
| Bridge → client | DC | `live-playout` | `reply_id` (string), `sent_ms`, `at_sample` | Web playback anchors cumulative sent time to the mic clock per reply. Web presence uses type alone. Phone calls answer each marker the same way (CallPlaybackReports: sent minus the receiver's jitter-buffer delay plus the time since the marker, never more than sent; the whole reply only after no marker for longer than the 200 ms marking interval; the heard part at that moment on `live-interrupted`, nothing for a reply that already played out; malformed markers ignored). |
| Bridge → client | Socket | `live-reply` | `reply_id` (positive UInt32), `playback_ack?` | MeetingRelay starts a group and requests reports only when ack is true. |
| Bridge → client | Socket | `live-reply-end` | `reply_id` | MeetingRelay finishes that group without cutting queued samples. |
| Bridge → client | Both | `live-interrupted` | DC has no fields. Socket requires `reply_id`. | Calls and web meetings stop speech and web playback estimates. MeetingRelay cuts just the named socket group. |
| Client → bridge | Both | `live-playback` | `reply_id`, `played_ms`, `at_sample`, `queued_ms?` | MeetingSocket maps numeric group to provider item. DC uses the item string directly. VoiceSession checks cumulative playback, 24 kHz mic sample position and queue duration before reporting. |

The transcript's `live_ask` object passes through to web LiveMeta and phone
LiveMetadata. The bridge sends `version: 1`, `live_call`, `generation`,
`kind: line`, nullable `utterance_id`, assistant `reply_id?` and user
`validated?` for grouping and validation. This nested version belongs to
transcript metadata. There is no separate client `hello` message. The
phone's hello is `start`. The provider greeting in §1 is on a different link.

The codecs keep wire keys, omit unknown envelope fields and return null
for unknown types. An offer can use a string or null for `conv_name`
(null starts a new call). A legacy `session_id` must be a string even
when a nonempty `conv_name` takes precedence. A nonempty legacy name
fills an absent, null or empty `conv_name`. Integer fields normalize
integral JSON numbers such as `1.0` to `1`.

The bridge sends no top-level version. Receiving ignores any envelope
version and reads known fields, including terminal and playback controls.
Strict decoding and encoding validate field shapes for the transport.
Only strict decoding reports unsupported versions, accepting absence or
numeric `1`. Encoders add no version. The nested `live_ask.version`
belongs to transcript metadata and is preserved. Shared fixtures marked
`synthetic` exercise compatibility and validation. The bridge sends integer
idle seconds and explicit recording states. For assistant transcripts
`item_id` equals `live_ask.reply_id` on the first connection and becomes
`c<N>:<reply_id>` on subsequent connections.

Swift preserves the existing UI fallbacks on receive. Foundation may
bridge numeric 0 and 1 to booleans, a zero reply ID reaches the playout
guard, and a missing recording state can be inferred from `capture_id`.
These fallbacks do not relax encoding checks. Phone profile notifications
forward only string `agentLabel`, `agentAbout` and `meetingAgentSpeak`
values and a string array for `agentAliases`. Unknown or mistyped keys
are discarded before sending.

The bridge receive policy checks nonblank meeting and chat names, capture
format and initial mute. Unknown socket controls and malformed starts cause
a protocol error and close 1002. Invalid playback reports are ignored on
both transports. Playback counters and socket group IDs must be JSON integers.
The transport still enforces readiness, authorization, limits and timing.

HTTP failures carry `error.message` and `error.type` (phone also accepts a
string error). Generic ICE and close requests use `peer_id`, plus
`candidate` with `candidate`, `sdpMid` and `sdpMLineIndex` for ICE.
These HTTP operations, binary audio and WebSocket ping/pong are outside
the event codec. See [phone framing](../mobile/ios/MEETING_BRIDGE.md).

`POST /v1/rtc/offer` with `mode: "live"` answers **501**
`live_not_configured` when `PARLEY_LIVE_URL` is unset. An offer without
a `chat_id` (a call opened before any chat exists) is accepted; in that
call `ask_agent` answers with an error, because there is no chat for the
request to land in.

## Sage microphone echo

Follow Sage’s [Integrating a client: audio](https://github.com/jscholz/sage-realtime/blob/main/docs/protocol/README.md#integrating-a-client-audio).
With `echo_cancel`, the iPhone meeting socket declares `raw`. Browser calls
and meetings declare `cancelled` when the WebRTC track confirms echo
cancellation and `raw` otherwise. The bridge checks the selected mode before
sending audio. With `playback_ack`, it reports playout against the server
item ID and the 24 kHz microphone clock. Sage handles echo cancellation and
Assist filters self-speech from raw microphone transcripts.

### Echo warm-up on cancelled-echo calls

The bridge plays no conditioning noise. For calls whose phone cancels echo
itself (`input.echo: cancelled`), the voice server runs its own warm-up
(`input.echo_warmup_ms`, server default about 4000, which the bridge does not
override), and it protects the first seconds of reply audio: the user cannot
interrupt by voice until about four seconds of reply audio have played in a
call. The iPhone reports the initial output on the events channel and each
change of output class after 300 ms of stability. When the output changes
mid-call, the bridge sends `sage.input.reset` with `reason: "audio-route"` to
re-arm the warm-up, only if the server advertised `echo_warmup`. The first
report of a call, a repeated report, meetings and raw-echo sessions send nothing.

During warm-up the agent's voice reaches the microphone almost unattenuated,
and the bridge's own speech-to-text hears it. `live_stt.Transcriber` feeds
every `sage.unit` to sage_assist's `TranscriptMatcher`, which remembers the
`evidence.warmup` seconds on the `client_samples` clock (the clock the
transcriber's line offsets already use, rebased at each speech-to-text stream
restart); a line with at least half its audio in those seconds is dropped
before it can join an utterance, logged once as `dropped (warm-up)`, and never
becomes a user row or decider input. While the warm-up is running, a line is
judged only after the units covering it have arrived; meetings and raw-echo
calls skip the gate.

### Greeting

Off by default since 2027-01-01: a call opens with the ready tone (§Call
cues) and the agent says nothing until spoken to; the server's warm-up then
falls on the first seconds of the first real answer (the voice server
needs nothing from Parley for that). `PARLEY_LIVE_GREETING=1` turns the
spoken line back on, as described below.

With the switch on, every call (never a meeting) opens with one short
spoken line, so that the warm-up above is spent on it rather than on the
caller's first request. Right
after the first connection of a call is set up (the `session.updated` that
confirms the settings), before any microphone audio is sent, the session sends
an ordinary `sage.inject {query: "Greet the caller in exactly these words",
content: <line>, expires_ms: 5000}`; the model speaks it verbatim as its first
reply (`source.kind: inject`), from about 1.3 s after connecting, for two to
three seconds. It goes out once per call: not on a reconnect to the server,
not on a resumed session, and not at all from a server that is not `sage.2`
or does not advertise `inject`. It is a normal agent line in the transcript,
writes no hand-over row and asks the agent nothing. Voice cannot interrupt it
(it plays inside the warm-up); cancel commands still stop it.

The lines live in `audio-bridge/greeting.py`: casual, three to seven words, no
agent name. A chat's first call in a bridge process gets a general line ("Hey,
what's up?"); a later call to the same chat an "again" line ("Hey again.
What's next?"); never the same line twice in a row for one chat (kept in
memory only). Morning and late-night lines exist but are used only when the
caller's own local hour is known, and the start message does not carry it yet
(the bridge's clock is wrong for a travelling user). No setting.

### Private simulated phone bench

From this checkout, run `scripts/audio-bench.sh` for the five raw meeting
scenarios, or pass names such as `scripts/audio-bench.sh meeting_handover`.
Copy `bench.local.env.example` to `bench.local.env`, edit the paths, and run
`. ./bench.local.env` in Bash before starting the benchmark.
Each scenario gets a separate Python process. Set `BENCH_PYTHON` (default `python3`) and `SAGE_ROOT` (default
`$HOME/code/sage-realtime`). Install SciPy and python-dotenv in that environment
or in `BENCH_DEPS` (default `/tmp/parley-bench/deps`). Set `UV_CACHE_DIR`
(default `$HOME/.cache/uv`) for offline Piper, `SAGE_BENCH_TTS_VOICE`
(default `$HOME/voices/en_US-amy-medium.onnx`) for its voice model, and
`BENCH_IR` (default `$HOME/bench/iphone-echo-path.npy`, empty to disable)
for a measured impulse response. Calls no longer open with a spoken
greeting, so replies count as scripted and `BENCH_LINE_OFFSET_S` (default 0)
is not needed. With `PARLEY_LIVE_GREETING=1` the greeting is reply 1 on the
call routes and a line timed from a reply counts it; then set
`BENCH_LINE_OFFSET_S` to start the script that many seconds later (lines at
fixed times, the scenario's inject and restart, and its length), so the
caller speaks after the greeting. 4 is enough; 0 has the caller talk over it.
The bench's call offer declares no `callCues`, so the bridge renders the
ready and answer cues into the audio the simulated phone plays.

The runner reads Deepgram and relay credentials from this checkout’s
`.env` in process. It requests `gpt-5.6-luna` by default. It checks Sage
on port 18080 immediately before each invitation and skips a non-idle
server. It binds a random loopback port with a private invitation path.
Only the local meeting handler receives the start message. The capture
URL stays on that listener. AgentTurns waits for the bench's delayed
answer for delegations and returns Confirmed for answer checks.
Scenario injections use LiveSession.command. No production proxy,
bridge listener or synthetic STT submissions are involved.

The transport observes upstream metadata in process and counts generated
samples before bridge buffering. Only websocket PCM enters the 24 kHz
FIFO. The bench renders in 20 ms blocks with the Swift prefill, timeout,
frame limit and per-ID cuts. Its microphone simulation, timing jitter,
playback counters and expectation checks remain active. It cannot model
iOS audio thread contention or hardware latency.

Inspect `/tmp/parley-bench/<scenario>/result.json` and its per-reply
`reply-*.wav` files. WAVs contain the samples played for each reply,
excluding idle time. Decision latency starts at the bridge transcript
and can include answer checks. Hand-over latency starts when the bench
supplies the answer. A scenario can pass its expectations with an
unfinished reply at the time limit. Check the individual durations,
termination reasons, cuts and evidence.
