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
The bridge skips the second-pass dictation buffer and dispatch listener.
The ordered `events` channel supplies user `transcript` events. Interim
words are grey until replaced by a final. No speakers are inferred.
Reloading clears the preview. The stored transcript comes from the
[meeting capture pipeline](CAPTURE_API.md).

The recorder owns the mic. Only a cloned track goes to WebRTC. Pause
or interruption tears down both previews, and resume uses the current
mic track. Stop releases the previews without waiting for the network.
A dropped peer or unavailable provider shows **Live transcript unavailable**.
Provider recovery can restore captions on an open peer.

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

The meeting chat shows spoken replies and collapsed requests to the
agent. Recent room speech can accompany a request for context. The owner
decides whether to share locked notes. They remain readable in chat,
including on synced devices and shared screens. See the
[meeting speech and privacy protocol](LIVE_VOICE.md#meetings).
