"""
Live voice: a speech-to-speech model holds the call, and hands real work
to the user's agent.

    browser ⇄ WebRTC peer ⇄ this bridge ⇄ WebSocket ⇄ Realtime-compatible server

A third peer mode, ``live``, beside ``stream`` and ``talk``. There is no
STT or TTS provider in the path:

    mic track ──48 kHz──▶ 24 kHz mono PCM ──▶ input_audio_buffer.append
    response.output_audio.delta ──▶ 24 kHz PCM ──▶ PCMTrack ──▶ browser

The server detects turns and interruptions itself. When it reports that
the user has started speaking, the bridge drops everything still queued
for playback, tells the server how much of the reply was actually heard
and cancels the rest.

The model has one tool, ``ask_agent``. A call to it becomes an ordinary
turn in the chat (agent_turn.py); the agent's reply is returned as the
tool result and the model speaks it.

Wire names live in live_protocol.py; the contract a compatible server
must meet is docs/LIVE_VOICE.md.

Configuration (environment, read at boot):

    PARLEY_LIVE_URL       WebSocket URL of the server, e.g.
                          wss://api.openai.com/v1/realtime or
                          ws://127.0.0.1:8000/v1/realtime. Unset = live
                          voice is off.
    PARLEY_LIVE_API_KEY   optional; sent as ``Authorization: Bearer``
    PARLEY_LIVE_MODEL     optional; sent as the ``model`` query parameter
    PARLEY_LIVE_VOICE     optional; the session's output voice
    PARLEY_LIVE_TRANSCRIBE_MODEL
                          optional; model for transcribing the user's
                          speech (default gpt-transcribe, ``none`` = off)
    PARLEY_LIVE_AGENT_TIMEOUT_S
                          optional; how long ``ask_agent`` waits (300)

Data-channel envelopes this mode sends to the client:

    {type:'live-state', state:'connecting'|'ready'|'reconnecting'|'error'|'failed'|'ended', detail?}
                                            failed/ended are terminal: the client hangs up; 'ended'
                                            detail = why the server closed it ('idle' | 'max_seconds')
    {type:'listening'}                      once per (re)connection, on ready
    {type:'live-transcript', role:'user'|'assistant', text, is_final, item_id, interrupted?}
    {type:'live-interrupted'}               playback was cut because the user spoke
    {type:'live-delegation', state:'started'|'finished'|'failed', request?, detail?}
    {type:'live-recording', capture_id}     the call is being recorded (live_recording.py)
    {type:'live-camera', state:'forwarding'|'dropped', dropped?}   frame forwarding health
    {type:'live-idle-warning', seconds_left}  the server will close the call for silence
    {type:'live-idle-cleared'}              …no longer (speech, or Keep going)

And reads, besides the ones every call mode reads:

    {type:'live-frame', id, part, parts, data}   a camera frame in pieces (live_frames.py)
    {type:'live-camera-off'}                     the camera was turned off: forget its frames
    {type:'live-keepalive'}                      "Keep going" on the idle warning

Recording. Text captures keep the lines and call card. Explicit full
captures also keep audio and camera frames. Private calls have neither
a capture nor an agent connection.
"""

from __future__ import annotations

import asyncio
import base64
import collections
import json
import logging
import os
import re
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Deque, Dict, Mapping, Optional, Set, Tuple

import live_protocol as proto
from agent_turn import DEFAULT_TIMEOUT_S, AgentReply, AgentTurns
from catalogue import register_live_options
from live_frames import RECENT_FRAMES_KEPT, FrameAssembler, select_request_frames
from providers.base import ProviderError, ProviderField, ProviderInfo, safe_error_text, ws_connect

logger = logging.getLogger(__name__)

FRAME_MS = 20
FRAME_BYTES = proto.SAMPLE_RATE * FRAME_MS // 1000 * 2
# Up to five minutes of reply may sit queued: the model produces speech
# several times faster than it is spoken, and its reader must not block.
MAX_PLAYBACK_FRAMES = 5 * 60 * 1000 // FRAME_MS

CONNECT_TIMEOUT_S = 10.0
# A handshake refused with one of these means the server is up but full
# (Sage answers 503 when every conversation slot is taken).
BUSY_STATUSES = frozenset({503})
RECONNECT_BASE_S = 0.5
RECONNECT_MAX_S = 5.0
RECONNECT_WINDOW_S = 60.0
# Consecutive failed connections before the call is told the server is gone.
MAX_CONNECT_FAILURES = 16
# How long a finished function waits for the model to stop talking before
# its result is handed over anyway.
RESULT_WAIT_FOR_IDLE_S = 30.0
# A NEW connection of a call whose server re-reads the call so far
# (context_seed): mic audio waits (held, not dropped) until the server has
# said what it can do and the earlier lines are sent — at most this long.
SEED_WAIT_S = 2.0
HELD_AUDIO_MAX_CHUNKS = 200          # ~4 s of 20 ms mic frames
# Lines of the call kept for that re-read (the token budget cuts further).
SEED_LINES = 80
# After the session ended for good (server gone, busy, or it closed the
# call), how long the client gets to hear why before the bridge tears the
# peer down itself (mic, camera frames, recording all stop with it).
TERMINAL_GRACE_S = 5.0

DEFAULT_TRANSCRIBE_MODEL = "gpt-transcribe"
OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime"
OPENAI_REALTIME_MODEL = "gpt-realtime-2.1"
SAGE_URL_PLACEHOLDER = "wss://your-gpu-host:10443/v1/realtime"

TOOL_NAME = "ask_agent"

# What goes back to the speech model as the tool result: plain text (no
# Markdown) and at most this long. Servers read it out nearly verbatim
# and some cap it (the owner's duplex server at ~700 chars). The agent's
# FULL reply is in the chat as its normal turn either way.
MAX_SPOKEN_RESULT_CHARS = 700

# The call so far, prepended to an ask_agent request so the agent (which
# never sees the call's own lines in its context) knows what was said.
DIGEST_LINES = 12
DIGEST_MAX_CHARS = 1500

# What the speech model is told. Keep it short and plain: it is read by
# the model on every session, and by whoever builds a compatible server.
INSTRUCTIONS = (
    "You are the voice of the user's personal assistant. You are speaking with the user "
    "in a live call, so answer briefly and naturally, in the language they speak.\n"
    "Behind you is the user's agent. It has their files, memory, tools, accounts and the "
    "history of this chat. You have none of those.\n"
    f"Call {TOOL_NAME} whenever the user wants something done or looked up, asks about "
    "their own data, plans, messages or earlier conversations, or asks anything you are "
    "not sure of. Pass their request in full, in their words, with any detail the agent "
    "needs. Do not guess an answer the agent could give.\n"
    f"{TOOL_NAME} can take a while. Say in a few words that you are on it, then wait. When "
    "the answer arrives, say it in spoken form: short, no lists, links or formatting.\n"
    "Small talk and simple questions about what was just said you answer yourself."
)

PRIVATE_INSTRUCTIONS = (
    "This call is off the record. Answer briefly and naturally in the user's language. "
    "You have no access to the user's agent, tools, files, accounts or past chats. "
    "For requests requiring them, say briefly that you can't look that up off the record. "
    "Do not promise to check or guess."
)

TOOL = proto.function_tool(
    TOOL_NAME,
    "Hand a request to the user's agent and get its answer. The agent can use the "
    "user's tools, files, memory and accounts; it may take from seconds to minutes.",
    {
        "type": "object",
        "properties": {
            "request": {
                "type": "string",
                "description": "What the user wants, complete and self-contained, in their words.",
            },
        },
        "required": ["request"],
    },
)


@dataclass(frozen=True)
class LiveConfig:
    url: str = ""
    api_key: Optional[str] = None
    model: Optional[str] = None
    voice: Optional[str] = None
    transcribe_model: Optional[str] = DEFAULT_TRANSCRIBE_MODEL
    agent_timeout_s: float = DEFAULT_TIMEOUT_S
    # PARLEY_LIVE_RECORD=0 exists for tests and for a deployment that
    # has no proxy capture API; the call UI says when a call is recorded.
    record: bool = True
    save: str = "text"
    meeting: Optional[str] = None  # agent label

    @classmethod
    def from_env(cls, environ: Optional[Mapping[str, str]] = None, *, save=None, meeting=None) -> "LiveConfig":
        env = os.environ if environ is None else environ

        def get(name: str) -> Optional[str]:
            value = (env.get(name) or "").strip()
            return value or None

        transcribe = get("PARLEY_LIVE_TRANSCRIBE_MODEL") or DEFAULT_TRANSCRIBE_MODEL
        try:
            timeout = float(get("PARLEY_LIVE_AGENT_TIMEOUT_S") or DEFAULT_TIMEOUT_S)
        except ValueError:
            timeout = DEFAULT_TIMEOUT_S
        return cls(
            url=get("PARLEY_LIVE_URL") or "",
            api_key=get("PARLEY_LIVE_API_KEY"),
            model=get("PARLEY_LIVE_MODEL"),
            voice=get("PARLEY_LIVE_VOICE"),
            transcribe_model=None if transcribe.lower() == "none" else transcribe,
            agent_timeout_s=timeout,
            meeting=meeting,
            save="off" if meeting else (save if save in ("full", "off") else "text"),
            record=(get("PARLEY_LIVE_RECORD") or "1").lower() not in ("0", "false", "no", "off"),
        )

    @property
    def off_record(self) -> bool:
        # Meetings own their recording and use save=off on the voice socket.
        return self.save == "off" and not self.meeting

    @property
    def configured(self) -> bool:
        return bool(self.url)

    def ws_url(self) -> str:
        """The connection URL: http(s) is read as ws(s), and the model is
        added as ``?model=`` unless the URL already names one."""
        url = self.url
        if url.startswith("http://"):
            url = "ws://" + url[len("http://"):]
        elif url.startswith("https://"):
            url = "wss://" + url[len("https://"):]
        if self.model:
            parts = urllib.parse.urlsplit(url)
            query = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
            if not any(k == "model" for k, _ in query):
                query.append(("model", self.model))
                url = urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))
        return url

    def headers(self) -> Dict[str, str]:
        return {"Authorization": f"Bearer {self.api_key}"} if self.api_key else {}

    def host(self) -> str:
        """For log lines: where, never with what."""
        parts = urllib.parse.urlsplit(self.ws_url())
        return f"{parts.scheme}://{parts.netloc}{parts.path}"


