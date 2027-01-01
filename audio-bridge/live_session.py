"""One live call or meeting, across provider reconnects. See docs/LIVE_VOICE.md."""
from __future__ import annotations

import asyncio
import base64
import collections
import json
import logging
import time
from typing import Any, Deque, Dict, Optional, Set, Tuple

import greeting
import live_cues
import voice_protocol as vp
import live_protocol as proto
from agent_turn import AgentReply
from live_assist import AssistPort, BridgeLink, hosted_request, profile, wrap_request
from live_text import MAX_SPOKEN_RESULT_CHARS, MEETING_PREAMBLE, meeting_public, plain_text, spoken
from live_context import Identity, StartContext
from live_io import VoiceIO, FRAME_MS, FRAME_BYTES
from live_sinks import Sinks, SpokenLine
from live_frames import RECENT_FRAMES_KEPT, FrameAssembler, select_request_frames
from providers.base import ProviderError, safe_error_text, ws_connect

logger = logging.getLogger("live_voice")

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
# The opening line (greeting.py) is dropped if the server cannot start it by
# then: a greeting that arrives late talks over the caller.
GREETING_EXPIRES_MS = 5000


TOOL_NAME = "ask_agent"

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


class VoiceSession:
    """One call's conversation with the Realtime-compatible server."""

    def __init__(self, context: StartContext, io: VoiceIO, sinks: Sinks) -> None:
        self.context, self.io = context, io
        self.identity = context.identity
        config = context.config
        self.sinks = sinks
        self.config = config
        self.client = config.assists != "server"
        self.sage2 = self.quiet = False
        self.effective = {}
        self._last_seq = 0
        self.commands = {}
        self.replies = {}
        self.admissions = {}
        self._final_lines = set()
        self._meeting_transcripts = {}
        self.reply_utterances = {}
        self._owed = False
        self._noted_reply = None
        self._reply_first_sample = {}
        self.link: BridgeLink | None = None
        self.meeting_muted = self.context.muted
        self._speak_updates = collections.deque(maxlen=64)
        self._mute_lock = asyncio.Lock()
        sinks.on_open(self.announce_recording)
        io.tap(sinks.speaker_tap)
        io.hold(self.meeting_muted)
        self.playout_item = None
        self.input_samples = 0
        self.previous_item = None
        self.playout_ms = 0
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
        self._audio_response = None
        self._tail = bytearray()                 # partial frame awaiting more audio
        self._seen_calls: Set[str] = set()
        self._tool_tasks: Set[asyncio.Task] = set()
        self._user_partial: Dict[str, str] = {}
        self._assistant_partial: Dict[str, str] = {}
        self._interrupted_items: Set[str] = set()
        # Hand-over answers the call has not finished speaking (Sage 2.1):
        # user_message_id -> the completion row, and what speaks each one
        # (("result", generation, call_id) / ("inject", command_id) -> id).
        # Settled at hang-up so the chat row says "not spoken" (§7).
        self._unsaid: Dict[str, Dict[str, Any]] = {}
        self._unsaid_by: Dict[tuple, str] = {}
        # A hand-over answer Assist delivered as an inject: command id -> the hand-over's
        # utterance, and each reply that reads one -> that utterance (a result reply is
        # already filed under the call's own utterance). Per connection.
        self._inject_utterance: Dict[str, str] = {}
        self._answer_utterance: Dict[str, str] = {}
        # Replies of the voice's own that Assist stopped (decision "silenced"): they end
        # cancelled by Assist, not interrupted by an utterance. Per connection (reply ids are).
        self._silenced: Dict[str, None] = {}
        # Tracked hand-overs whose one completion is written: user_message_id ->
        # (answer, spoken mark), so a later part Assist reads on can rewrite the
        # same row with the same mark.
        self._settled: Dict[str, tuple] = {}
        # Reply items whose audio went to the client (a cut answer was heard
        # in part), and whether this call's server says which reply spoke
        # what (a structured reply.done source; older servers never do, and
        # then no mark is written). Call-wide: they outlive reconnects.
        self._voiced: Dict[str, None] = {}
        self._provenance = False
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
        self._replacement = False
        self._greeted = False           # the call's opening line went out (once per call)
        self._ready_cued = False        # the call's ready tone went out (once per call)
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

        # Arm before signaling completes. Only track pulls advance the
        # overlay, independent of provider connection and reconnection.
        self._call_started = time.monotonic()
        self._output_route: str | None = None

    def on_audio_route(self, output: str) -> None:
        """The client's output device changed: the acoustic path did, so the
        server's echo warm-up must start over. The first report of a call
        only records the route."""
        previous = self._output_route
        if output == previous:
            return
        self._output_route = output
        rearm = previous is not None and self._echo_warmup
        logger.info("[live] peer %s output=%s -> %s warmup_reset=%s",
                    self.context.peer_id, previous or "unknown", output, rearm)
        if rearm:
            if self.link:
                self.link.rearm_warmup()
            task = asyncio.get_running_loop().create_task(
                self.command(proto.C_SAGE_INPUT_RESET, reason="audio-route"))
            self._tool_tasks.add(task)
            task.add_done_callback(self._tool_tasks.discard)

    @property
    def _echo_warmup(self) -> bool:
        """The server runs its echo warm-up on this connection: the phone
        cancels echo (input.echo cancelled) and the server offers it. Never
        for meetings."""
        return (not self.config.meeting and self.context.echo_cancelled
                and self._caps.has("echo_cancel") and self._caps.has(proto.CAP_ECHO_WARMUP))

    # ── outbound helpers ──────────────────────────────────────────────

    @property
    def audio_generation(self) -> int | None:
        return self._generation if self._ready else None

    async def _assist_send(self, event):
        kind = event["type"]
        if kind == proto.C_SAGE_QUIET:
            self.quiet = event["on"]
        if kind != "sage.playback" and (kind.startswith("sage.") or kind == proto.C_RESPONSE_CREATE):
            self.commands[event["event_id"]] = event, {}
        return await self.send_provider(event)

    def _assist_transcript(self, item_id, text):
        self._on_transcript("user", dict(item_id=item_id, transcript=text), final=True)

    def _start_assist(self):
        return BridgeLink(AssistPort(
            context=self.context, identity=self.identity, handover_allowed=self.sinks.handover_allowed,
            seed=tuple(self._seed_lines), scope=self.scope, send=self._assist_send,
            transcript=self._assist_transcript, request_agent=self.request_agent,
            completion=self.sinks.completion, emit=self.io.send_event, record=self.sinks.record,
            echo_warmup=self._echo_warmup, shaped=self._assist_shaped, cancel_agent=self.sinks.cancel,
            withdrawn=self._assist_withdrawn, answer_inject=self._assist_answer_inject,
            silenced=self._assist_silenced,
        ))

    def _assist_answer_inject(self, call_id, command_id) -> None:
        """Assist delivers a hand-over's answer as ``sage.inject`` with its call id (after
        it stopped the voice's own reply to the request). The reply that reads it carries
        source ``inject`` + this command id: tie that to the same hand-over row as the
        call's result would have been (spoken mark, answering, answer cue). Called before
        the inject is sent, so no reply to it can be handled first."""
        uid = self._unsaid_by.get(("result", self._generation, call_id))
        if uid in self._unsaid:
            self._unsaid_by[("inject", command_id)] = uid
            utterance = self._unsaid[uid]["meta"].get("utterance_id")
            if isinstance(utterance, str):
                self._inject_utterance[command_id] = utterance
                while len(self._inject_utterance) > 64:
                    del self._inject_utterance[next(iter(self._inject_utterance))]
        logger.info("[live] peer %s answer for call %s goes out as inject %s%s", self.context.peer_id,
                    call_id, command_id, "" if uid in self._unsaid else " (no hand-over row waits for it)")

    def _assist_silenced(self, reply_id) -> None:
        self._silenced[reply_id] = None
        while len(self._silenced) > 64:
            del self._silenced[next(iter(self._silenced))]

    def _assist_withdrawn(self, meta, answer) -> None:
        """A hand-over withdrawn after its answer came back: Assist dropped the
        answer, so it is never spoken. Its row is written once more, cancelled,
        instead of waiting to be settled as "not spoken"."""
        uid = meta.get("user_message_id")
        entry = self._unsaid.get(uid)
        if entry is not None and entry["meta"] is meta:
            self._forget_unsaid(uid)
        meta["cancelled"] = True
        self.sinks.completion(meta, answer)

    def _assist_shaped(self, meta, answer) -> None:
        """What Assist said of a hand-over answer changed; ``meta`` carries ``spoken_part``,
        ``truncated`` and maybe ``read_stopped``. A completion replaces the row's live_ask
        (one row per hand-over), so:
        - a tracked delegation still waiting for its one completion gets them with it;
        - a tracked one already settled (a later part read on after the first was heard)
          is written again with the answer and spoken mark it was settled with;
        - an untracked hand-over (a meeting's) had its row written when the answer came:
          written again, whole answer and all."""
        uid = meta.get("user_message_id")
        entry = self._unsaid.get(uid)
        if entry is not None and entry["meta"] is meta:
            return
        if self._tracks(meta):
            if uid in self._settled:
                written, spoken = self._settled[uid]
                self.sinks.completion(meta, written, spoken=spoken)
            return
        self.sinks.completion(meta, answer)

    def _settle(self, entry, spoken) -> None:
        """The one completion of a tracked hand-over."""
        meta = entry["meta"]
        self._settled[meta["user_message_id"]] = (entry["answer"], spoken)
        while len(self._settled) > 128:
            del self._settled[next(iter(self._settled))]
        self.sinks.completion(meta, entry["answer"], spoken=spoken)

    def _state(self, state: str, detail: str = "") -> None:
        payload = vp.state(state, detail)
        sent = self.io.send_event(payload)
        if state != "error":  # an error is an event; the others are where we are
            self._last_state = payload
            if not sent:
                self._unannounced = True
        logger.info("[live] peer %s state=%s%s", self.context.peer_id, state, f" ({detail})" if detail else "")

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
        if self._last_state is not None and not self.io.send_event(self._last_state):
            return
        if self._ready and self.io.send_event(vp.listening()):
            self._ready_cue()
        self.announce_recording()
        self._unannounced = False

    def announce_recording(self) -> None:
        """Tell the client whether this call is being recorded (the call
        UI's indicator). Sent when the capture opens and again whenever
        the data channel (re)opens."""
        payload = self.sinks.recording_state()
        if payload is not None and not self.io.send_event(payload):
            # The channel could not carry it (not open yet, or reopening):
            # the mic pump's announce_if_needed tries again (live #4).
            self._unannounced = True

    def scope(self):
        return dict(version=1, live_call=self.context.peer_id, generation=self._generation)

    async def command(self, kind, *, event_id=None, **fields):
        import uuid
        event = dict(type=kind, event_id=event_id or uuid.uuid4().hex, **fields)
        self.commands[event["event_id"]] = (event, {})
        await self.send_provider(event)
        return event["event_id"]

    async def send_provider(self, event: Dict[str, Any]) -> bool:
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
        self.sinks.audio(pcm)
        if self._ws is None or not pcm:
            return
        if not self._audio_open:
            self._held_audio.append(pcm)
            return
        await self._append(pcm)

    async def _append(self, pcm):
        link = self.link
        if await self.send_provider(proto.audio_append(pcm)):
            self.input_samples += len(pcm) // 2
            self.sinks.record("mic", pcm)
            if link and link is self.link:
                link.feed(pcm)

    def _mark_answered(self, item):
        """Tell speech-to-text when the reply to an utterance started to play (needs both the reply's
        first frame and Sage's reply → utterance link, which arrive in either order)."""
        uid, sample = self.reply_utterances.get(item), self._reply_first_sample.get(item)
        if self.link and uid and sample is not None:
            self.link.answered(uid, sample)

    @property
    def wants_playback(self):
        return self.sinks.diagnostics or self._caps.has("playback_ack")

    def sent_frame(self, item, pcm):
        self.sinks.record("audio", pcm, item)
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
        if self.wants_playback:
            self.io.report_playout(item, self.playout_ms, self.input_samples)

    async def playback(self, report: vp.VoiceEvent):
        item = report.get("reply_id")
        if not item or not self.io.accepts_report(item, self.playout_item, self.previous_item):
            return
        fields = vp.playback_fields(report)
        if fields is None:
            return
        self.sinks.record("report", report)
        if self._caps.has("playback_ack"):
            if self.link:
                await self.link.playback(item, **fields)
            else:
                await self.send_provider(dict(type="sage.playback", reply_id=item, **fields))

    # ── connection lifecycle ──────────────────────────────────────────

    def resume_meeting(self, previous: VoiceSession) -> None:
        """Carry forward only conversation history. Its lines already have writers."""
        # A slow upstream close can outlast the handover wait. Flush any
        # pending final now, through the outgoing session's own sinks.
        previous._flush_meeting_transcripts()
        self._seed_lines.extend(previous._seed_lines)
        self._lines.extend(previous._lines)
        self._replacement = True

    async def run(self) -> None:
        quick = collections.deque([0.1, 0.2, 0.4] if self._replacement else [])
        quick_until = time.monotonic() + 1.0
        failures = 0
        deadline = None
        busy = False
        self._state("connecting")
        try:
            while not self.io.closed:
                remaining = deadline - time.monotonic() if deadline else CONNECT_TIMEOUT_S
                if remaining <= 0:
                    self._state("failed", "the live voice server is busy with other calls" if busy
                                else "the live voice server is not reachable")
                    return
                busy = False
                quick_delay = None
                try:
                    ws = await asyncio.wait_for(
                        ws_connect(self.config.ws_url(record=self.sinks.keep_audio), self.config.headers(), max_size=2**24),
                        min(CONNECT_TIMEOUT_S, remaining),
                    )
                except asyncio.CancelledError:
                    raise
                except ProviderError as e:
                    if e.kind == "auth":
                        self._state("failed", f"the live voice server refused the connection (HTTP {e.status})")
                        return
                    busy = e.status in BUSY_STATUSES
                    if e.status == 503 and quick and time.monotonic() < quick_until:
                        quick_delay = quick.popleft()
                    else:
                        failures += 1
                    logger.warning("[live] peer %s connect refused: HTTP %s%s", self.context.peer_id, e.status,
                                   " (busy)" if busy else "")
                    if busy and failures >= MAX_CONNECT_FAILURES:
                        self._state("failed", "the live voice server is busy with other calls")
                        return
                except Exception as e:
                    failures += 1
                    logger.warning(
                        "[live] peer %s cannot reach %s: %s",
                        self.context.peer_id, self.config.host(), type(e).__name__,
                    )
                else:
                    quick.clear()
                    connected_at = time.monotonic()
                    await self._serve(ws)
                    if self.io.closed:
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
                delay = quick_delay or min(RECONNECT_MAX_S, RECONNECT_BASE_S * (2 ** max(0, failures - 1)))
                remaining = deadline - time.monotonic()
                if delay >= remaining:
                    await asyncio.sleep(max(0, remaining))
                    continue
                self._state("reconnecting", f"retrying in {delay:.1f}s")
                await asyncio.sleep(delay)
        finally:
            self._flush_meeting_transcripts()
            self.sinks.close_diagnostics()
            tools = list(self._tool_tasks)
            for task in tools:
                task.cancel()
            if tools:
                # Let a cancelled hand-over record that it was never spoken.
                await asyncio.wait(tools, timeout=2)
            await self._close_ws()
            self._settle_unsaid()
            self._finish_recording()
            if not self.io.ends_with_client and not self.io.closed and (self._last_state or {}).get("state") in ("failed", "ended"):
                self._end_peer_later()

    def _end_peer_later(self) -> None:
        """The session is over for good but the peer is not: the client is
        told (live-state failed/ended) and hangs up; if it does not within
        TERMINAL_GRACE_S, the bridge ends the peer itself so no microphone
        or camera keeps flowing into a call with nobody on the other end
        (duplex #10)."""

        async def end() -> None:
            await asyncio.sleep(TERMINAL_GRACE_S)
            if not self.io.closed:
                logger.info("[live] peer %s session over (%s); closing the peer",
                            self.context.peer_id, (self._last_state or {}).get("detail") or "-")
                try:
                    await self.io.close()
                except Exception:
                    logger.debug("[live] peer close failed", exc_info=True)

        self.sinks.background(end())

    def _finish_recording(self) -> None:
        """The call is over (hung up, failed, or the server gave up): close
        its capture. Detached, so a peer teardown that cancelled us does
        not cancel the upload of the last segment."""
        reason = "hung up" if self.io.closed else str((self._last_state or {}).get("detail") or "the live session ended")
        self.sinks.close(reason, {
            "frames_forwarded": self.frames_forwarded,
            "frames_forgotten_camera_off": self.frames_forgotten,
            "frames_dropped_model": self.frames_dropped,
            "frames_abandoned_client": self._frames.abandoned,
            "frames_rejected": self._frames.rejected,
            "connections": self._connections,
            "frames_cleared_server": self.frames_cleared_server,
            "context_seed_items": self.seed_items_sent,
            "context_seed_trimmed": self.seed_trimmed,
        })

    # ── camera frames ─────────────────────────────────────────────────

    def on_frame_message(self, msg: vp.VoiceEvent) -> None:
        """A piece of a camera frame from the client's data channel."""
        frame = self._frames.feed(msg)
        if frame is None:
            return
        t_ms = self._clock_ms()
        if self.sinks.frame(frame.jpeg, t_ms):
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
            task = asyncio.ensure_future(self.send_provider(forget))
            self._tool_tasks.add(task)
            task.add_done_callback(self._tool_tasks.discard)
        logger.info("[live] peer %s camera off: %d recent frame(s) forgotten", self.context.peer_id, dropped)

    async def patch_profile(self, payload: vp.VoiceEvent) -> None:
        # Merge when the task runs so consecutive partial updates compose.
        await self.update_profile(self.identity.updated(payload))

    async def update_profile(self, identity: Identity) -> None:
        old = profile(self.config, self.identity)
        mode = self.identity.speak
        self.identity = identity
        p = profile(self.config, self.identity)
        if self.config.meeting and (not self.sage2 or mode != self.identity.speak):
            options = self._meeting_options()
            if self.sage2 and self.client:
                options = {"speak": self.meeting_speak()}
            await self.send_provider(dict(type=proto.C_SESSION_UPDATE, session=dict(sage=options)))
        if old == p:
            return
        if not p:
            if self.link:
                self.link.clear_profile()
            sage = {"profile": None}
            if self.config.meeting and not self.client:
                sage["names"] = ["Agent"]
            if self.sage2:
                await self.send_provider(dict(type=proto.C_SESSION_UPDATE, session=dict(sage=sage)))
            return
        if self.link:
            await self.link.update_profile(p)
        elif self.sage2:
            from dataclasses import asdict
            sage = {"profile": asdict(p)}
            if self.config.meeting:
                sage["names"] = list(p.names)
            await self.send_provider(dict(type=proto.C_SESSION_UPDATE, session=dict(sage=sage)))

    def meeting_speak(self):
        if self.identity.speak == "free":
            return "always"
        return "never" if self.client else "when_addressed"

    def _meeting_options(self):
        p = profile(self.config, self.identity)
        names = list(p.names) if p else ["Agent"]
        return {"speak": "never" if self.meeting_muted and not self.sage2 else self.meeting_speak(), "names": names}

    async def set_meeting_mute(self, muted: bool) -> None:
        if not self.config.meeting and not self.sage2:
            return
        async with self._mute_lock:
            self.meeting_muted = muted
            self.io.hold(muted)
            if self.sage2:
                if muted:
                    if self.config.meeting and (self._active_response or self.io.queued_frames()):
                        logger.info("[live] reply ended: meeting mute source=local")
                    if self._active_response:
                        self._muted.add(self._active_response)
                    self._flush_playback()
                if self.link:
                    await self.link.mute(muted)
                else:
                    await self.command(proto.C_SAGE_MUTE, on=muted)
                return
            if not self._caps.has(proto.CAP_SPEAK_CONTROL):
                return  # next handshake uses the current setting
            if muted:
                active = self._active_response
                await self.interrupt("meeting mute")
                if not active:
                    await self.send_provider(proto.response_cancel(None))
            await self.send_provider({"type": proto.C_SESSION_UPDATE, "session": {"sage": self._meeting_options()}})

    def on_keepalive(self) -> None:
        """"Keep going" on the idle warning: tell the server someone is
        still here (only one that has an idle close takes the message)."""
        msg = proto.keepalive(self._caps)
        if msg is not None and self._ws is not None:
            task = asyncio.ensure_future(self.send_provider(msg))
            self._tool_tasks.add(task)
            task.add_done_callback(self._tool_tasks.discard)
        self._clear_idle_warning("keep going")

    def _clear_idle_warning(self, why: str) -> None:
        if self._idle_warned:
            self._idle_warned = False
            self.io.send_event(vp.idle_cleared())
            logger.info("[live] peer %s idle warning cleared (%s)", self.context.peer_id, why)

    def _clock_ms(self) -> int:
        """The call's clock: the recording's when there is one (so a frame's
        time here is its frames/<t_ms>.jpg name), else monotonic."""
        return self.sinks.clock_ms()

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
            if await self.send_provider(proto.input_image_item(b64)):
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
            self.io.send_event(vp.camera(self.frames_dropped))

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
        if self._connections > 1:
            self.sinks.reconnect(self._connections)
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
        self._inject_utterance.clear()
        self._answer_utterance.clear()
        self._silenced.clear()
        self.effective = {}
        self._last_seq = 0
        logger.info(
            "[live] peer %s connected to %s model=%s voice=%s",
            self.context.peer_id, self.config.host(), self.config.model or "<server default>",
            self.config.voice or "<server default>",
        )
        try:
            try:
                hello = proto.parse(await asyncio.wait_for(ws.recv(), SEED_WAIT_S)) or {}
            except asyncio.TimeoutError:
                hello = {}  # ordinary servers may wait for session.update
            self._on_extensions(hello)
            self.io.progress(self.sent_frame, self.wants_playback)
            if self.config.meeting and not self._caps.has(proto.CAP_SPEAK_CONTROL):
                self._ending = "Meeting speak control unavailable"
                return
            # Legacy Realtime servers have no assist negotiation. Explicit
            # client mode still fails closed when sage.2 is unavailable.
            self.sage2 = (hello.get("session", {}).get("sage") or {}).get("protocol") == "sage.2"
            if not self.config.assists:
                self.client = self.sage2
            meeting = self._meeting_options() if self.config.meeting else None
            try:
                settings = proto.sage_settings(hello, self.client, meeting)
            except ValueError as exc:
                self._ending = str(exc)
                return
            if settings:
                from dataclasses import asdict
                if p := profile(self.config, self.identity):
                    settings["profile"] = asdict(p)
                if self.meeting_muted:
                    settings["mute"] = True
            mode = None
            if self._caps.has("echo_cancel"):
                mode = "cancelled" if self.context.echo_cancelled else "raw"
            # Opt-in until the acceptance loop has run against a server that offers it.
            self._cleaned_audio = (mode == "raw" and self._caps.has(proto.CAP_CLEANED_AUDIO)
                                   and self.config.cleaned)
            update = proto.session_update(
                instructions=INSTRUCTIONS if self.sinks.handover_allowed else PRIVATE_INSTRUCTIONS,
                tools=[TOOL] if self.sinks.handover_allowed else [], voice=self.config.voice,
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
                    logger.info("[live] peer %s input.echo=%s requested=%s", self.context.peer_id, actual, mode)
                    if actual != mode:
                        raise ValueError("unexpected Sage input echo")
                    if "cleaned_audio" in inputs and inputs["cleaned_audio"] is not self._cleaned_audio:
                        raise ValueError("unexpected Sage cleaned_audio setting")
                await self.on_provider_event(echo)
            async for raw in ws:
                event = proto.parse(raw)
                if event is not None:
                    await self.on_provider_event(event)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("[live] peer %s connection lost: %s", self.context.peer_id, type(e).__name__)
        finally:
            if self.link:
                logger.info("[live] peer %s speech-to-text summary %s", self.context.peer_id, self.link.stats)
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
            if not await self.send_provider(item):
                break
            self.seed_items_sent += 1
        if items:
            logger.info("[live] peer %s re-read the call to the new connection: %d line(s)",
                        self.context.peer_id, len(items))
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
            logger.info("[live] peer %s mic open (%d held chunk(s) sent)", self.context.peer_id, held)

    def _note_unit(self, event: Dict[str, Any]) -> None:
        """Diagnostics from the per-second units: a second the server could
        not produce in real time (slow or hitchy audio starts here), and what
        the listener had heard when each reply began (a reply that starts
        with nothing heard and nothing admitted was unprompted)."""
        spent = (event.get("compute") or 0) + (event.get("waited") or 0)
        if isinstance(spent, (int, float)) and spent > 0.9:
            logger.warning("[live] peer %s unit %s late: compute=%.2fs waited=%.2fs", self.context.peer_id,
                           event.get("seq"), event.get("compute") or 0, event.get("waited") or 0)
        if event.get("user_speaking") or event.get("admitted"):
            self._owed = True
        reply = event.get("reply_id")
        if reply and event.get("action") == "speak" and reply != self._noted_reply:
            self._noted_reply = reply
            evidence = event.get("evidence") or {}
            logger.info("[live] peer %s reply %s began: prompted=%s forced=%s rms=%s speech=%s", self.context.peer_id,
                        reply, self._owed, event.get("forced"), evidence.get("raw_rms"),
                        evidence.get("speech_probability"))
            self._owed = False

    def _on_extensions(self, event: Dict[str, Any]) -> None:
        ext = proto.server_extensions(event)
        if ext is None:
            return
        first = not self._caps_seen
        self._caps, self._caps_seen = ext, True
        if first:
            logger.info("[live] peer %s server extensions: %s", self.context.peer_id, ext)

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
                self._note_unit(event)
                for entry in event.get("admitted") or []:
                    self.admissions[entry["id"]] = (entry["kind"], event["input_seq"])
                    self._admitted(entry, event.get("reply_id"))
                if event.get("reply_id"):
                    self.reply_utterances[event["reply_id"]] = event.get("utterance_id")
                    self._mark_answered(event["reply_id"])
            elif kind == proto.S_SAGE_REPLY_DONE and isinstance(event.get("reply_id"), str) and event["reply_id"]:
                self.replies[event["reply_id"]] = event
                self._heard(event)
        if kind == proto.S_SAGE_FRAMES_CLEARED:
            dropped = event.get("dropped")
            if isinstance(dropped, int) and dropped > 0:
                self.frames_cleared_server += dropped
            logger.info("[live] peer %s server forgot %s camera frame(s)", self.context.peer_id, dropped)
        elif kind == proto.S_SAGE_IDLE_WARNING:
            if self.config.meeting:
                self.on_keepalive()
                return
            left = event.get("seconds_left")
            left = int(left) if isinstance(left, (int, float)) and not isinstance(left, bool) and left > 0 else 60
            self._idle_warned = True
            self.io.send_event(vp.idle_warning(left))
            logger.info("[live] peer %s server will close the call for silence in %ds", self.context.peer_id, left)
        elif kind == proto.S_SAGE_SESSION_ENDING:
            reason = str(event.get("reason") or "")
            self._ending = reason if reason in proto.ENDING_REASONS else (reason[:40] or "the server ended the session")
            logger.info("[live] peer %s server is ending the session: %s", self.context.peer_id, self._ending)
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
                        self.context.peer_id, event.get("kept_items"), event.get("kept_tokens"), dropped)
        elif kind in (proto.S_SAGE_REPLY_HELD, proto.S_SAGE_REPLY_DROPPED):
            if self.config.meeting and kind == proto.S_SAGE_REPLY_HELD:
                self.io.send_event(vp.reply_held(event))
            elif self.sage2 and kind == proto.S_SAGE_REPLY_DROPPED:
                self.io.send_event(vp.reply_dropped(event))
            logger.info("[live] peer %s %s held_id=%s utterance_id=%s held_seq=%s reason=%s",
                        self.context.peer_id, kind, event.get("held_id"), event.get("utterance_id"),
                        event.get("held_seq"), event.get("reason"))
        else:
            logger.debug("[live] peer %s unhandled server extension %s", self.context.peer_id, kind)

    # ── inbound events ────────────────────────────────────────────────

    async def on_provider_event(self, event: Dict[str, Any]) -> None:
        kind = event["type"]
        if self.sage2 and isinstance(event.get("seq"), int):
            if event["seq"] <= self._last_seq:
                return
            self._last_seq = event["seq"]
        if kind == proto.S_INPUT_CLEANED:
            if self.client and self.link:
                try:
                    self.link.cleaned(event)
                except Exception as exc:  # a malformed event must not end the call
                    self.link.fall_back(f"bad cleaned audio event ({type(exc).__name__})")
            return
        if kind == proto.S_SAGE_REPLY_DONE and event.get("reason") in ("interrupted", "cancelled", "canceled"):
            interrupter = self._interrupter(event)
            if event.get("reply_id") in self._silenced:
                # Stopped by Assist (a personal request handed over), not by anything said over it.
                logger.info("[live] sage.reply.done id=%s cause=%s silenced (personal request)",
                            event.get("reply_id"), event.get("cause"))
            else:
                logger.info("[live] sage.reply.done id=%s cause=%s interrupter=%s evidence=%s",
                            event.get("reply_id"), event.get("cause"), interrupter, event.get("evidence"))
            if interrupter and self.link:
                self.link.watch_interrupter(interrupter, event.get("reply_id"), event.get("cause"))
            if self.sage2 and not self.config.meeting and isinstance(event.get("reply_id"), str) and event["reply_id"]:
                # A call's reply cut off (barge-in, or stopped by Assist) gets no transcript
                # done from the server: record what it had said as the voice's line, marked cut,
                # never as a finished statement.
                item = event["reply_id"]
                self._interrupted_items.add(item)
                self._on_transcript("assistant", dict(item_id=item, transcript=event.get("text") or ""),
                                    final=True, ended=True)
        if kind == proto.S_SAGE_REPLY_DONE and event.get("text"):
            self.sinks.record("text", event["text"], event.get("reply_id"))
        if self.config.meeting and kind == proto.S_SAGE_REPLY_DONE:
            item = event.get("reply_id")
            cut = event.get("reason") in ("cancelled", "interrupted", "canceled")
            if cut and item:
                self._interrupted_items.add(item)
            if item:
                end = self.io.reply_ended(item, cut, self._audio_response, self._audio_item)
                if end.mute:
                    self._muted.add(item)
                if end.discard_tail:
                    self._tail.clear()
                if end.finish:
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
                    self.link = self._start_assist()
                    source = self.link.start_input(self._cleaned_audio)
                    self.sinks.note_stt(self.link.stats)
                    logger.info("[live] peer %s speech-to-text input: %s", self.context.peer_id, source)
                if self.meeting_muted != echo.get("mute"):
                    await self.command(proto.C_SAGE_MUTE, on=self.meeting_muted)
                if self.quiet != echo.get("quiet"):
                    await self.command(proto.C_SAGE_QUIET, on=self.quiet)
                await self._greet()
        elif self.sage2 and not self._ready:
            return
        # Even an unsolicited tool request must get a result. Route it
        # through the same local refusal as hosted calls, bypassing Assist.
        if self.link and (self.sinks.handover_allowed or kind != proto.S_FUNCTION_ARGS_DONE):
            handled = kind == proto.S_FUNCTION_ARGS_DONE and event.get("name") == TOOL_NAME
            if handled:
                cid = event.get("call_id")
                if not cid or cid in self._seen_calls:
                    return
                self._seen_calls.add(cid)
            await self.link.receive(event, tool_call=handled)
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
                self.io.progress(self.sent_frame, self.wants_playback)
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
        elif kind == proto.S_AUDIO_DONE and self.io.pad_each_item:
            self._end_audio_item()
        elif kind in (proto.S_INPUT_TRANSCRIPT_DELTA, proto.S_INPUT_TRANSCRIPT_DONE):
            if not self.client:
                self._on_transcript("user", event, final=kind == proto.S_INPUT_TRANSCRIPT_DONE)
        elif kind in (proto.S_AUDIO_TRANSCRIPT_DELTA, proto.S_AUDIO_TRANSCRIPT_DONE):
            self._on_transcript("assistant", event, final=kind == proto.S_AUDIO_TRANSCRIPT_DONE)
        elif kind == proto.S_INPUT_TRANSCRIPT_FAILED:
            logger.info("[live] peer %s could not transcribe one user turn", self.context.peer_id)
        elif kind == proto.S_ERROR:
            self._on_error(event)
        elif kind.startswith("sage."):
            await self._on_sage_event(kind, event)
        if kind == proto.S_PLAYBACK_CLEARED:
            target = event.get("response_id")
            item = event.get("item_id") or event.get("reply_id")
            if self.io.clear_playback(target, item, self._audio_response, self._audio_item):
                self._tail.clear()
        if self.sage2 and kind != proto.S_FUNCTION_ARGS_DONE:
            return
        if kind in (proto.S_FUNCTION_ARGS_DONE, proto.S_OUTPUT_ITEM_DONE, proto.S_ITEM_DONE, proto.S_RESPONSE_DONE):
            for call in proto.function_calls(event):
                if self.sage2:
                    if call["call_id"] in self._seen_calls:
                        continue
                    call["sage"] = {**(event.get("sage") or {}), **self.scope(), "call_id": call["call_id"]}
                self._start_tool(call)

    async def _greet(self) -> None:
        """Open a call with one short spoken line (greeting.py): it spends
        the server's echo warm-up before the user's first request. Once per
        call, on the connection that first sets the call up: never in a
        meeting, never on a reconnect to the server or a resumed session,
        never from a server without sage.inject. An ordinary inject, so the
        reply is a normal agent line and no hand-over or agent turn.
        Off unless the operator turned it on (PARLEY_LIVE_GREETING=1): by
        default a call opens with the ready tone (live_cues.py) and the
        server's warm-up falls on the first real answer."""
        if (self._greeted or not self.config.greeting or self.config.meeting
                or self._replacement or self._seed_lines):
            return
        self._greeted = True
        if not (self.sage2 and self._caps.has("inject")):
            return
        line = greeting.GREETER.line_for(self.context.chat_id)
        command = await self.command(proto.C_SAGE_INJECT, query=greeting.QUERY, content=line,
                                     expires_ms=GREETING_EXPIRES_MS)
        logger.info("[live] peer %s greeting %s: %r", self.context.peer_id, command, line)

    def _interrupter(self, event: Dict[str, Any]) -> Optional[str]:
        """The utterance that cut a reply: the one the server's units named
        next to that reply while it played, unless that is just the
        utterance the reply answers (then no new one was heard)."""
        if event.get("reason") != "interrupted" or event.get("reply_id") in self._silenced:
            return None
        uid = self.reply_utterances.get(event.get("reply_id"))
        return uid if isinstance(uid, str) and uid and uid != event.get("utterance_id") else None

    def _mark_ready(self) -> None:
        if self._ready:
            return
        self._ready = True
        self._session_ready.set()
        self._state("ready")
        # The client's "your turn" cue, as in the other call modes.
        if not self.io.send_event(vp.listening()):
            self._unannounced = True
        else:
            self._ready_cue()

    # -- call cues (live_cues.py, docs/LIVE_VOICE.md "Call cues") ----------

    def _renders_cue(self, name: str) -> bool:
        if self.config.meeting:
            return False
        mode = self.context.call_cues
        if mode == live_cues.STREAM:
            return True
        if mode == live_cues.LEGACY:
            return self.config.legacy_cues and name in (live_cues.READY, live_cues.ANSWER)
        return False

    def _sends_answering(self) -> bool:
        """A legacy client sounds its own answer cue (a second player, outside
        the call's echo cancelling) on ``answering``; the bridge renders that
        cue for it instead, so it is not told."""
        return not (self.context.call_cues == live_cues.LEGACY and self.config.legacy_cues)

    def _cue(self, name: str, *, before_next: bool = False) -> None:
        if not self._renders_cue(name):
            return
        pcm = live_cues.pcm(name, proto.SAMPLE_RATE, FRAME_BYTES)
        if before_next:
            pcm += live_cues.silence(live_cues.ANSWER_GAP_S, proto.SAMPLE_RATE, FRAME_BYTES)
        sent = self.io.cue(pcm, before_next=before_next)
        logger.info("[live] peer %s cue %s %s", self.context.peer_id, name, "in call audio" if sent else "not sent")

    def _ready_cue(self) -> None:
        """The ready tone: once per call, when the client is first told the
        call is listening. Never on a reconnect or in a meeting."""
        if self._ready_cued or self.config.meeting or self._replacement:
            return
        self._ready_cued = True
        self._cue(live_cues.READY)

    def _on_error(self, event: Dict[str, Any]) -> None:
        err = proto.error_summary(event)
        code = err["code"] or err["type"] or "error"
        if "cancel" in code and "not_active" in code:
            return  # we cancelled a reply the server had already finished
        message = safe_error_text(err["message"], self.config.api_key)
        logger.warning("[live] peer %s server error %s: %s", self.context.peer_id, code, message)
        self._state("error", message or code)

    def _flush_meeting_transcripts(self):
        # A dropped upstream can leave a transcript without reply.done.
        for item, text in list(self._meeting_transcripts.items()):
            self._on_transcript("assistant", dict(item_id=item, transcript=text), final=True, ended=True)

    def _note_item(self, event: Dict[str, Any]) -> None:
        item = event.get("item_id")
        if item and str(item) not in self._item_t:
            if (stamp := self.sinks.item_time()) is not None:
                if not self.config.meeting and len(self._item_t) > 2000:
                    self._item_t.clear()
                self._item_t[str(item)] = stamp

    async def _on_response_done(self, event: Dict[str, Any]) -> None:
        response = event.get("response") or {}
        status = str(response.get("status") or "")
        rid = str(response.get("id") or "")
        if self.config.meeting and not self.sage2:
            logger.info("[live] reply ended: %s source=response.done", status)
        end = self.io.response_ended(rid, status, self._active_response, self._audio_response)
        if end.mute:
            self._muted.add(rid)
        if end.discard_tail:
            self._tail.clear()
        if end.finish:
            self._finish_reply()
        if end.stale:
            return
        if end.report_cancel and rid not in self._muted:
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
            logger.warning("[live] peer %s response failed: %s", self.context.peer_id, message)
            self._state("error", message)

    # ── playback ──────────────────────────────────────────────────────

    def _reset_playback(self) -> None:
        self._audio_item = None
        self._audio_item_frames = 0
        self._tail.clear()

    def _flush_playback(self) -> int:
        """Stop sound now. Returns how many frames were still unplayed."""
        queued = self.io.queued_frames()
        self.io.cut()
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
        response = self.io.audio_response(response_id, self._active_response)
        if response is not None:
            response_id = response
            if response != self._audio_response:
                self._finish_reply()
                self._audio_response = response
            elif (item_id != self._audio_item and self._tail
                  and self.io.continue_item(self._tail, self._audio_item, response)):
                self._tail.clear()
        if item_id != self._audio_item:
            if self.io.pad_each_item:
                self._end_audio_item()
            self._audio_item = item_id
            self._audio_item_frames = 0
        if item_id:
            self._voiced[item_id] = None
            if len(self._voiced) > 256:
                del self._voiced[next(iter(self._voiced))]
        self._tail.extend(pcm)
        while len(self._tail) >= FRAME_BYTES:
            self.io.play(bytes(self._tail[:FRAME_BYTES]), item=item_id, response=response_id)
            del self._tail[:FRAME_BYTES]
            self._audio_item_frames += 1
        now = time.monotonic()
        if now - self._last_touch >= 5.0:
            self._last_touch = now
            self.io.touch()

    def _finish_reply(self):
        self._end_audio_item()
        self.io.finish()
        self._reset_playback()

    def _end_audio_item(self) -> None:
        """Play out the last partial frame of a finished item."""
        if self._tail:
            self.io.play(bytes(self._tail), item=self._audio_item, response=self._audio_response)  # the track pads it with silence
            self._tail.clear()
            self._audio_item_frames += 1

    async def _on_server_cancel(self, response_id: str) -> None:
        self._muted.add(response_id)
        playing = self.io.queued_frames() > 0 or bool(self._tail)
        if not playing:
            return
        unplayed = self._flush_playback()
        item, fed = self._audio_item, self._audio_item_frames
        self._reset_playback()
        if item:
            self._interrupted_items.add(item)
        logger.info("[live] peer %s server cancelled its reply: dropped %d ms of queued audio",
                    self.context.peer_id, unplayed * FRAME_MS)
        self.io.send_event(vp.interrupted())
        if item and fed:
            await self.send_provider(proto.item_truncate(item, max(0, fed - unplayed) * FRAME_MS))

    async def interrupt(self, why: str) -> None:
        """The user spoke over the model: silence now, then tell the server."""
        playing = self.io.queued_frames() > 0 or bool(self._tail)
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
            self.context.peer_id, why, unplayed * FRAME_MS,
        )
        self.io.send_event(vp.interrupted())
        if item and fed:
            heard_ms = max(0, fed - unplayed) * FRAME_MS
            await self.send_provider(proto.item_truncate(item, heard_ms))
        if active:
            await self.send_provider(proto.response_cancel(None if active == "active" else active))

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
            self.sinks.record("text", text, item_id)
        meta = {}
        if self.sage2:
            line = dict(self.scope(), kind="line", utterance_id=item_id if role == "user" else
                        self._answer_utterance.get(item_id) or self.reply_utterances.get(item_id))
            if role == "assistant":
                line["reply_id"] = item_id
            elif self.client:
                line["validated"] = True
            meta["live_ask"] = line
        payload = vp.transcript(
            role, text, final, self._line_id(item_id), live_ask=meta.get("live_ask"),
            interrupted=final and role == "assistant" and item_id in self._interrupted_items,
        )
        self.io.send_event(payload)
        if final:
            if (self.sage2 or self.config.meeting) and item_id:
                self._final_lines.add((role, item_id))
            self._lines.append((role, text))
            self._seed_lines.append((role, text))
            if role == "user":
                self._clear_idle_warning("speech")
            self.sinks.line(SpokenLine(role, payload["item_id"], text, bool(payload.get("interrupted")),
                                       self._item_t.get(item_id), self.identity.label, **meta))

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
            name=f"live-tool-{self.context.peer_id[:8]}",
        )
        self._tool_tasks.add(task)
        task.add_done_callback(self._tool_tasks.discard)

    async def _run_tool(self, call: Dict[str, str]) -> None:
        original = call.get("sage", {}).get("generation", self._generation)
        if not self.sinks.handover_allowed:
            reply = AgentReply(False, error="Say briefly: I can't look that up off the record.")
        else:
            reply = await self._call_agent(call)
        result = spoken_tool_output(reply, meeting=bool(self.config.meeting))
        # The task belongs to the call, even if its socket goes away.
        # run() cancels waiting tasks at hang-up.
        output = proto.function_output(call["call_id"], result)
        while not self.io.closed:
            await self._session_ready.wait()
            if not self._ready:
                continue
            generation = self._generation
            if call.get("sage") and generation != original:
                # Call IDs can be reused. Never satisfy a different session's call.
                if self.sage2 and reply.ok and not self.config.meeting and call["sage"].get("kind") == "delegate":
                    import uuid
                    command = uuid.uuid4().hex
                    # Known before it is sent: its reply may be handled while the send is awaited.
                    if (uid := call["sage"].get("user_message_id")) in self._unsaid:
                        self._unsaid_by[("inject", command)] = uid
                    # No Assist on this path (a server-hosted hand-over): cut here.
                    await self.command(proto.C_SAGE_INJECT, event_id=command, query=call["sage"]["request"],
                                       content=spoken(reply.text), expires_ms=12000)
                return
            if not await self.send_provider(output):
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
            if generation == self._generation and await self.send_provider(proto.response_create()):
                return
            if generation == self._generation:
                self._session_ready.clear()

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
        if not self.sinks.can_ask:
            return AgentReply(False, error="this call is not attached to a chat, so the agent cannot be asked")
        logger.info(
            "[live] peer %s asking the agent: %s%s", self.context.peer_id,
            request[:120], "..." if len(request) > 120 else "",
        )
        self.io.send_event(vp.delegation("started", request=request))
        self._cue(live_cues.HANDOVER)
        self.io.touch()
        started = time.monotonic()
        # The frames are chosen NOW (what the camera showed when asked) but
        # sent only if the camera was not turned off meanwhile: the request
        # may wait behind another one for minutes (duplex #2).
        frames, camera_gen = self.request_attachments(), self._camera_gen

        def attachments() -> list:
            if camera_gen != self._camera_gen:
                if frames:
                    logger.info("[live] peer %s camera turned off while the request waited; %d frame(s) withheld",
                                self.context.peer_id, len(frames))
                return []
            return frames

        try:
            # In meetings the speaker may be someone other than the owner.
            label = None if self.config.meeting else self.identity.label
            prompt = with_digest(request, list(self._lines), agent_label=None if wrapped else label)
            if self.config.meeting:
                if url := self.context.meeting_url:
                    stored = await meeting_context(url, self.context.chat_id)
                    if stored:
                        prompt = ("[Recent meeting transcript]\n" + stored[-DIGEST_MAX_CHARS:]
                                  + "\n\n[Request from the meeting]\n" + request)
                if not wrapped:
                    prompt = wrap_request(self.context, prompt, profile(self.config, self.identity))
            if meta:
                if self.config.meeting:
                    meta["meeting"] = True
                meta.setdefault("kind", "delegate")
                meta.setdefault("request", request.split("\n")[-1] if wrapped else request)
                # What the agent is given, split for the hand-over row's disclosure: the
                # request as sent and the call lines as sent (sent_parts). The frame
                # count (``pictures``) is set when the attachments are chosen.
                meta["sent_request"], meta["context"] = sent_parts(prompt)
                if not self.client or not self.sage2:
                    hosted_request(meta)
            reply = await self.sinks.ask(
                prompt, self.config.agent_timeout_s,
                attachments=attachments, **({"live_ask": meta} if meta else {}),
            )
            if meta and reply.ok:
                # From the ask to the answer, including any wait behind an earlier request.
                meta["answered_ms"] = int((time.monotonic() - started) * 1000)
            if reply.cancelled:
                # Withdrawn on the call (Assist on_cancel): never spoken. The row records it,
                # with an answer only if the agent finished one before the stop.
                if meta:
                    meta["cancelled"] = True
                    self.sinks.completion(meta, reply.text)
            elif reply.ok and self._tracks(meta):
                # One completion, once the call knows whether it was spoken.
                self._await_speech(meta, reply.text)
            elif meta and reply.ok and not (wrapped and meta["kind"] == "check"):
                self.sinks.completion(meta, reply.text)
            elif reply.pending:
                # The agent is still working; its answer reaches the chat later, unspoken.
                self._unspoken(meta)
        except asyncio.CancelledError:
            # Hung up (or the connection that asked went away) while the
            # agent worked: the answer reaches the chat, never the call. One already
            # withdrawn (Assist on_cancel) is recorded as that, whatever the server reports.
            if meta and meta.get("cancelled"):
                self.sinks.completion(meta, "")
            else:
                self._unspoken(meta)
            raise
        except Exception as e:
            logger.exception("[live] peer %s agent request failed", self.context.peer_id)
            reply = AgentReply(False, error=f"the agent could not be asked ({type(e).__name__})")
        logger.info(
            "[live] peer %s agent %s after %.1fs (%d chars)", self.context.peer_id,
            "answered" if reply.ok else f"failed: {reply.error}", time.monotonic() - started, len(reply.text),
        )
        self.io.send_event(vp.delegation("cancelled") if reply.cancelled else vp.delegation("finished") if reply.ok
                           else vp.delegation("failed", detail=reply.error))
        return reply


    # ── was the answer spoken? (docs/LIVE_VOICE.md §7) ─────────────────

    def _tracks(self, meta) -> bool:
        """A call's delegation whose turn is in the chat. Not a check (not an
        answer to speak) and not a meeting (its written answer is folded into
        the hand-over row, so "not spoken" would point at nothing visible).
        Only Sage 2.1 metadata carries a call id."""
        return bool(meta and not self.config.meeting and not meta.get("meeting")
                    and meta.get("kind") == "delegate" and isinstance(meta.get("user_message_id"), str)
                    and isinstance(meta.get("call_id"), str))

    def _await_speech(self, meta, answer: str) -> None:
        uid = meta["user_message_id"]
        self._unsaid[uid] = {"meta": meta, "answer": answer, "spoken": "no", "replies": set()}
        generation = meta.get("generation") if isinstance(meta.get("generation"), int) else self._generation
        self._unsaid_by[("result", generation, meta["call_id"])] = uid

    def _unspoken(self, meta) -> None:
        """Hung up, or the agent ran out of time: nothing of it was said."""
        if self._tracks(meta) and meta["user_message_id"] not in self._unsaid:
            self._unsaid[meta["user_message_id"]] = {"meta": meta, "answer": "", "spoken": "no", "replies": set()}

    def _source_key(self, source):
        """What a reply spoke, from ``sage.reply.done.source`` /
        ``sage.unit.admitted``: never raises, whatever the shape."""
        if not isinstance(source, dict):
            return None
        kind = source.get("kind")
        if not isinstance(kind, str):
            return None
        if kind == "model":
            return "model"
        ident = source.get("call_id" if kind == "result" else "command_id" if kind == "inject" else "id")
        if not isinstance(ident, str) or not ident:
            ident = source.get("id")
        if not isinstance(ident, str) or not ident:
            return None
        if kind == "result":
            return ("result", self._generation, ident)
        if kind == "inject":
            return ("inject", ident)
        return None

    def _admitted(self, entry, reply_id) -> None:
        """A unit admitted a result into a reply: its audio is that answer.
        The first time for a hand-over, tell the client (``live-delegation``
        ``answering``): the unit arrives before the reply's audio, so the
        client can sound its "answer arriving" cue just before the answer.
        Once per hand-over, whatever replies later carry it; never in a
        meeting (``_tracks``)."""
        key = self._source_key(entry)
        uid = self._unsaid_by.get(key) if isinstance(key, tuple) else None
        if uid in self._unsaid and isinstance(reply_id, str):
            record = self._unsaid[uid]
            record["replies"].add(reply_id)
            if key[0] == "inject" and key[1] in self._inject_utterance:
                # Assist's inject goes without an utterance id, so the server files its reply
                # under whatever utterance is current; its line belongs with the hand-over's.
                self._answer_utterance[reply_id] = self._inject_utterance[key[1]]
                while len(self._answer_utterance) > 64:
                    del self._answer_utterance[next(iter(self._answer_utterance))]
            if not record.get("announced"):
                record["announced"] = True
                if self._sends_answering():
                    self.io.send_event(vp.delegation("answering"))
                # Queued ahead of the answer's audio, so it cannot overlap its
                # first words; skipped if some of that audio already went out.
                if reply_id not in self._voiced:
                    self._cue(live_cues.ANSWER, before_next=True)

    def _heard(self, event: Dict[str, Any]) -> None:
        """A reply finished. Completed and speaking a hand-over result
        (directly, or re-sent as an inject after a reconnect) = spoken; cut
        after some of its audio went out = cut (a later reply may still say
        it); cut before any audio = still not spoken."""
        key = self._source_key(event.get("source"))
        if key is None:
            return  # an older server's plain-word source, or none
        self._provenance = True
        uid = self._unsaid_by.get(key) if isinstance(key, tuple) else None
        entry = self._unsaid.get(uid) if uid else None
        if entry is None:
            return
        entry["replies"].add(event["reply_id"])
        if event.get("reason") == "completed":
            self._forget_unsaid(uid)
            self._settle(entry, "yes")
        elif event["reply_id"] in self._voiced:
            entry["spoken"] = "cut"

    def _forget_unsaid(self, uid: str) -> None:
        self._unsaid.pop(uid, None)
        for key in [k for k, v in self._unsaid_by.items() if v == uid]:
            del self._unsaid_by[key]

    def _settle_unsaid(self) -> None:
        """The call is over. Every answer not already marked spoken gets its
        one completion: cut when some of its audio went out, else not spoken
        — or, from a server that never said which reply spoke what, no mark
        at all (the answer itself is the agent's written reply in the chat)."""
        for entry in list(self._unsaid.values()):
            voiced = entry["spoken"] == "cut" or any(r in self._voiced for r in entry["replies"])
            spoken = ("cut" if voiced else "no") if self._provenance else None
            if entry["answer"] or spoken:
                self._settle(entry, spoken)
        self._unsaid.clear()
        self._unsaid_by.clear()


