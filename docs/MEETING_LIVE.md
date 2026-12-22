# Shared live meeting transcripts

Choose Audio or Video beside **Record a meeting**. Open the live meeting
in Docs on any connected device. All readers follow the same stored
document. Scroll up to read earlier turns or to the bottom to follow it.
The document opens on activation, even before any words are available.

## From local recording to shared text

The recorder owns the microphone. It seals an independently playable
file about every five seconds and keeps it locally until the server
acknowledges the upload. Pause seals a short unit. Uploads resume in
sequence after an outage, including a meeting started offline. Recognition
never gates recording. The time shown for a new line is the recorder's
start offset for that unit, even when it arrived hours later.

1. The proxy sends each uploaded file to batch STT over HTTP. It stores
   nonempty text against that sequence number and pushes the document.
   Older clients get one line per file, usually every 45 seconds.
2. With diarization enabled, a separate worker revisits about 30 seconds
   at a time once the newest processed unit starts at least 10 seconds
   beyond the window. It replaces the corresponding sequence range with
   speaker turns. It leaves newer lines alone. Empty results or failed
   corrections leave the original words available.
3. After uploads drain and stop commits, the normal full recording
   diarization replaces the live document. Its numbering is independent.
   If disabled or unsuccessful, the stored lines remain the transcript.

To carry speaker numbers forward, the proxy includes the last unit of
the previous corrected window as context followed by silence. It pairs
batch speakers with prior speakers by greatest total time overlap,
one to one. Context is excluded from the replacement. Turn ends are
estimated from the next start. Voices absent from the overlap can get
new numbers. These labels are estimates, especially across pauses.

The proxy uses the same HTTP speech providers and keyterms for all
devices. No streaming transcription peer is required. Live-call and
composer transcription settings do not control meeting uploads.
See the [capture API](CAPTURE_API.md) for recovery and storage.

## Camera and optional voice

Video saves JPEG frames at about one per second. Switch cameras or
turn video off from the preview or recording controls. Frames use the
same capture clock. The browser retries frames in order on subsequent
camera ticks, buffering up to 8 MiB in memory during an outage. Turning
off the camera, pausing or leaving the page drops any unsent frames.
Delivery is independent of the durable audio queue.

When Realtime is configured, choose **Joins** from the meeting menu
or invite the agent mid-meeting. Only then does WebRTC use a clone of
the microphone for voice and share camera images when available.
Address the agent by name. Mute silences playback and cancels a reply.
Remove disconnects the agent. Neither changes the recorder or transcript.
Spoken replies and collapsed requests appear in chat. For handovers the
bridge reads the linked meeting document, falling back to recent speech.
See [meeting speech and privacy](LIVE_VOICE.md#meetings).

## Sage microphone echo

Follow Sage’s [Integrating a client: audio](https://github.com/jredacted/sage-realtime/blob/c0abac2/docs/protocol/README.md#integrating-a-client-audio).
With `echo_cancel`, the iPhone meeting socket declares `raw`. Browser calls
and meetings declare `cancelled` when the WebRTC track confirms echo
cancellation and `raw` otherwise. The bridge checks the selected mode before
sending audio. With `playback_ack`, it reports playout against the server
item ID and the 24 kHz microphone clock. Sage handles echo cancellation and
Assist filters self-speech from raw microphone transcripts.