class LiveSession:
    """One call's conversation with the Realtime-compatible server."""

    def __init__(self, peer, config: LiveConfig, track, agent: Optional[AgentTurns], send, recorder=None) -> None:
        self.peer = peer
        self.recorder = None if config.off_record else recorder
        self.config = config
        self._meeting_origin = time.monotonic() - peer.extra.get("recorder_ms", 0) / 1000
        self.client = os.getenv("PARLEY_LIVE_ASSISTS") != "server"
        self.sage2 = self.quiet = False
        self.effective = {}
        self._last_seq = 0
        self.commands = {}
        self.replies = {}
        self.admissions = {}
        self._final_lines = set()
        self._meeting_transcripts = {}
        self.reply_utterances = {}
        self._reply_first_sample = {}
        self.link = self.stt_spec = None
        self.meeting_muted = False
        self._speak_updates = collections.deque(maxlen=64)
        self._mute_lock = asyncio.Lock()
        self.track = track
        from live_dump import LiveDump
        self.dump = LiveDump(peer.peer_id, enabled=bool(config.meeting) or config.save == "full")
        self.playout_item = None
        self.input_samples = 0
        self.previous_item = None
        self.playout_ms = 0
        self.agent = None if config.off_record else agent
        self._send_dc = send
        self._ws = None
        self._generation = 0            # bumps on every (re)connection
        self._session_ready = asyncio.Event()
        self._ready = False
        self._active_response: Optional[str] = None
        self._idle = asyncio.Event()
        self._idle.set()
        # Audio of these responses is dropped: they were interrupted and
        # their remaining deltas may still be in flight.
        self._muted: Set[str] = set()
        self._audio_item: Optional[str] = None   # item whose audio is being played
        self._audio_item_frames = 0
        self._socket_track = hasattr(track, "continuous_pcm")
        self._audio_response = None
        self._tail = bytearray()                 # partial frame awaiting more audio
        self._seen_calls: Set[str] = set()
        self._tool_tasks: Set[asyncio.Task] = set()
        self._user_partial: Dict[str, str] = {}
        self._assistant_partial: Dict[str, str] = {}
        self._interrupted_items: Set[str] = set()
        self._last_touch = 0.0
        self._last_state: Optional[Dict[str, Any]] = None
        self._unannounced = False
        # Recording + digest: when each item was first heard of (capture
        # clock), and the last final lines of the call.
        self._item_t: Dict[str, int] = {}
        self._lines: Deque[Tuple[str, str]] = collections.deque(maxlen=DIGEST_LINES)
        # Camera frames: pieces from the client, one forward in flight.
        self._frames = FrameAssembler()
        # The last few frames (t_ms, jpeg) — what an ask_agent request
        # carries (live_frames.select_request_frames).
        self._recent_frames: Deque[Tuple[int, bytes]] = collections.deque(maxlen=RECENT_FRAMES_KEPT)
        self._frame_inflight = False
        self.frames_forwarded = 0
        self.frames_dropped = 0
        self.frames_forgotten = 0
        self._dropped_reported = 0
        self._connections = 0
        # What the server said it can do beyond the protocol (session.sage);
        # per connection, empty for any server that says nothing.
        self._caps = proto.ServerExtensions()
        self._caps_seen = False
        # The call's final lines across connections, for re-seeding a new
        # connection (context_seed). Oldest first.
        self._seed_lines: Deque[Tuple[str, str]] = collections.deque(maxlen=SEED_LINES)
        self.seed_items_sent = 0
        self.seed_trimmed = 0
        # Mic audio waits here while a new connection is being seeded.
        self._audio_open = True
        self._held_audio: Deque[bytes] = collections.deque(maxlen=HELD_AUDIO_MAX_CHUNKS)
        # The server closed the session on purpose (sage.session_ending).
        self._ending: Optional[str] = None
        self._idle_warned = False
        # Bumps on every camera-off: an ask_agent request snapshots frames
        # under one value and sends them only if it is unchanged.
        self._camera_gen = 0
        self.frames_cleared_server = 0

    # ── outbound helpers ──────────────────────────────────────────────

    def _dc(self, payload: Dict[str, Any]) -> bool:
        """Send one envelope; False when the data channel is not open."""
        try:
            return bool(self._send_dc(self.peer, payload))
        except Exception:  # the data channel is best-effort
            return False

    def _state(self, state: str, detail: str = "") -> None:
        payload: Dict[str, Any] = {"type": "live-state", "state": state}
        if detail:
            payload["detail"] = detail
        sent = self._dc(payload)
        if state != "error":  # an error is an event; the others are where we are
            self._last_state = payload
            if not sent:
                self._unannounced = True
        logger.info("[live] peer %s state=%s%s", self.peer.peer_id, state, f" ({detail})" if detail else "")

    def on_data_channel_open(self) -> None:
        """The client's data channel usually opens AFTER the model server
        has answered (a local WebSocket beats DTLS + SCTP), so what was
        announced so far went nowhere. Say where we are now."""
        self._unannounced = True
        self.announce_if_needed()

    def announce_if_needed(self) -> None:
        """Deliver the current state (and the listening cue) if an earlier
        attempt found the data channel closed. Also called from the mic
        pump: depending on the aiortc version the channel is not yet
        writable when it is first handed to us."""
        if not self._unannounced:
            return
        if self._last_state is not None and not self._dc(self._last_state):
            return
        if self._ready:
            self._dc({"type": "listening"})
        self.announce_recording()
        self._unannounced = False

    def announce_recording(self) -> None:
        """Tell the client whether this call is being recorded (the call
        UI's indicator). Sent when the capture opens and again whenever
        the data channel (re)opens."""
        rec = self.recorder
        payload: Optional[Dict[str, Any]] = None
        if rec is None:
            payload = {"type": "live-recording", "state": "off"}
        elif rec.capture_id and not rec.failed:
            payload = {"type": "live-recording", "state": "on", "capture_id": rec.capture_id}
        elif rec.failed:
            payload = {"type": "live-recording", "state": "off", "detail": "the recording could not be started"}
        if payload is not None and not self._dc(payload):
            # The channel could not carry it (not open yet, or reopening):
            # the mic pump's announce_if_needed tries again (live #4).
            self._unannounced = True

    def scope(self):
        return dict(version=1, live_call=self.peer.peer_id, generation=self._generation)

    async def command(self, kind, **fields):
        import uuid
        event = dict(type=kind, event_id=uuid.uuid4().hex, **fields)
        self.commands[event["event_id"]] = (event, {})
        await self._send(event)
        return event["event_id"]

    async def _send(self, event: Dict[str, Any]) -> bool:
        ws = self._ws
        if ws is None:
            return False
        try:
            # Match ordered setting echoes to the mode at send time, including
            # profile/mute updates interleaved with quick mode changes.
            if self.config.meeting and self.sage2 and event.get("type") == proto.C_SESSION_UPDATE:
                self._speak_updates.append(self.meeting_speak())
            await ws.send(json.dumps(event))
            return True
        except Exception:
            return False

    async def send_audio(self, pcm: bytes) -> None:
        """Mic audio, already 24 kHz mono. Dropped while disconnected; held
        (in order, bounded) while a new connection is being seeded."""
        if self._ws is None or not pcm:
            return
        if not self._audio_open:
            self._held_audio.append(pcm)
            return
        await self._append(pcm)

    async def _append(self, pcm):
        link = self.link
        if await self._send(proto.audio_append(pcm)):
            self.input_samples += len(pcm) // 2
            self.dump.record("mic", pcm)
            if link and link is self.link:
                link.stt.feed(pcm)

    def _mark_answered(self, item):
        """Tell speech-to-text when the reply to an utterance started to play (needs both the reply's
        first frame and Sage's reply → utterance link, which arrive in either order)."""
        uid, sample = self.reply_utterances.get(item), self._reply_first_sample.get(item)
        stt = getattr(self.link, "stt", None) if self.link else None
        if stt and uid and sample is not None:
            stt.answered(uid, sample)

    @property
    def wants_playback(self):
        return self.dump.active or self._caps.has("playback_ack")

    def sent_frame(self, item, pcm, *, socket=False):
        self.dump.record("audio", pcm, item)
        if item != self.playout_item:
            self.previous_item = self.playout_item
            self.playout_item = item
            self.playout_ms = 0
            # The first audio of this reply leaves now, on the mic's sample clock.
            self._reply_first_sample[item] = self.input_samples
            if len(self._reply_first_sample) > 64:
                del self._reply_first_sample[next(iter(self._reply_first_sample))]
            self._mark_answered(item)
        self.playout_ms += 20
        # Send progress every 200 ms and at queue drain, including short replies.
        if (not socket and self.wants_playback
                and (self.playout_ms % 200 == 20 or not self.track.queued_frames())):
            self._dc(dict(type="live-playout", reply_id=item, sent_ms=self.playout_ms, at_sample=self.input_samples))

    async def playback(self, report):
        item = report.get("reply_id")
        if not item or (not self._socket_track and item not in (self.playout_item, self.previous_item)):
            return
        fields = {k: report.get(k) for k in ("played_ms", "at_sample", "queued_ms") if k != "queued_ms" or k in report}
        if any(type(v) is not int or v < 0 for v in fields.values()):
            return
        self.dump.record("report", report)
        if self._caps.has("playback_ack"):
            if self.link:
                await self.link.assist.playback(item, **fields)
            else:
                await self._send(dict(type="sage.playback", reply_id=item, **fields))

    # ── connection lifecycle ──────────────────────────────────────────

    async def run(self) -> None:
        failures = 0
        deadline = None
        busy = False
        self._state("connecting")
        try:
            while not self.peer.closed:
                remaining = deadline - time.monotonic() if deadline else CONNECT_TIMEOUT_S
                if remaining <= 0:
                    self._state("failed", "the live voice server is busy with other calls" if busy
                                else "the live voice server is not reachable")
                    return
                busy = False
                try:
                    ws = await asyncio.wait_for(
                        ws_connect(self.config.ws_url(), self.config.headers(), max_size=2**24),
                        min(CONNECT_TIMEOUT_S, remaining),
                    )
                except asyncio.CancelledError:
                    raise
                except ProviderError as e:
                    if e.kind == "auth":
                        self._state("failed", f"the live voice server refused the connection (HTTP {e.status})")
                        return
                    failures += 1
                    busy = e.status in BUSY_STATUSES
                    logger.warning("[live] peer %s connect refused: HTTP %s%s", self.peer.peer_id, e.status,
                                   " (busy)" if busy else "")
                    if busy and failures >= MAX_CONNECT_FAILURES:
                        self._state("failed", "the live voice server is busy with other calls")
                        return
                except Exception as e:
                    failures += 1
                    logger.warning(
                        "[live] peer %s cannot reach %s: %s",
                        self.peer.peer_id, self.config.host(), type(e).__name__,
                    )
                else:
                    connected_at = time.monotonic()
                    await self._serve(ws)
                    if self.peer.closed:
                        return
                    if self.config.meeting and self._ending == "max_seconds":
                        deadline = None
                        failures = 0
                        continue
                    if self._ending:
                        # The server closed the call on purpose (idle, its
                        # time limit): the call is over, not dropped.
                        self._state("ended", self._ending)
                        return
                    # A session that lasted is not part of a failing streak.
                    if time.monotonic() - connected_at > 5.0:
                        failures = 0
                        deadline = None
                    failures += 1
                if deadline is None:
                    deadline = time.monotonic() + RECONNECT_WINDOW_S
                if failures >= MAX_CONNECT_FAILURES:
                    self._state("failed", "the live voice server is not reachable")
                    return
                delay = min(RECONNECT_MAX_S, RECONNECT_BASE_S * (2 ** max(0, failures - 1)))
                remaining = deadline - time.monotonic()
                if delay >= remaining:
                    await asyncio.sleep(max(0, remaining))
                    continue
                self._state("reconnecting", f"retrying in {delay:.1f}s")
                await asyncio.sleep(delay)
        finally:
            self._flush_meeting_transcripts()
            self.dump.close()
            for task in list(self._tool_tasks):
                task.cancel()
            await self._close_ws()
            self._finish_recording()
            if not self.peer.closed and (self._last_state or {}).get("state") in ("failed", "ended"):
                self._end_peer_later()

    def _end_peer_later(self) -> None:
        """The session is over for good but the peer is not: the client is
        told (live-state failed/ended) and hangs up; if it does not within
        TERMINAL_GRACE_S, the bridge ends the peer itself so no microphone
        or camera keeps flowing into a call with nobody on the other end
        (duplex #10)."""
        close = getattr(self.peer, "close", None)
        if close is None:
            return

        async def end() -> None:
            await asyncio.sleep(TERMINAL_GRACE_S)
            if not self.peer.closed:
                logger.info("[live] peer %s session over (%s); closing the peer",
                            self.peer.peer_id, (self._last_state or {}).get("detail") or "-")
                try:
                    await close()
                except Exception:
                    logger.debug("[live] peer close failed", exc_info=True)

        task = asyncio.ensure_future(end())
        _CLOSING.add(task)
        task.add_done_callback(_CLOSING.discard)

    def _finish_recording(self) -> None:
        """The call is over (hung up, failed, or the server gave up): close
        its capture. Detached, so a peer teardown that cancelled us does
        not cancel the upload of the last segment."""
        rec, self.recorder = self.recorder, None
        if rec is None:
            return
        rec.note({"counters": {
            "frames_forwarded": self.frames_forwarded,
            "frames_forgotten_camera_off": self.frames_forgotten,
            "frames_dropped_model": self.frames_dropped,
            "frames_abandoned_client": self._frames.abandoned,
            "frames_rejected": self._frames.rejected,
            "connections": self._connections,
            "frames_cleared_server": self.frames_cleared_server,
            "context_seed_items": self.seed_items_sent,
            "context_seed_trimmed": self.seed_trimmed,
        }})
        reason = "hung up" if self.peer.closed else str((self._last_state or {}).get("detail") or "the live session ended")
        task = asyncio.ensure_future(rec.close(reason))
        _CLOSING.add(task)
        task.add_done_callback(_CLOSING.discard)

    # ── camera frames ─────────────────────────────────────────────────

    def on_frame_message(self, msg: Dict[str, Any]) -> None:
        """A piece of a camera frame from the client's data channel."""
        frame = self._frames.feed(msg)
        if frame is None:
            return
        t_ms = self._clock_ms()
        if self.recorder is not None and self.config.save == "full":
            # Every frame is kept. What a request to the agent carries
            # comes from these recorded copies: a frame the recorder had
            # to drop is not offered either.
            if self.recorder.add_frame(frame.jpeg, t_ms):
                self._recent_frames.append((t_ms, frame.jpeg))
        elif self.config.meeting or self.config.save == "full":
            # Agent attachments can persist in chat. Other calls send
            # images only to the voice model, never to the agent.
            self._recent_frames.append((t_ms, frame.jpeg))
        if self._ws is None or not self._ready or self._frame_inflight:
            # The model link is down or still busy with the previous
            # frame: drop this one (a newer one comes in a second).
            self.frames_dropped += 1
            self._report_drops()
            return
        self._frame_inflight = True
        task = asyncio.ensure_future(self._forward_frame(frame.b64))
        self._tool_tasks.add(task)
        task.add_done_callback(self._tool_tasks.discard)

    def on_camera_off(self) -> None:
        """The user turned the camera off (the call goes on). No frame taken
        before now may reach the agent afterwards: the recent frames an
        ask_agent request would carry are dropped, and so is any frame
        still arriving in pieces. The recording keeps what it recorded
        (that is the call's record, not the agent's context).

        The model server keeps its own copies: one that advertises
        ``frames_clear`` is asked to drop them (live_protocol.frames_forget);
        any other is not (the OpenAI protocol has no way to)."""
        dropped = len(self._recent_frames)
        self._recent_frames.clear()
        self._frames.forget()
        self._camera_gen += 1           # requests already waiting lose their frames too
        self.frames_forgotten += dropped
        forget = proto.frames_forget(self._caps)
        if forget is not None and self._ws is not None:
            task = asyncio.ensure_future(self._send(forget))
            self._tool_tasks.add(task)
            task.add_done_callback(self._tool_tasks.discard)
        logger.info("[live] peer %s camera off: %d recent frame(s) forgotten", self.peer.peer_id, dropped)

    def meeting_speak(self):
        if self.peer.extra.get("meetingAgentSpeak") == "free":
            return "always"
        return "never" if self.client else "when_addressed"

    def _meeting_options(self):
        from live_assist import profile
        p = profile(self)
        names = list(p.names) if p else ["Agent"]
        return {"speak": "never" if self.meeting_muted and not self.sage2 else self.meeting_speak(), "names": names}

    async def set_meeting_mute(self, muted: bool) -> None:
        if not self.config.meeting and not self.sage2:
            return
        async with self._mute_lock:
            self.meeting_muted = muted
            if self.sage2:
                if muted:
                    if self.config.meeting and (self._active_response or self.track.queued_frames()):
                        logger.info("[live] reply ended: meeting mute source=local")
                    if self._active_response:
                        self._muted.add(self._active_response)
                    self._flush_playback()
                if self.link:
                    await self.link.assist.mute(muted)
                else:
                    await self.command(proto.C_SAGE_MUTE, on=muted)
                return
            if not self._caps.has(proto.CAP_SPEAK_CONTROL):
                return  # next handshake uses the current setting
            if muted:
                active = self._active_response
                await self.interrupt("meeting mute")
                if not active:
                    await self._send(proto.response_cancel(None))
            await self._send({"type": proto.C_SESSION_UPDATE, "session": {"sage": self._meeting_options()}})

    def on_keepalive(self) -> None:
        """"Keep going" on the idle warning: tell the server someone is
        still here (only one that has an idle close takes the message)."""
        msg = proto.keepalive(self._caps)
        if msg is not None and self._ws is not None:
            task = asyncio.ensure_future(self._send(msg))
            self._tool_tasks.add(task)
            task.add_done_callback(self._tool_tasks.discard)
        self._clear_idle_warning("keep going")

    def _clear_idle_warning(self, why: str) -> None:
        if self._idle_warned:
            self._idle_warned = False
            self._dc({"type": "live-idle-cleared"})
            logger.info("[live] peer %s idle warning cleared (%s)", self.peer.peer_id, why)

    def _clock_ms(self) -> int:
        """The call's clock: the recording's when there is one (so a frame's
        time here is its frames/<t_ms>.jpg name), else monotonic."""
        if self.recorder is not None:
            return self.recorder.t_ms()
        return int(time.monotonic() * 1000)

    def request_attachments(self) -> list:
        """The camera frames an ask_agent request carries, as ordinary
        image attachments (the shape the web client sends for a picked
        image: proxy /api/parley/messages → the agent's usual path)."""
        out = []
        for t_ms, jpeg in select_request_frames(list(self._recent_frames), self._clock_ms()):
            out.append({
                "type": "image", "mimeType": "image/jpeg", "fileName": f"camera-{t_ms}.jpg",
                "content": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode("ascii"),
            })
        return out

    async def _forward_frame(self, b64: str) -> None:
        try:
            if await self._send(proto.input_image_item(b64)):
                self.frames_forwarded += 1
            else:
                self.frames_dropped += 1
        finally:
            self._frame_inflight = False

    def _report_drops(self) -> None:
        # One envelope per ten dropped frames: enough for the client to
        # say "the model is not keeping up", never a flood.
        if self.frames_dropped - self._dropped_reported >= 10:
            self._dropped_reported = self.frames_dropped
            self._dc({"type": "live-camera", "state": "dropped", "dropped": self.frames_dropped})

    async def _close_ws(self) -> None:
        ws, self._ws = self._ws, None
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass

    async def _serve(self, ws) -> None:
        """One connection: configure, then read until it ends."""
        self._flush_meeting_transcripts()
        self._generation += 1
        self._connections += 1
        if self._connections > 1 and self.recorder is not None:
            # One call = one capture; a new connection is a new
            # conversation for the model, so the manifest says where.
            self.recorder.note({"reconnect": {"t_ms": self.recorder.t_ms(), "connection": self._connections}})
        # Everything keyed by the server's ids belongs to ONE connection: a
        # server may number items and calls from 1 again (live #5).
        self._item_t.clear()
        self._interrupted_items.clear()
        self._user_partial.clear()
        self._assistant_partial.clear()
        self._seen_calls.clear()
        self._caps = proto.ServerExtensions()
        self._caps_seen = False
        self._ending = None
        self._idle_warned = False
        self._ws = ws
        self._ready = False
        self._active_response = None
        self._idle.set()
        self._muted.clear()
        self._reset_playback()
        self._held_audio.clear()
        # A reconnect with something to re-read holds the mic until the
        # server has said whether it takes earlier turns (context_seed).
        self._audio_open = False
        self.playout_item = None
        self.input_samples = 0
        self.previous_item = None
        self._speak_updates.clear()
        self.sage2 = False
        self.commands.clear()
        self.replies.clear()
        self.admissions.clear()
        self._final_lines.clear()
        self.reply_utterances.clear()
        self.effective = {}
        self._last_seq = 0
        logger.info(
            "[live] peer %s connected to %s model=%s voice=%s",
            self.peer.peer_id, self.config.host(), self.config.model or "<server default>",
            self.config.voice or "<server default>",
        )
        try:
            try:
                hello = proto.parse(await asyncio.wait_for(ws.recv(), SEED_WAIT_S)) or {}
            except asyncio.TimeoutError:
                hello = {}  # ordinary servers may wait for session.update
            self._on_extensions(hello)
            if hasattr(self.track, "on_live_frame"):
                self.track.on_live_frame = self.sent_frame if self.wants_playback else None
            if self.config.meeting and not self._caps.has(proto.CAP_SPEAK_CONTROL):
                self._ending = "Meeting speak control unavailable"
                return
            # Legacy Realtime servers have no assist negotiation. Explicit
            # client mode still fails closed when sage.2 is unavailable.
            self.sage2 = (hello.get("session", {}).get("sage") or {}).get("protocol") == "sage.2"
            if not os.getenv("PARLEY_LIVE_ASSISTS"):
                self.client = self.sage2
            meeting = self._meeting_options() if self.config.meeting else None
            try:
                settings = proto.sage_settings(hello, self.client, meeting)
            except ValueError as exc:
                self._ending = str(exc)
                return
            if settings:
                from dataclasses import asdict
                from live_assist import profile
                if p := profile(self):
                    settings["profile"] = asdict(p)
                if self.meeting_muted:
                    settings["mute"] = True
            mode = None
            if self._caps.has("echo_cancel"):
                mode = "cancelled" if self.peer.extra.get("echo_cancelled") else "raw"
            # Opt-in until the acceptance loop has run against a server that offers it.
            self._cleaned_audio = (mode == "raw" and self._caps.has(proto.CAP_CLEANED_AUDIO)
                                   and os.getenv("PARLEY_STT_CLEANED", "0") == "1")
            update = proto.session_update(
                instructions=PRIVATE_INSTRUCTIONS if self.config.off_record else INSTRUCTIONS,
                tools=[] if self.config.off_record else [TOOL], voice=self.config.voice,
                transcription_model=None if self.client else self.config.transcribe_model,
                sage=settings or meeting, echo=mode, cleaned_audio=self._cleaned_audio,
            )
            await ws.send(json.dumps(update))
            if not self.sage2 and not meeting and not mode:
                await self._seed_then_open_audio()
            if self.sage2 or mode:
                echo = proto.parse(await asyncio.wait_for(ws.recv(), CONNECT_TIMEOUT_S))
                if not echo or echo.get("type") != proto.S_SESSION_UPDATED:
                    raise ValueError("missing Sage settings")
                if mode:
                    inputs = echo["session"]["sage"].get("input", {})
                    actual = inputs.get("echo")
                    logger.info("[live] peer %s input.echo=%s requested=%s", self.peer.peer_id, actual, mode)
                    if actual != mode:
                        raise ValueError("unexpected Sage input echo")
                    if "cleaned_audio" in inputs and inputs["cleaned_audio"] is not self._cleaned_audio:
                        raise ValueError("unexpected Sage cleaned_audio setting")
                await self._on_event(echo)
            async for raw in ws:
                event = proto.parse(raw)
                if event is not None:
                    await self._on_event(event)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("[live] peer %s connection lost: %s", self.peer.peer_id, type(e).__name__)
        finally:
            if self.link:
                logger.info("[live] peer %s speech-to-text summary %s", self.peer.peer_id, self.link.stt.stats)
                await self.link.aclose()
                self.link = None
            self._held_audio.clear()
            self._audio_open = True
            self._ws = None
            self._ready = False
            self._session_ready.clear()
            self._active_response = None
            self._idle.set()
            # Whatever was queued belongs to a conversation that is gone.
            self._flush_playback()
            try:
                await asyncio.wait_for(ws.close(), 2.0)
            except (Exception, asyncio.CancelledError):
                pass

    # ── a new connection: re-read the call, then the mic ──────────────

    async def _seed_then_open_audio(self) -> None:
        lines = list(self._seed_lines)
        if self.config.meeting:
            lines.append(("user", "You are in a meeting with several people. A live meeting transcript exists. "
                          "Use ask_agent to have the agent read or search it."))
        items = proto.context_seed(self._caps, lines)
        for item in items:
            if not await self._send(item):
                break
            self.seed_items_sent += 1
        if items:
            logger.info("[live] peer %s re-read the call to the new connection: %d line(s)",
                        self.peer.peer_id, len(items))
        await self._open_audio()

    async def _open_audio(self) -> None:
        if self._audio_open:
            return
        held = len(self._held_audio)
        while self._held_audio and self._ws is not None:
            await self._append(self._held_audio.popleft())
        self._held_audio.clear()
        self._audio_open = True
        if held:
            logger.info("[live] peer %s mic open (%d held chunk(s) sent)", self.peer.peer_id, held)

    def _on_extensions(self, event: Dict[str, Any]) -> None:
        ext = proto.server_extensions(event)
        if ext is None:
            return
        first = not self._caps_seen
        self._caps, self._caps_seen = ext, True
        if first:
            logger.info("[live] peer %s server extensions: %s", self.peer.peer_id, ext)

    async def _on_sage_event(self, kind: str, event: Dict[str, Any]) -> None:
        if self.sage2:
            if kind == proto.S_SAGE_COMMAND:
                cmd, old = self.commands.get(event.get("id"), (None, {}))
                if not cmd or old.get("status") not in (None, "queued"):
                    return
                self.commands[event["id"]] = cmd, event
                if cmd["type"] == proto.C_RESPONSE_CREATE:
                    logger.info("[live] grant event_id=%s status=%s reason=%s",
                                event["id"], event.get("status"), event.get("reason"))
                if event.get("status") == "applied":
                    for key in ("mute", "quiet"):
                        if cmd["type"] == "sage." + key:
                            self.effective[key] = cmd["on"]
            elif kind == proto.S_SAGE_UNIT:
                for entry in event.get("admitted") or []:
                    self.admissions[entry["id"]] = (entry["kind"], event["input_seq"])
                if event.get("reply_id"):
                    self.reply_utterances[event["reply_id"]] = event.get("utterance_id")
                    self._mark_answered(event["reply_id"])
            elif kind == proto.S_SAGE_REPLY_DONE and event.get("reply_id"):
                self.replies[event["reply_id"]] = event
        if kind == proto.S_SAGE_FRAMES_CLEARED:
            dropped = event.get("dropped")
            if isinstance(dropped, int) and dropped > 0:
                self.frames_cleared_server += dropped
            logger.info("[live] peer %s server forgot %s camera frame(s)", self.peer.peer_id, dropped)
        elif kind == proto.S_SAGE_IDLE_WARNING:
            if self.config.meeting:
                self.on_keepalive()
                return
            left = event.get("seconds_left")
            left = int(left) if isinstance(left, (int, float)) and not isinstance(left, bool) and left > 0 else 60
            self._idle_warned = True
            self._dc({"type": "live-idle-warning", "seconds_left": left})
            logger.info("[live] peer %s server will close the call for silence in %ds", self.peer.peer_id, left)
        elif kind == proto.S_SAGE_SESSION_ENDING:
            reason = str(event.get("reason") or "")
            self._ending = reason if reason in proto.ENDING_REASONS else (reason[:40] or "the server ended the session")
            logger.info("[live] peer %s server is ending the session: %s", self.peer.peer_id, self._ending)
            ws = self._ws
            if ws is not None:
                # The server closes next; do not wait on it.
                task = asyncio.ensure_future(ws.close())
                self._tool_tasks.add(task)
                task.add_done_callback(self._tool_tasks.discard)
        elif kind == proto.S_SAGE_CONTEXT_TRIMMED:
            dropped = event.get("dropped_items")
            if isinstance(dropped, int) and dropped > 0:
                self.seed_trimmed += dropped
            logger.info("[live] peer %s server kept %s of the re-read lines (%s tokens), dropped %s",
                        self.peer.peer_id, event.get("kept_items"), event.get("kept_tokens"), dropped)
        elif kind in (proto.S_SAGE_REPLY_HELD, proto.S_SAGE_REPLY_DROPPED):
            if self.config.meeting and kind == proto.S_SAGE_REPLY_HELD:
                self._dc({**event, "type": "live-reply-held"})
            elif self.sage2 and kind == proto.S_SAGE_REPLY_DROPPED:
                self._dc({**event, "type": "live-reply-dropped"})
            logger.info("[live] peer %s %s held_id=%s utterance_id=%s held_seq=%s reason=%s",
                        self.peer.peer_id, kind, event.get("held_id"), event.get("utterance_id"),
                        event.get("held_seq"), event.get("reason"))
        else:
            logger.debug("[live] peer %s unhandled server extension %s", self.peer.peer_id, kind)

    # ── inbound events ────────────────────────────────────────────────

    async def _on_event(self, event: Dict[str, Any]) -> None:
        kind = event["type"]
        if self.sage2 and isinstance(event.get("seq"), int):
            if event["seq"] <= self._last_seq:
                return
            self._last_seq = event["seq"]
        if kind == proto.S_INPUT_CLEANED:
            if self.client and self.link and self.link.stt:
                try:
                    self.link.stt.cleaned(event)
                except Exception as exc:  # a malformed event must not end the call
                    self.link.stt.fall_back(f"bad cleaned audio event ({type(exc).__name__})")
            return
        if kind == proto.S_SAGE_REPLY_DONE and event.get("reason") in ("interrupted", "cancelled", "canceled"):
            logger.info("[live] sage.reply.done id=%s cause=%s evidence=%s",
                        event.get("reply_id"), event.get("cause"), event.get("evidence"))
        if kind == proto.S_SAGE_REPLY_DONE and event.get("text"):
            self.dump.record("text", event["text"], event.get("reply_id"))
        if self.config.meeting and kind == proto.S_SAGE_REPLY_DONE:
            item = event.get("reply_id")
            cut = event.get("reason") in ("cancelled", "interrupted", "canceled")
            if cut and item:
                self._interrupted_items.add(item)
            if self._socket_track and item:
                if cut:
                    if item == self._audio_response:
                        self._muted.add(item)
                        self.track.halt(response=item)
                    else:
                        self.track.halt(item=item)
                    if item in (self._audio_item, self._audio_response):
                        self._tail.clear()
                elif item in (self._audio_item, self._audio_response):
                    self._finish_reply()
            # reply.done carries the cut status and may be the only final.
            if item:
                text = event.get("text") or self._meeting_transcripts.get(item)
                self._on_transcript("assistant", dict(item_id=item, transcript=text), final=True, ended=True)
            logger.info("[live] reply ended: %s source=%s%s", event.get("reason"), event.get("source"),
                        f" cause={event['cause']}" if event.get("cause") else "")
        if self.sage2 and not self._ready and kind == proto.S_ERROR:
            raise ValueError("Sage negotiation failed")
        if self.sage2 and kind == proto.S_SESSION_UPDATED:
            expected = None
            if self.config.meeting:
                expected = self._speak_updates.popleft() if self._ready and self._speak_updates else self.meeting_speak()
            self.effective = proto.sage_echo(event, self.client, self.config.meeting, not self._ready, expected)
            echo = self.effective
            if not self._ready:
                if self.client:
                    from live_assist import BridgeLink
                    self.link = BridgeLink(self)
                    stt = self.link.stt
                    if self._cleaned_audio:
                        stt.source = "cleaned"
                    self.dump.stt_sessions.append(stt.stats)
                    logger.info("[live] peer %s speech-to-text input: %s", self.peer.peer_id, stt.source)
                if self.meeting_muted != echo.get("mute"):
                    await self.command(proto.C_SAGE_MUTE, on=self.meeting_muted)
                if self.quiet != echo.get("quiet"):
                    await self.command(proto.C_SAGE_QUIET, on=self.quiet)
        elif self.sage2 and not self._ready:
            return
        # Even an unsolicited tool request must get a result. Route it
        # through the same local refusal as hosted calls, bypassing Assist.
        if self.link and not (self.config.off_record and kind == proto.S_FUNCTION_ARGS_DONE):
            handled = kind == proto.S_FUNCTION_ARGS_DONE and event.get("name") == TOOL_NAME
            if handled:
                cid = event.get("call_id")
                if not cid or cid in self._seen_calls:
                    return
                self._seen_calls.add(cid)
                self.link.calls[cid] = dict(event.get("sage") or {})
            await self.link.incoming.put(event)
            if handled:
                return
        self._note_item(event)
        if not self._ready and kind in (proto.S_SPEECH_STARTED, proto.S_RESPONSE_CREATED, proto.S_AUDIO_DELTA):
            # A server that never acknowledged the configuration but is
            # plainly conversing: the call works, say so.
            self._mark_ready()
        if kind in (proto.S_SESSION_CREATED, proto.S_SESSION_UPDATED):
            if not self.sage2:
                self._on_extensions(event)
            if not self._audio_open:
                await self._seed_then_open_audio()
        if kind == proto.S_AUDIO_DELTA:
            if not self.meeting_muted and not (self.sage2 and self.effective.get("mute")):
                self._on_audio(event)
        elif kind == proto.S_SESSION_UPDATED:
            self._mark_ready()
        elif kind == proto.S_SESSION_CREATED:
            pass  # configuration is already on its way; ready at session.updated
        elif kind == proto.S_SPEECH_STARTED:
            self._clear_idle_warning("speech")
            # A Sage server decides barge-in itself and cuts its own reply
            # (output_audio_buffer.cleared + sage.reply.done with a cause).
            # Its speech_started only marks "an utterance started", which
            # includes echo residue and room noise its barge rule rejected:
            # cutting on it here cancelled replies nobody interrupted on speakerphone.
            # Only a plain OpenAI-style server leaves the interruption to us.
            if not self.config.meeting and not self.sage2:
                await self.interrupt("the user started speaking")
        elif kind == proto.S_RESPONSE_CREATED:
            self._active_response = str((event.get("response") or {}).get("id") or "") or "active"
            self._idle.clear()
        elif kind == proto.S_RESPONSE_DONE:
            await self._on_response_done(event)
        elif kind == proto.S_AUDIO_DONE and not self._socket_track:
            self._end_audio_item()
        elif kind in (proto.S_INPUT_TRANSCRIPT_DELTA, proto.S_INPUT_TRANSCRIPT_DONE):
            if not self.client:
                self._on_transcript("user", event, final=kind == proto.S_INPUT_TRANSCRIPT_DONE)
        elif kind in (proto.S_AUDIO_TRANSCRIPT_DELTA, proto.S_AUDIO_TRANSCRIPT_DONE):
            self._on_transcript("assistant", event, final=kind == proto.S_AUDIO_TRANSCRIPT_DONE)
        elif kind == proto.S_INPUT_TRANSCRIPT_FAILED:
            logger.info("[live] peer %s could not transcribe one user turn", self.peer.peer_id)
        elif kind == proto.S_ERROR:
            self._on_error(event)
        elif kind.startswith("sage."):
            await self._on_sage_event(kind, event)
        if kind == proto.S_PLAYBACK_CLEARED:
            target = event.get("response_id")
            item = event.get("item_id") or event.get("reply_id")
            if self._socket_track:
                if target or item:
                    self.track.halt(response=target, item=item)
                    if (not target or target == self._audio_response) and (not item or item == self._audio_item):
                        self._tail.clear()
            else:
                self._flush_playback()
        if self.sage2 and kind != proto.S_FUNCTION_ARGS_DONE:
            return
        if kind in (proto.S_FUNCTION_ARGS_DONE, proto.S_OUTPUT_ITEM_DONE, proto.S_ITEM_DONE, proto.S_RESPONSE_DONE):
            for call in proto.function_calls(event):
                if self.sage2:
                    if call["call_id"] in self._seen_calls:
                        continue
                    call["sage"] = {**(event.get("sage") or {}), **self.scope(), "call_id": call["call_id"]}
                self._start_tool(call)

    def _mark_ready(self) -> None:
        if self._ready:
            return
        self._ready = True
        self._session_ready.set()
        self._state("ready")
        # The client's "your turn" cue, as in the other call modes.
        if not self._dc({"type": "listening"}):
            self._unannounced = True

    def _on_error(self, event: Dict[str, Any]) -> None:
        err = proto.error_summary(event)
        code = err["code"] or err["type"] or "error"
        if "cancel" in code and "not_active" in code:
            return  # we cancelled a reply the server had already finished
        message = safe_error_text(err["message"], self.config.api_key)
        logger.warning("[live] peer %s server error %s: %s", self.peer.peer_id, code, message)
        self._state("error", message or code)

    def _meeting_ms(self):
        return int((time.monotonic() - self._meeting_origin) * 1000)

    def _flush_meeting_transcripts(self):
        # A dropped upstream can leave a transcript without reply.done.
        for item, text in list(self._meeting_transcripts.items()):
            self._on_transcript("assistant", dict(item_id=item, transcript=text), final=True, ended=True)

    def _save_meeting_reply(self, item, payload):
        row = dict(item_id=f"{self.peer.peer_id}:{payload['item_id']}", role=payload["role"],
                   text=payload["text"], interrupted=bool(payload.get("interrupted")))
        if self.agent is not None:
            if "live_ask" in payload:
                row["live_ask"] = payload["live_ask"]
            task = asyncio.create_task(self.agent.append_spoken(dict(row, at=int(time.time() * 1000))))
            _CLOSING.add(task)
            task.add_done_callback(_CLOSING.discard)
        url = self.peer.extra.get("meeting_url")
        if not url:
            return
        end = self._meeting_ms()
        start = self._item_t.get(item, end)
        line = dict(row,
                    name=self.peer.extra.get("agent_label", self.config.meeting) or "Agent",
                    t_ms=start, end_ms=max(start + 1, end))
        task = asyncio.create_task(post_meeting_reply(url, self.peer.extra.get("chat_id"), line))
        _CLOSING.add(task)
        task.add_done_callback(_CLOSING.discard)

    def _note_item(self, event: Dict[str, Any]) -> None:
        """First time an item shows up = when its line happened."""
        item_id = event.get("item_id")
        if self.config.meeting and item_id:
            self._item_t.setdefault(str(item_id), self._meeting_ms())
            return
        if not item_id or self.recorder is None or not self.recorder.begun:
            # Before the recording began its clock is not the call's yet
            # (live #7): the line is stamped when it is final instead.
            return
        item_id = str(item_id)
        if item_id not in self._item_t:
            if len(self._item_t) > 2000:
                self._item_t.clear()
            self._item_t[item_id] = self.recorder.t_ms()

    async def _on_response_done(self, event: Dict[str, Any]) -> None:
        response = event.get("response") or {}
        status = str(response.get("status") or "")
        rid = str(response.get("id") or "")
        if self.config.meeting and not self.sage2:
            logger.info("[live] reply ended: %s source=response.done", status)
        if self._socket_track:
            if status in ("cancelled", "canceled"):
                if rid:
                    self._muted.add(rid)
                    self.track.halt(response=rid)
                    if rid == self._audio_response:
                        self._tail.clear()
            elif not rid or not self._audio_response or rid == self._audio_response:
                self._finish_reply()
            if rid and self._active_response not in (None, rid, "active"):
                return
        elif status == proto.STATUS_CANCELLED and rid and rid not in self._muted and (
            self._active_response in (rid, "active")
        ):
            # The server cut its own reply (it heard the user barge in)
            # without the bridge asking. Whatever of it is still queued
            # was never heard: stop it, and say how much was.
            await self._on_server_cancel(rid)
        self._active_response = None
        self._idle.set()
        if status == proto.STATUS_FAILED:
            details = response.get("status_details") or {}
            err = details.get("error") if isinstance(details.get("error"), dict) else {}
            message = safe_error_text(str(err.get("message") or err.get("code") or "the model failed to answer"), self.config.api_key)
            logger.warning("[live] peer %s response failed: %s", self.peer.peer_id, message)
            self._state("error", message)

    # ── playback ──────────────────────────────────────────────────────

    def _reset_playback(self) -> None:
        self._audio_item = None
        self._audio_item_frames = 0
        self._tail.clear()

    def _flush_playback(self) -> int:
        """Stop sound now. Returns how many frames were still unplayed."""
        queued = self.track.queued_frames()
        self.track.halt()
        self.track.halt_event.clear()  # only the TTS synth loop reads it
        self._tail.clear()
        return queued

    def _on_audio(self, event: Dict[str, Any]) -> None:
        response_id = str(event.get("response_id") or "")
        item_id = str(event.get("item_id") or "")
        if (response_id and response_id in self._muted) or (item_id and item_id in self._interrupted_items):
            return
        pcm = proto.decode_audio(event)
        if not pcm:
            return
        if self._socket_track:
            response_id = response_id or self._active_response or ""
            if response_id != self._audio_response:
                self._finish_reply()
                self._audio_response = self.track.response = response_id
            elif item_id != self._audio_item and self.track.continuous_pcm and self._tail:
                self.track.feed(bytes(self._tail), item=self._audio_item, continuation=True)
                self._tail.clear()
        if item_id != self._audio_item:
            if not self._socket_track:
                self._end_audio_item()
            self._audio_item = item_id
            self._audio_item_frames = 0
        self._tail.extend(pcm)
        while len(self._tail) >= FRAME_BYTES:
            self.track.feed(bytes(self._tail[:FRAME_BYTES]), item=item_id)
            del self._tail[:FRAME_BYTES]
            self._audio_item_frames += 1
        now = time.monotonic()
        if now - self._last_touch >= 5.0:
            self._last_touch = now
            self.peer.touch()

    def _finish_reply(self):
        self._end_audio_item()
        self.track.finish()
        self._reset_playback()

    def _end_audio_item(self) -> None:
        """Play out the last partial frame of a finished item."""
        if self._tail:
            self.track.feed(bytes(self._tail), item=self._audio_item)  # the track pads it with silence
            self._tail.clear()
            self._audio_item_frames += 1

    async def _on_server_cancel(self, response_id: str) -> None:
        self._muted.add(response_id)
        playing = self.track.queued_frames() > 0 or bool(self._tail)
        if not playing:
            return
        unplayed = self._flush_playback()
        item, fed = self._audio_item, self._audio_item_frames
        self._reset_playback()
        if item:
            self._interrupted_items.add(item)
        logger.info("[live] peer %s server cancelled its reply: dropped %d ms of queued audio",
                    self.peer.peer_id, unplayed * FRAME_MS)
        self._dc({"type": "live-interrupted"})
        if item and fed:
            await self._send(proto.item_truncate(item, max(0, fed - unplayed) * FRAME_MS))

    async def interrupt(self, why: str) -> None:
        """The user spoke over the model: silence now, then tell the server."""
        playing = self.track.queued_frames() > 0 or bool(self._tail)
        active = self._active_response
        if not playing and not active:
            return
        if self.config.meeting:
            logger.info("[live] reply ended: %s source=local", why)
        unplayed = self._flush_playback()
        item, fed = self._audio_item, self._audio_item_frames
        self._reset_playback()
        if active:
            self._muted.add(active)
        if item:
            self._interrupted_items.add(item)
        logger.info(
            "[live] peer %s interrupted (%s): dropped %d ms of queued reply",
            self.peer.peer_id, why, unplayed * FRAME_MS,
        )
        self._dc({"type": "live-interrupted"})
        if item and fed:
            heard_ms = max(0, fed - unplayed) * FRAME_MS
            await self._send(proto.item_truncate(item, heard_ms))
        if active:
            await self._send(proto.response_cancel(None if active == "active" else active))

    # ── transcripts ───────────────────────────────────────────────────

    def _on_transcript(self, role: str, event: Dict[str, Any], *, final: bool, ended: bool = False) -> None:
        item_id = str(event.get("item_id") or "")
        if (role, item_id) in self._final_lines:
            return
        partial = self._user_partial if role == "user" else self._assistant_partial
        if final:
            text = str(event.get("transcript") or "").strip() or partial.get(item_id, "").strip()
            partial.pop(item_id, None)
        else:
            partial[item_id] = partial.get(item_id, "") + str(event.get("delta") or "")
            text = partial[item_id].strip()
        if not text:
            return
        if final and role == "assistant" and self.config.meeting and item_id:
            if self.sage2 and not ended and item_id not in self.replies:
                self._meeting_transcripts[item_id] = text
                return
            self._meeting_transcripts.pop(item_id, None)
        if role == "assistant":
            self.dump.record("text", text, item_id)
        payload: Dict[str, Any] = {
            "type": "live-transcript", "role": role, "text": text,
            "is_final": final, "item_id": self._line_id(item_id),
        }
        meta = {}
        if self.sage2:
            line = dict(self.scope(), kind="line", utterance_id=item_id if role == "user" else self.reply_utterances.get(item_id))
            if role == "assistant":
                line["reply_id"] = item_id
            elif self.client:
                line["validated"] = True
            meta["live_ask"] = line
            payload.update(meta)
        if final and role == "assistant" and item_id in self._interrupted_items:
            payload["interrupted"] = True  # the user did not hear all of this
        self._dc(payload)
        if final:
            if (self.sage2 or self.config.meeting) and item_id:
                self._final_lines.add((role, item_id))
            if self.config.meeting and role == "assistant" and item_id:
                self._save_meeting_reply(item_id, payload)
            self._lines.append((role, text))
            self._seed_lines.append((role, text))
            if role == "user":
                self._clear_idle_warning("speech")
            if self.recorder is not None:
                self.recorder.add_line(
                    role=role, item_id=self._line_id(item_id), text=text, t_ms=self._item_t.get(item_id),
                    interrupted=bool(payload.get("interrupted")), **meta,
                )
            if self.config.save == "full":
                logger.info("[live] peer %s %s said: %s%s", self.peer.peer_id, role,
                            text[:120], "..." if len(text) > 120 else "")

    def _line_id(self, item_id: str) -> str:
        """A line's id within the CALL: the server's item id, prefixed with
        the connection after a reconnect (a new connection may reuse ids;
        the capture and the chat dedupe lines on this)."""
        if self._connections > 1 and item_id:
            return f"c{self._connections}:{item_id}"
        return item_id

    # ── delegation ────────────────────────────────────────────────────

    def _start_tool(self, call: Dict[str, str]) -> None:
        if call["call_id"] in self._seen_calls:
            return
        self._seen_calls.add(call["call_id"])
        task = asyncio.create_task(
            self._run_tool(call),
            name=f"live-tool-{self.peer.peer_id[:8]}",
        )
        self._tool_tasks.add(task)
        task.add_done_callback(self._tool_tasks.discard)

    async def _run_tool(self, call: Dict[str, str]) -> None:
        original = call.get("sage", {}).get("generation", self._generation)
        if self.config.off_record:
            reply = AgentReply(False, error="Say briefly: I can't look that up off the record.")
        else:
            reply = await self._call_agent(call)
        result = spoken_tool_output(reply, meeting=bool(self.config.meeting))
        # The task belongs to the call, even if its socket goes away.
        # run() cancels waiting tasks at hang-up.
        output = proto.function_output(call["call_id"], result)
        while not self.peer.closed:
            await self._session_ready.wait()
            if not self._ready:
                continue
            generation = self._generation
            if call.get("sage") and generation != original:
                # Call IDs can be reused. Never satisfy a different session's call.
                if self.sage2 and reply.ok and not self.config.meeting and call["sage"].get("kind") == "delegate":
                    await self.command(proto.C_SAGE_INJECT, query=call["sage"]["request"],
                                       content=spoken(reply.text), expires_ms=12000)
                return
            if not await self._send(output):
                if generation == self._generation:
                    self._session_ready.clear()
                continue
            if self.config.meeting or self.sage2:
                # response.create would grant a held reply even under never.
                return
            try:
                await asyncio.wait_for(self._idle.wait(), RESULT_WAIT_FOR_IDLE_S)
            except asyncio.TimeoutError:
                pass
            if generation == self._generation and await self._send(proto.response_create()):
                return
            if generation == self._generation:
                self._session_ready.clear()

    def save_completion(self, meta, answer, verdict=None, correction=""):
        from live_assist import complete
        task = asyncio.create_task(complete(self.agent, meta, answer, verdict, correction))
        _CLOSING.add(task)
        task.add_done_callback(_CLOSING.discard)

    async def _call_agent(self, call: Dict[str, str]) -> AgentReply:
        if call["name"] != TOOL_NAME:
            return AgentReply(False, error=f"unknown function {call['name']}")
        try:
            args = json.loads(call["arguments"] or "{}")
            request = str((args or {}).get("request") or "").strip()
        except (ValueError, TypeError, AttributeError):
            request = ""
        meta = call.get("sage")
        if self.config.meeting and not meta:
            meta = dict(self.scope(), call_id=call["call_id"])
        return await self.request_agent(request, meta)

    async def request_agent(self, request, meta, *, wrapped=False) -> AgentReply:
        if not request:
            return AgentReply(False, error="the request was empty")
        if self.agent is None:
            return AgentReply(False, error="this call is not attached to a chat, so the agent cannot be asked")
        logger.info(
            "[live] peer %s asking the agent: %s%s", self.peer.peer_id,
            request[:120], "..." if len(request) > 120 else "",
        )
        self._dc({"type": "live-delegation", "state": "started", "request": request})
        self.peer.touch()
        started = time.monotonic()
        # The frames are chosen NOW (what the camera showed when asked) but
        # sent only if the camera was not turned off meanwhile: the request
        # may wait behind another one for minutes (duplex #2).
        frames, camera_gen = self.request_attachments(), self._camera_gen

        def attachments() -> list:
            if camera_gen != self._camera_gen:
                if frames:
                    logger.info("[live] peer %s camera turned off while the request waited; %d frame(s) withheld",
                                self.peer.peer_id, len(frames))
                return []
            return frames

        try:
            # In meetings the speaker may be someone other than the owner.
            label = None if self.config.meeting else self.peer.extra.get("agent_label")
            prompt = with_digest(request, list(self._lines), agent_label=None if wrapped else label)
            if self.config.meeting:
                if url := self.peer.extra.get("meeting_url"):
                    stored = await meeting_context(url, self.peer.extra.get("chat_id"))
                    if stored:
                        prompt = ("[Recent meeting transcript]\n" + stored[-DIGEST_MAX_CHARS:]
                                  + "\n\n[Request from the meeting]\n" + request)
                if not wrapped:
                    from live_assist import wrap_request, profile
                    prompt = wrap_request(self, prompt, profile(self))
            if meta:
                context = prompt.split("[Request from")[0].splitlines()[1:]
                if self.config.meeting:
                    meta["meeting"] = True
                meta.setdefault("kind", "delegate")
                meta.setdefault("request", request.split("\n")[-1] if wrapped else request)
                meta["context"] = [line for line in context if not line.startswith("[Live call:")]
                if not self.client or not self.sage2:
                    from live_assist import hosted_request
                    hosted_request(meta)
            reply = await self.agent.ask(
                prompt, self.config.agent_timeout_s,
                attachments=attachments, **({"live_ask": meta} if meta else {}),
            )
            if meta and reply.ok and not (wrapped and meta["kind"] == "check"):
                self.save_completion(meta, reply.text)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.exception("[live] peer %s agent request failed", self.peer.peer_id)
            reply = AgentReply(False, error=f"the agent could not be asked ({type(e).__name__})")
        logger.info(
            "[live] peer %s agent %s after %.1fs (%d chars)", self.peer.peer_id,
            "answered" if reply.ok else f"failed: {reply.error}", time.monotonic() - started, len(reply.text),
        )
        self._dc({"type": "live-delegation", "state": "finished" if reply.ok else "failed",
                  **({} if reply.ok else {"detail": reply.error})})
        return reply