def spoken_tool_output(reply: AgentReply, *, meeting=False) -> Dict[str, Any]:
    """The tool result the speech model gets: the agent's reply as plain,
    capped text. The chat keeps the agent's reply as it was written. Only
    for calls the bridge answers without Assist (a server-hosted or legacy
    Realtime server, or the local refusal); Assist shapes its own."""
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


#: Section headers in the text handed to the agent (with_digest, request_agent).
DIGEST_HEADERS = ("[Live call, the last things said (most recent last)]", "[Recent meeting transcript]")
REQUEST_HEADERS = ("[Request from the live call]", "[Request from the meeting]")
#: A digest line that is not something said: who "the agent" is on this call.
_PREAMBLE_PREFIX = "[Live call:"


def sent_parts(prompt: str) -> Tuple[str, list]:
    """The text handed to the agent as (request, digest lines), for the
    hand-over row (``live_ask.sent_request`` / ``context``). Nothing is left
    out but the two section headers, which the row's own section titles
    replace: the request keeps every preamble line (a meeting's notice, who
    "the agent" is) and the request itself verbatim; the digest keeps the
    call's lines exactly as sent. A text without a digest is all request."""
    for header in REQUEST_HEADERS:
        head, sep, request = prompt.partition("\n\n" + header + "\n")
        if sep:
            break
    else:
        return prompt, []
    lines = head.split("\n")
    start = next((i for i, line in enumerate(lines) if line in DIGEST_HEADERS), None)
    if start is None:
        return prompt, []
    live = lines[start] == DIGEST_HEADERS[0]
    digest = lines[start + 1:]
    preamble = [line for line in digest if live and line.startswith(_PREAMBLE_PREFIX)]
    said = [line for line in digest if not (live and line.startswith(_PREAMBLE_PREFIX))]
    while said and not said[-1].strip():
        said.pop()   # a stored transcript's closing newline, not a line
    return "\n".join(lines[:start] + preamble + [request]), said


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
