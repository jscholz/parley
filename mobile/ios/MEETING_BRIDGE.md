# iPhone meeting voice

The meeting menu shows an **Include agent** switch when the call menu offers Realtime (`live.configured` is true). The switch starts off. Landing starts use the choice saved in `parley.meetingJoin`. In-chat starts require a manual invitation. Without realtime voice, both the switch and in-meeting voice controls are hidden. The saved choice is preserved.

With realtime available, the recorder prepares the relay even when the switch is off so you can invite the agent mid-meeting. Only the recorder manages the audio session. The initial invitation selects device voice processing. Without an invitation the recorder starts raw. The first mid-meeting invitation seals the current AAC segment, reports an interruption for enabling echo cancellation and immediately attempts to re-acquire the mic. Mute, removal and re-invitation keep the processed graph. If processing fails, the recorder retries raw for the rest of the meeting, retaining the relay if possible. The journal and health field `capture_mode` identify `raw` or `voiceProcessed`.

One AVAudioEngine plays the 24 kHz source through its main mixer and taps the mic. Voice I/O uses that output as its echo reference. The processed tap is converted as needed to mono Float32 at its negotiated rate. The AAC writer and relay consume the same buffer. The session uses videoChat with AGC off and default ducking. Since chat mode implicitly permits HFP, the recorder requests the built-in mic and falls back to the raw session on an HFP route.

Each replacement graph waits for fresh written audio and repeats the invite cookie and socket handshake. In-flight replies are discarded. A refused invitation, missing speak control or socket failure ends participation and displays **Agent unavailable — <reason>** in the meeting bar. Recording continues. Invite again to retry.

## Connection and policy

Upgrade `GET /api/rtc/meeting` on the configured proxy origin over WSS (WS for local HTTP development). Use the normal authenticated session, including the proxy cookies. No query credentials or subprotocol. Authenticate before upgrade, returning HTTP 401 or 403 on failure. One socket represents one invitation on one recorder graph. No SDP, ICE, second recording, or audio backfill.

Before upgrade, GET the linked capture transcript with `X-Parley-Meeting: invite` through the normal authenticated HTTP session. The proxy returns 204 and sets a single-use HttpOnly cookie scoped to this path and capture for 30 seconds. Deployments enforce user authentication at the same trusted front door as the other capture routes.

The first client message is UTF-8 JSON text. All fields below except `echoCancelled` are required. Optional `agentAliases` (up to eight names of 64 characters) and `agentAbout` (up to 1000 characters) supply the synced profile.

```json
{"type":"start","mode":"live","capture_id":"cap_123_abcdef","chat_id":"parley:example","meeting":"Atlas","liveCallSave":"off","muted":false,"echoCancelled":true}
```

Only a JSON boolean `true` means the graph already cancels echo. With upstream echo support this requests `input.echo = "cancelled"` and omits `cleaned_audio`. False or missing (older clients) requests `"raw"` and retains the existing cleaned-audio opt-in. This setting belongs to the socket, independent of mute and profile changes.

Validate access to both resources, the active meeting capture, and its exact linked chat. Resolve the configured agent label server-side, with Agent as fallback. Use the existing live meeting policy, including address gating, private hand-overs, and forced saving off. Never speak private lines. Persist final assistant lines and hand-over metadata in the linked chat through normal history and SSE. The client uses that stream for text. Do not copy mic lines into chat or agent audio into the capture.

Require upstream speak_control. Within 15 seconds acknowledge with `{"type":"ready","speak_control":true}` or send `{"type":"error","code":"forbidden"}` (or another stable code) and close. Use 1008 for policy failures, 1002 for protocol errors, 1011 for upstream failures. No audio before ready. Respond to standard WebSocket pings. Server text messages must fit in 65536 bytes.

## Media and controls

* Client binary messages contain exactly 960 bytes of signed PCM16 little-endian, 24 kHz mono, 480 samples per message. Feed these to the live session in order. Recorder taps deliver bursts. Drop overload and never retransmit.
* Before each audible reply send `{"type":"live-reply","reply_id":1}`. IDs are strictly increasing positive UInt32 numbers per socket, including after upstream reconnects. Send paced binary messages of exactly 964 bytes, consisting of the ID as four **big-endian** bytes followed by one 960-byte PCM frame as above. An ID change only labels new samples. Previously buffered samples keep playing.
* The phone adds `"continuous_pcm":true` to start. In this mode, at an item transition within a response, send any remaining 1–479 samples under the old ID without padding (6–962 bytes including the header). Pad only a partial final packet at reply completion. Follow it or the last complete packet with `{"type":"live-reply-end","reply_id":1}`. Without this option, carry residual samples across items and retain fixed packet sizes.
* The recorder mixer pulls 24 kHz samples from a FIFO. Start at 100 ms of queued audio, reply end or a 160 ms timeout. On starvation supply silence and refill. At 500 packets discard the oldest whole packet and preserve any partially rendered head. Count and log losses. The proxy counts and logs newly dropped binary messages at 96,000 buffered bytes in either direction.
* When the live-reply message includes `"playback_ack":true`, client `{"type":"live-playback","reply_id":1,"played_ms":120,"at_sample":2880,"queued_ms":40}` reports cumulative playout for that socket reply. The presentation time is expressed as a zero-based sample index on the 24 kHz mic stream sent on this socket. Queue duration is optional. The bridge maps the socket ID to the Sage reply.
* Server `{"type":"live-interrupted","reply_id":1}` cancels only unrendered samples of that ID, even after a newer marker. A response cancellation names each affected ID. Client `{"type":"meeting-mute","muted":true}` flushes locally and requires remote cancellation, suppression of spoken output and continued listening. False permits only new replies. Honor the initial muted field before processing any input. Routes other than the built-in speaker use listening only.
* After ready, `{"type":"agent-profile","agentAliases":["Al"],"agentAbout":"read calendars"}` replaces the optional profile fields. The proxy owns the agent name.
* Optional client `{"type":"camera-frame","jpeg":"..."}` carries standard base64 JPEG without a URL prefix, at most 262144 decoded bytes and one frame per second. Accept client text messages up to 350000 bytes. Drop camera context on `{"type":"camera-off"}` or disconnect.
* Server `{"type":"live-state","state":"reconnecting"}` flushes local output. Preserve mute and numbering on recovery. States `failed` and `ended`, any error, or socket closure end participation. On close cancel upstream work, purge queued media, and release the peer without stopping the meeting. Normal client close uses 1000. A replacement graph requires a new handshake after fresh recorder data.

## Hardware gate

Compare a server without realtime voice (input only) with two realtime runs, one without an invitation and one with the agent invited. Record a continuous external timecode on a locked phone for 20 minutes. Address the agent at minutes 3, 10 and 17. Require three audible replies, no recursive or unsolicited turns, intelligible distant speech and zero gaps in tap sample times, acknowledged segments and decoded AAC markers. Check debug logs for graph generation, sample time, host time and frame count. Verify that the bridge receives continuous room sound during and after playback and that playout reports align with the mic. Use Mute agent to interrupt.

Exercise invite, mute mid-answer, removal, camera backgrounding, a stalled socket, offline uploads, A2DP, cable removal, and declined and answered calls. Check automatic recovery after actual OS microphone withdrawal separately and report lost samples. Never count an interrupted run as a zero-gap pass.