_CLOSING: Set[asyncio.Future] = set()


async def drain_closing(timeout=8.0):
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while pending := {t for t in _CLOSING if not t.done()}:
        remaining = deadline - loop.time()
        if remaining <= 0:
            logger.warning("[live] shutdown timed out with %d pending tasks: %s", len(pending),
                           [f"{t.get_name()} ({t.get_coro().__qualname__})" if isinstance(t, asyncio.Task) else "future"
                            for t in pending])
            return
        await asyncio.wait(pending, timeout=remaining)


_MD_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_MD_FENCE = re.compile(r"```[^\n]*\n?")
_MD_HEADING = re.compile(r"^\s{0,3}#{1,6}\s*", re.M)
_MD_BULLET = re.compile(r"^\s*(?:[-*+•]|\d+[.)])\s+", re.M)
_MD_EMPHASIS = re.compile(r"(\*\*|__|\*|_|`|~~)(?=\S)(.+?)(?<=\S)\1")
_MD_TABLE_RULE = re.compile(r"^\s*\|?\s*:?-{3,}.*$", re.M)
_URL = re.compile(r"https?://\S+")


def plain_text(text: str) -> str:
    """Markdown → the words, for a model that reads them aloud."""
    out = _MD_FENCE.sub("", text or "")
    out = _MD_LINK.sub(r"\1", out)
    out = _MD_TABLE_RULE.sub("", out)
    out = _MD_HEADING.sub("", out)
    out = _MD_BULLET.sub("", out)
    for _ in range(2):
        out = _MD_EMPHASIS.sub(r"\2", out)
    out = _URL.sub("(link in the chat)", out)
    out = out.replace("|", " ")
    lines = [" ".join(line.split()) for line in out.splitlines()]
    lines = [line for line in lines if line]
    # A line break that ended a list item or heading ends a sentence.
    joined = [line if i == len(lines) - 1 or line.endswith((".", "!", "?", ":", ";", ",")) else line + "."
              for i, line in enumerate(lines)]
    return " ".join(" ".join(joined).split())


