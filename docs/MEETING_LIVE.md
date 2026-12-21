# Meeting live preview on the web

On the empty chat screen, choose Audio or Video and press **Record a
meeting**. The browser remembers the choice on this device. Other start
paths stay audio-only. Video saves a JPEG per second with the same
meeting. Drag the preview, switch cameras where available, or turn off
the camera while audio continues.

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
