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
client is `audio-bridge/live_voice.py`; a small server that satisfies it
is `audio-bridge/tests/fake_realtime.py`.

**Status.** Written from OpenAI's documentation as read on 2026-12-19
and tested against the fake server only. It has not been run against
OpenAI's service or any other real server.

## Setting it up

Environment of the audio bridge, read once at boot:

| Variable | Required | Meaning |
|---|---|---|
| `PARLEY_LIVE_URL` | yes | WebSocket URL of the server. `wss://api.openai.com/v1/realtime` for OpenAI, `ws://127.0.0.1:8000/v1/realtime` for a local one. `http(s)://` is read as `ws(s)://`. Unset = live voice off. |
| `PARLEY_LIVE_API_KEY` | no | Sent as `Authorization: Bearer <key>`. |
| `PARLEY_LIVE_MODEL` | no | Sent as the `model` query parameter (OpenAI: `gpt-realtime-2.1`). |
| `PARLEY_LIVE_VOICE` | no | Output voice (OpenAI: `marin`, `cedar`, …). |
| `PARLEY_LIVE_TRANSCRIBE_MODEL` | no | Model that transcribes the user's speech. Default `gpt-transcribe`; `none` asks for no transcription. |
| `PARLEY_LIVE_AGENT_TIMEOUT_S` | no | How long `ask_agent` waits for the agent. Default 300. |

In the app: the call button's menu has **Live voice**. With it on, Live
call on, and a server configured, the call button opens a live call;
otherwise calls are what they were.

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
  other handshake failure is retried.
- The server must answer WebSocket ping frames (the bridge pings about
  every 20 s and drops a connection that stops answering).
- The server should send `session.created` as its first event. The
  bridge does not wait for it.

## 2. Session configuration

Immediately after the socket opens the bridge sends one `session.update`:

```json
{
  "type": "session.update",
  "session": {
    "type": "realtime",
    "instructions": "<text; see INSTRUCTIONS in live_voice.py>",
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
- The bridge sends `session.update` once per connection and never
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

The microphone signal has had the browser's echo cancellation applied,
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
normal chat turn and waits for the reply, by default up to 300 s. The
connection stays open, audio keeps flowing, the user can keep talking
and the model can keep answering. A server must not close a session
because a function result is outstanding.

**The result.** Two messages, in this order:

```json
{ "type": "conversation.item.create",
  "item": { "type": "function_call_output", "call_id": "call_1", "output": "{\"reply\":\"…\"}" } }
```

```json
{ "type": "response.create" }
```

- `output` is a JSON string: `{"reply": "<the agent's final reply>"}`,
  or `{"error": "<why there is none>", "partial_reply"?: "…"}`. The
  reply is the agent's text as written (it may contain Markdown); the
  model is expected to put it into spoken form.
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

What Parley does with them today: each is forwarded to the client on the
call's data channel and written to the bridge log. They are **not** yet
stored in the chat. What the agent was asked through `ask_agent`, and
what it answered, is in the chat as an ordinary turn.

## 8. Errors and lifetime

```json
{ "type": "error", "error": { "type": "invalid_request_error", "code": "…", "message": "…", "param": null } }
```

- An `error` event does not end the session. The bridge shows `message`
  to the user and carries on.
- A `response.done` with `status: "failed"` is shown the same way
  (`status_details.error.message`).
- When the socket closes for any reason while the call is up, the bridge
  stops playback, reconnects with backoff (0.5 s doubling to 8 s),
  configures the new session as in §2, and carries on. **A new
  connection is a new conversation**: the bridge does not replay
  history. After six consecutive failed connections it gives up and
  tells the user.
- OpenAI ends a session after 60 minutes; that is handled as any other
  close.
- A function result that becomes ready after a reconnect is not sent
  (the new session never made the call). The agent's reply is in the
  chat.
- When the call ends the bridge closes the socket.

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
transcript events, `error` events with a readable `message`.

May ignore: `voice`, the transcription model name, `tool_choice`,
`output_modalities`, `content_index`, the `model` query parameter.

## What the client sees

On the call's data channel, in `live` mode:

| Envelope | When |
|---|---|
| `{type:'live-state', state, detail?}` | `connecting`, `ready`, `reconnecting`, `failed` (the bridge has given up), and `error` (something went wrong, the session continues). |
| `{type:'listening'}` | Once per (re)connection, when ready. |
| `{type:'live-transcript', role, text, is_final, item_id, interrupted?}` | Transcripts (§7). `interrupted` marks an assistant line the user cut short. |
| `{type:'live-interrupted'}` | Playback was cut because the user spoke. |
| `{type:'live-delegation', state, request?, detail?}` | `started`, then `finished` or `failed`. |

`POST /v1/rtc/offer` with `mode: "live"` answers **501**
`live_not_configured` when `PARLEY_LIVE_URL` is unset. An offer without
a `chat_id` (a call opened before any chat exists) is accepted; in that
call `ask_agent` answers with an error, because there is no chat for the
request to land in.