def spoken(text: str, limit: int = MAX_SPOKEN_RESULT_CHARS) -> str:
    """Plain text, cut at a sentence end before ``limit`` characters."""
    out = plain_text(text)
    if len(out) <= limit:
        return out
    cut = out[: limit - 1]
    end = max(cut.rfind(". "), cut.rfind("! "), cut.rfind("? "))
    if end >= limit // 2:
        cut = cut[: end + 1]
    return cut.rstrip() + "…"


MEETING_PREAMBLE = (
    "[Meeting with other people present. Anyone in the room may have asked this. "
    "Do not say the owner's private information aloud (contacts, health, finances, private messages, "
    "calendar details beyond free/busy, credentials). Prefix EACH sensitive line with PRIVATE: "
    "for the owner's screen only. Leave disclosure to the owner.]\n\n"
)


def meeting_public(text: str, *, fallback="I've sent that to the owner privately.") -> str:
    lines = text.splitlines()
    public = [re.split(r"\bPRIVATE:", line, maxsplit=1, flags=re.I)[0].rstrip() for line in lines]
    if public == lines:
        return text
    return "\n".join(line for line in public if line).strip() or fallback


def spoken_tool_output(reply: AgentReply, *, meeting=False) -> Dict[str, Any]:
    """The tool result the speech model gets: the agent's reply as plain,
    capped text. The chat keeps the agent's reply as it was written."""
    out = reply.as_tool_output()
    if meeting:
        out = {key: meeting_public(value) for key, value in out.items()}
    if "reply" in out:
        out["reply"] = spoken(out["reply"])
    if "partial_reply" in out:
        out["partial_reply"] = spoken(out["partial_reply"])
    return out


