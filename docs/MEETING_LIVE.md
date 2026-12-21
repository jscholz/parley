# Shared live meeting transcripts

On the empty chat screen, open the caret beside **Record a meeting**
to choose Audio or Video. Press the main button to start. The browser remembers the choice on this device. Other start
paths start with audio only. Video saves a JPEG per second with the same
meeting. Drag the preview, switch cameras where available, or turn off
the camera while audio continues. The red recording pill lets you turn
the camera on or off in either mode. Its transcript dot turns green when
live transcription is running. Tap the pill or open **…** for the full
status and controls on a narrow screen.

Both modes follow **Live transcription**. With it enabled, a separate
`/api/rtc/offer` uses dictation's `mode: "stream"`, `captions_only: true`,
and the configured streaming speech provider and supported keyterms.
The bridge skips the dictation buffer and dispatch listener.
Open **Meeting … (live)** in Docs on any connected device. All readers
use the same server document, including after a reload. Scroll to the
bottom to follow new lines or scroll up to keep reading earlier text. Interim words
stay on the recording peer and are neither displayed nor saved.

The offer includes `capture_id` and `capture_offset_ms`, measured just
before sending as the recorder's current wall time minus its local
start. At offer receipt the bridge advances that offset with elapsed
monotonic time. Device and server clocks need no synchronization.
A new offer after pause or a peer switch includes the elapsed gap.
One-way signaling delay and speech recognition latency limit accuracy.
The first mic PCM starts the first window. Final arrival closes each
phrase, with streamed starts limited to the preceding ten seconds so
a long silence or outage cannot claim minutes of fallback text.

## Rolling corrections

With Live transcription enabled, both meeting peer modes opt in with
`meeting_pass: true`. The bridge already has the incoming mic PCM,
so it can run the configured batch STT before a recorder segment
seals. This adds batch provider calls. Only mic input goes to the
batch model, including in duplex meetings. No agent output track is mixed in.

The bridge groups short phrases into roughly ten seconds of audio.
Streaming finals have no sample timestamps, so their arrival marks
approximate phrase boundaries. Once ten more seconds of audio have
arrived, the bridge transcribes the settled passage as WAV. It keeps
at most 60 seconds of pending PCM and one batch request in flight
(20-second timeout). Overflow, missing batch support, empty results
and errors leave the streamed words intact. Peer teardown cancels work.

The bridge posts nonempty room finals independently of data channel
delivery. Deepgram streaming diarization supplies the dominant speaker
per result, displayed as Speaker 1, Speaker 2 and so on. Duplex input
and streaming providers without labels start with plain text.

Where supported the batch request returns speaker turns. The bridge
projects their starts onto the capture clock, sums overlap in milliseconds
for each batch and streaming speaker pair, and assigns the strongest
pairs first, one to one. Unmatched voices receive unused numbers in
order. With no streaming anchors or after a provider restarts, these
numbers are estimates and may refer to different people. A plain batch
provider supplies one corrected passage. The bridge replaces the covered
finals by peer and ordinal through the [capture API](CAPTURE_API.md).
The full speaker pass at stop has its own numbering.

## Recording and recovery

The recorder owns the mic. Only a cloned track goes to WebRTC. Pause
or interruption tears down both previews, and resume uses the current
mic track. Stop releases the previews without waiting for the network.
A dropped peer or unavailable provider shows **Live transcript unavailable**.
Previously stored words stay visible. The regular segment transcript fills
whole uncovered segments. Partial gaps can remain until stop. Uploads
are best effort with a bounded queue and never delay recording. Provider
recovery can restore captions on an open peer. The recording UI can
observe `parley:meeting-status` with detail `{ captureId, text }`.

Camera frames go directly to the capture over HTTP. Slow uploads drop
frames above the call camera's 256 KiB backlog threshold or at two
outstanding requests. There is no offline frame queue. Camera denial,
missing frames and caption failures leave audio recording and sync alone.

## Inviting the agent

When Realtime is configured, **〈agent name〉 joins** appears in the
same menu. It starts off and remembers the choice on this device
for starts from the empty chat. **Invite** and **Remove** in the recording
pill affect just this meeting. Anyone in the room can address the agent
by name, for example “redacted, when are we free?” The waveform in the pill
animates during replies and pulses quietly when Sage holds a reply.
Tap **Mute** to silence playback immediately and cancel the response.
While muted the agent still hears the room and captions continue. Tap
**Unmute** to return to answering by name. Remove the agent to disconnect.

Joining replaces the captions peer with one send/receive peer on a fresh
clone. Its input transcription feeds the same preview when Live
transcription is on. This avoids streaming the room twice. Removing the
agent or losing the live peer restores the captions peer if enabled and
available. Switching can briefly interrupt preview text. Saved audio and
camera uploads continue independently. While the agent is present, the same
JPEGs also go to the live voice model and recent images accompany
hand-overs, even when playback is muted. Turning the camera off clears
the images pending for hand-overs. The bridge never starts a second
capture for the voice.

The user's spoken request stays in the live document. The meeting
chat shows spoken replies and collapsed requests to the
agent. For a hand-over the bridge reads the tail of the linked capture's
stored transcript, falling back to recent peer speech if unavailable. The owner
decides whether to share locked notes. They remain readable in chat,
including on synced devices and shared screens. See the
[meeting speech and privacy protocol](LIVE_VOICE.md#meetings).
