# Meeting live preview on the web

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
Open **Meeting … (live)** in Docs to read along. Interim words appear
in grey until the final arrives. The reader follows new words when
scrolled to the bottom. Closing the drawer preserves the lines for
this recording. Reloading returns to the saved segment transcript.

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

On the ordered events channel, `meeting-correction` carries `text` and
a zero-based half-open range `[first, stop)` of nonempty user finals
on that peer. The reader replaces just those rows. Newer speech,
interims and rows from earlier peers survive. The document view is local
to the recording browser. The [capture pipeline](CAPTURE_API.md) still
supplies the saved text, including downloads and other devices.
On stop the saved transcript takes over, including speaker labels when
diarization succeeds and any agent speech picked up by the room mic.

## Recording and recovery

The recorder owns the mic. Only a cloned track goes to WebRTC. Pause
or interruption tears down both previews, and resume uses the current
mic track. Stop releases the previews without waiting for the network.
A dropped peer or unavailable provider shows **Live transcript unavailable**.
The reader falls back to the regular segment transcript. Provider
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
agent. Recent room speech can accompany a request for context. The owner
decides whether to share locked notes. They remain readable in chat,
including on synced devices and shared screens. See the
[meeting speech and privacy protocol](LIVE_VOICE.md#meetings).