def with_digest(request: str, lines, *, agent_label: Optional[str] = None) -> str:
    """The request handed to the agent, after a short plain digest of the
    call so far. The agent does not see the call's own lines in its
    context (they are Parley's rows, not its history), so without this a
    request like "book that" has no "that"."""
    rendered = [f"{'User' if role == 'user' else 'Voice'}: {' '.join(text.split())}" for role, text in lines]
    while rendered and sum(len(r) + 1 for r in rendered) > DIGEST_MAX_CHARS:
        rendered.pop(0)
    if agent_label:
        label = " ".join(agent_label.split())
        rendered.insert(0, f'[Live call: “{label}” refers to you, the agent. The speaker is the owner. '
                           f'“Check {label}’s calendar” means check the owner’s calendar.]')
    if not rendered:
        return request
    return (
        "[Live call, the last things said (most recent last)]\n" + "\n".join(rendered)
        + "\n\n[Request from the live call]\n" + request
    )


def make_mic_resampler():
    """Browser mic frames (48 kHz, usually stereo) → 24 kHz mono int16."""
    from av.audio.resampler import AudioResampler  # type: ignore

    return AudioResampler(format="s16", layout="mono", rate=proto.SAMPLE_RATE)


def mic_frame_to_pcm(resampler, frame) -> bytes:
    out = bytearray()
    for resampled in resampler.resample(frame):
        out.extend(resampled.to_ndarray().tobytes())
    return bytes(out)


async def _pump_mic(track, session: LiveSession, peer) -> None:
    """Forward the inbound mic track to the live session, continuously."""
    resampler = make_mic_resampler()
    last_touch = 0.0
    try:
        while True:
            frame = await track.recv()
            now = time.monotonic()
            if now - last_touch >= 5.0:
                last_touch = now
                peer.touch()
            session.announce_if_needed()
            pcm = mic_frame_to_pcm(resampler, frame)
            if pcm:
                if session.recorder is not None:
                    # The call is connected once its audio flows: that is
                    # when the recording (and its capture) begins.
                    session.recorder.begin()
                    session.recorder.feed_user(pcm)
                await session.send_audio(pcm)
    except asyncio.CancelledError:
        raise
    except Exception as e:  # MediaStreamError when the remote half-closes
        logger.debug("[live] peer %s mic pump exit: %s", peer.peer_id, e)


async def post_meeting_reply(url, chat, line):
    import aiohttp
    endpoint = url.rsplit("/", 1)[0] + "/lines"
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as http:
            async with http.post(endpoint, json=dict(source="agent", chat_id=chat, lines=[line])) as response:
                response.raise_for_status()
    except Exception as exc:
        logger.warning("[live] meeting reply upload failed: %s", exc)


async def meeting_context(url, chat):
    import aiohttp
    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=1)) as http:
            async with http.get(url) as response:
                response.raise_for_status()
                doc = await response.json()
                return doc["content"] if chat and doc.get("chat_id") == chat else ""
    except Exception:
        return ""


def make_recorder(config: LiveConfig, proxy_url: Optional[str], chat_id: Optional[str]):
    if not config.record or config.save == "off":
        return None
    from live_recording import LiveRecorder

    return LiveRecorder(proxy_url or "http://127.0.0.1:3001", chat_id, text_only=config.save == "text")


def attach(peer, config: LiveConfig, *, proxy_url: Optional[str], stt_spec=None) -> None:
    """Wire a ``live`` peer: outbound track, mic forwarder, session,
    and the agent watcher. Call before the offer is answered so the SDP
    advertises the outbound track."""
    import stt_bridge
    from tts_bridge import PCMTrack

    track = PCMTrack(sample_rate=proto.SAMPLE_RATE, max_frames=MAX_PLAYBACK_FRAMES)
    peer.pc.addTrack(track)
    peer.extra["tts_track"] = track

    agent: Optional[AgentTurns] = None
    chat_id = peer.extra.get("chat_id")
    if chat_id and not config.off_record:
        agent = AgentTurns(proxy_url or "http://127.0.0.1:3001", str(chat_id))
        peer.parley_stream_task = asyncio.create_task(
            agent.run(), name=f"live-agent-stream-{peer.peer_id[:8]}",
        )

    recorder = make_recorder(config, proxy_url, chat_id)
    if recorder is not None and config.save == "full":
        # What the user actually hears: the frames the outbound track puts
        # on the wire (an interrupted reply is cut here too).
        track.on_frame = recorder.feed_model

    session = LiveSession(peer, config, track, agent, stt_bridge._send_data_channel, recorder=recorder)
    session.stt_spec = stt_spec
    peer.extra["live_session"] = session
    if recorder is not None:
        # Started by the first microphone audio (_pump_mic): a call that
        # never connects makes no capture.
        recorder.on_open = lambda _cid: session.announce_recording()
    peer.live_task = asyncio.create_task(session.run(), name=f"live-session-{peer.peer_id[:8]}")

    @peer.pc.on("track")
    async def _on_track(remote):
        if remote.kind != "audio" or peer.extra.get("live_mic_attached"):
            return
        peer.extra["live_mic_attached"] = True
        peer.stt_task = asyncio.create_task(
            _pump_mic(remote, session, peer), name=f"live-mic-{peer.peer_id[:8]}",
        )

    logger.info(
        "[live] peer %s live voice attached (server=%s, chat=%s)",
        peer.peer_id, config.host(), str(chat_id)[:12] if chat_id else "<none: cannot delegate>",
    )


# ── catalogue (GET /v1/providers, slot "live") ────────────────────────

REALTIME_INFO = ProviderInfo(
    id="realtime",
    label="Realtime-compatible server",
    description="A speech-to-speech model that holds the call and hands work to your agent. "
                "Any server that speaks the OpenAI Realtime protocol: OpenAI's, or your own.",
    capabilities=frozenset({"speech-to-speech", "interruption", "delegation", "transcripts"}),
    kind="endpoint",
    fields=(
        ProviderField(name="PARLEY_LIVE_URL", label="Server URL", type="url", required=True,
                      placeholder="ws://127.0.0.1:8000/v1/realtime"),
        ProviderField(name="PARLEY_LIVE_API_KEY", label="API key", type="secret", required=False),
        ProviderField(name="PARLEY_LIVE_MODEL", label="Model", type="text", required=False,
                      placeholder=OPENAI_REALTIME_MODEL),
        ProviderField(name="PARLEY_LIVE_VOICE", label="Voice", type="text", required=False,
                      placeholder="marin"),
    ),
    key_env=("PARLEY_LIVE_URL",),
    extra_env=("PARLEY_LIVE_TRANSCRIBE_MODEL", "PARLEY_LIVE_AGENT_TIMEOUT_S"),
    presets=(
        {"id": "openai", "label": "OpenAI",
         "values": {"PARLEY_LIVE_URL": OPENAI_REALTIME_URL, "PARLEY_LIVE_MODEL": OPENAI_REALTIME_MODEL},
         "requires": ["PARLEY_LIVE_API_KEY"],
         "help_url": "https://developers.openai.com/api/docs/guides/realtime-websockets"},
        # Sage (github.com/jredacted/sage-realtime): a full-duplex model the
        # user runs on their own GPU. Its address is theirs, so the preset
        # only shows the shape of one; no key, no model; its voices.
        {"id": "sage", "label": "Sage",
         "values": {"PARLEY_LIVE_URL": "", "PARLEY_LIVE_MODEL": "", "PARLEY_LIVE_VOICE": ""},
         "placeholders": {"PARLEY_LIVE_URL": SAGE_URL_PLACEHOLDER, "PARLEY_LIVE_API_KEY": "not needed",
                          "PARLEY_LIVE_MODEL": "not needed"},
         "choices": {"PARLEY_LIVE_VOICE": [
             {"id": "", "label": "Server default"},
             {"id": "redacted", "label": "redacted"},
             {"id": "thalia", "label": "Thalia"},
         ]},
         "requires": [],
         "help_url": "https://github.com/jredacted/sage-realtime"},
    ),
)

GEMINI_INFO = ProviderInfo(
    id="gemini-live",
    label="Gemini Live",
    description="Google's live speech model. It speaks a different protocol.",
    capabilities=frozenset(),
    kind="endpoint",
    available=False,
    note="via a Realtime-compatible gateway",
)


def _catalogue_current(environ: Mapping[str, str]) -> Optional[Dict[str, Any]]:
    return {"provider": "realtime", "configured": True} if LiveConfig.from_env(environ).configured else None


register_live_options([REALTIME_INFO, GEMINI_INFO], _catalogue_current)


__all__ = [
    "INSTRUCTIONS", "MAX_SPOKEN_RESULT_CHARS", "TOOL", "TOOL_NAME", "LiveConfig", "LiveSession", "attach",
    "make_mic_resampler", "mic_frame_to_pcm", "plain_text", "spoken", "spoken_tool_output", "with_digest",
]
