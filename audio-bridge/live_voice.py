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

    {type:'live-state', state:'connecting'|'ready'|'reconnecting'|'error'|'failed', detail?}
    {type:'listening'}                      once per (re)connection, on ready
    {type:'live-transcript', role:'user'|'assistant', text, is_final, item_id, interrupted?}
    {type:'live-interrupted'}               playback was cut because the user spoke
    {type:'live-delegation', state:'started'|'finished'|'failed', request?, detail?}
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import urllib.parse
from dataclasses import dataclass
from typing import Any, Dict, Mapping, Optional, Set

import live_protocol as proto
from agent_turn import DEFAULT_TIMEOUT_S, AgentReply, AgentTurns
from catalogue import register_live_options
from providers.base import ProviderError, ProviderField, ProviderInfo, safe_error_text, ws_connect

logger = logging.getLogger(__name__)

FRAME_MS = 20
FRAME_BYTES = proto.SAMPLE_RATE * FRAME_MS // 1000 * 2
# Up to five minutes of reply may sit queued: the model produces speech
# several times faster than it is spoken, and its reader must not block.
MAX_PLAYBACK_FRAMES = 5 * 60 * 1000 // FRAME_MS

CONNECT_TIMEOUT_S = 10.0
RECONNECT_BASE_S = 0.5
RECONNECT_MAX_S = 8.0
# Consecutive failed connections before the call is told the server is gone.
MAX_CONNECT_FAILURES = 6
# How long a finished function waits for the model to stop talking before
# its result is handed over anyway.
RESULT_WAIT_FOR_IDLE_S = 30.0

DEFAULT_TRANSCRIBE_MODEL = "gpt-transcribe"
OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime"
OPENAI_REALTIME_MODEL = "gpt-realtime-2.1"

TOOL_NAME = "ask_agent"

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

    @classmethod
    def from_env(cls, environ: Optional[Mapping[str, str]] = None) -> "LiveConfig":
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
        )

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

    def __init__(self, peer, config: LiveConfig, track, agent: Optional[AgentTurns], send) -> None:
        self.peer = peer
        self.config = config
        self.track = track
        self.agent = agent
        self._send_dc = send
        self._ws = None
        self._generation = 0            # bumps on every (re)connection
        self._ready = False
        self._active_response: Optional[str] = None
        self._idle = asyncio.Event()
        self._idle.set()
        # Audio of these responses is dropped: they were interrupted and
        # their remaining deltas may still be in flight.
        self._muted: Set[str] = set()
        self._audio_item: Optional[str] = None   # item whose audio is being played
        self._audio_item_frames = 0
        self._tail = bytearray()                 # partial frame awaiting more audio
        self._seen_calls: Set[str] = set()
        self._tool_tasks: Set[asyncio.Task] = set()
        self._user_partial: Dict[str, str] = {}
        self._assistant_partial: Dict[str, str] = {}
        self._interrupted_items: Set[str] = set()
        self._last_touch = 0.0
        self._last_state: Optional[Dict[str, Any]] = None
        self._unannounced = False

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
        self._unannounced = False

    async def _send(self, event: Dict[str, Any]) -> bool:
        ws = self._ws
        if ws is None:
            return False
        try:
            await ws.send(json.dumps(event))
            return True
        except Exception:
            return False

    async def send_audio(self, pcm: bytes) -> None:
        """Mic audio, already 24 kHz mono. Dropped while disconnected."""
        if self._ws is not None and pcm:
            await self._send(proto.audio_append(pcm))

    # ── connection lifecycle ──────────────────────────────────────────

    async def run(self) -> None:
        failures = 0
        self._state("connecting")
        try:
            while not self.peer.closed:
                try:
                    ws = await asyncio.wait_for(
                        ws_connect(self.config.ws_url(), self.config.headers(), max_size=2**24),
                        CONNECT_TIMEOUT_S,
                    )
                except asyncio.CancelledError:
                    raise
                except ProviderError as e:
                    if e.kind == "auth":
                        self._state("failed", f"the live voice server refused the connection (HTTP {e.status})")
                        return
                    failures += 1
                    logger.warning("[live] peer %s connect refused: HTTP %s", self.peer.peer_id, e.status)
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
                    # A session that lasted is not part of a failing streak.
                    failures = 0 if time.monotonic() - connected_at > 5.0 else failures + 1
                if failures >= MAX_CONNECT_FAILURES:
                    self._state("failed", "the live voice server is not reachable")
                    return
                delay = min(RECONNECT_MAX_S, RECONNECT_BASE_S * (2 ** max(0, failures - 1)))
                self._state("reconnecting", f"retrying in {delay:.1f}s")
                await asyncio.sleep(delay)
        finally:
            for task in list(self._tool_tasks):
                task.cancel()
            await self._close_ws()

    async def _close_ws(self) -> None:
        ws, self._ws = self._ws, None
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass

    async def _serve(self, ws) -> None:
        """One connection: configure, then read until it ends."""
        self._generation += 1
        self._ws = ws
        self._ready = False
        self._active_response = None
        self._idle.set()
        self._muted.clear()
        self._reset_playback()
        logger.info(
            "[live] peer %s connected to %s model=%s voice=%s",
            self.peer.peer_id, self.config.host(), self.config.model or "<server default>",
            self.config.voice or "<server default>",
        )
        try:
            await ws.send(json.dumps(proto.session_update(
                instructions=INSTRUCTIONS, tools=[TOOL], voice=self.config.voice,
                transcription_model=self.config.transcribe_model,
            )))
            async for raw in ws:
                event = proto.parse(raw)
                if event is not None:
                    await self._on_event(event)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("[live] peer %s connection lost: %s", self.peer.peer_id, type(e).__name__)
        finally:
            self._ws = None
            self._ready = False
            self._active_response = None
            self._idle.set()
            # Whatever was queued belongs to a conversation that is gone.
            self._flush_playback()
            try:
                await asyncio.wait_for(ws.close(), 2.0)
            except (Exception, asyncio.CancelledError):
                pass

    # ── inbound events ────────────────────────────────────────────────

    async def _on_event(self, event: Dict[str, Any]) -> None:
        kind = event["type"]
        if not self._ready and kind in (proto.S_SPEECH_STARTED, proto.S_RESPONSE_CREATED, proto.S_AUDIO_DELTA):
            # A server that never acknowledged the configuration but is
            # plainly conversing: the call works, say so.
            self._mark_ready()
        if kind == proto.S_AUDIO_DELTA:
            self._on_audio(event)
        elif kind == proto.S_SESSION_UPDATED:
            self._mark_ready()
        elif kind == proto.S_SESSION_CREATED:
            pass  # configuration is already on its way; ready at session.updated
        elif kind == proto.S_SPEECH_STARTED:
            await self.interrupt("the user started speaking")
        elif kind == proto.S_RESPONSE_CREATED:
            self._active_response = str((event.get("response") or {}).get("id") or "") or "active"
            self._idle.clear()
        elif kind == proto.S_RESPONSE_DONE:
            await self._on_response_done(event)
        elif kind == proto.S_AUDIO_DONE:
            self._end_audio_item()
        elif kind in (proto.S_INPUT_TRANSCRIPT_DELTA, proto.S_INPUT_TRANSCRIPT_DONE):
            self._on_transcript("user", event, final=kind == proto.S_INPUT_TRANSCRIPT_DONE)
        elif kind in (proto.S_AUDIO_TRANSCRIPT_DELTA, proto.S_AUDIO_TRANSCRIPT_DONE):
            self._on_transcript("assistant", event, final=kind == proto.S_AUDIO_TRANSCRIPT_DONE)
        elif kind == proto.S_INPUT_TRANSCRIPT_FAILED:
            logger.info("[live] peer %s could not transcribe one user turn", self.peer.peer_id)
        elif kind == proto.S_ERROR:
            self._on_error(event)
        if kind in (proto.S_FUNCTION_ARGS_DONE, proto.S_OUTPUT_ITEM_DONE, proto.S_ITEM_DONE, proto.S_RESPONSE_DONE):
            for call in proto.function_calls(event):
                self._start_tool(call)

    def _mark_ready(self) -> None:
        if self._ready:
            return
        self._ready = True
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

    async def _on_response_done(self, event: Dict[str, Any]) -> None:
        response = event.get("response") or {}
        status = str(response.get("status") or "")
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
        if item_id != self._audio_item:
            self._end_audio_item()
            self._audio_item = item_id
            self._audio_item_frames = 0
        self._tail.extend(pcm)
        while len(self._tail) >= FRAME_BYTES:
            self.track.feed(bytes(self._tail[:FRAME_BYTES]))
            del self._tail[:FRAME_BYTES]
            self._audio_item_frames += 1
        now = time.monotonic()
        if now - self._last_touch >= 5.0:
            self._last_touch = now
            self.peer.touch()

    def _end_audio_item(self) -> None:
        """Play out the last partial frame of a finished item."""
        if self._tail:
            self.track.feed(bytes(self._tail))  # the track pads it with silence
            self._tail.clear()
            self._audio_item_frames += 1

    async def interrupt(self, why: str) -> None:
        """The user spoke over the model: silence now, then tell the server."""
        playing = self.track.queued_frames() > 0 or bool(self._tail)
        active = self._active_response
        if not playing and not active:
            return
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

    def _on_transcript(self, role: str, event: Dict[str, Any], *, final: bool) -> None:
        item_id = str(event.get("item_id") or "")
        partial = self._user_partial if role == "user" else self._assistant_partial
        if final:
            text = str(event.get("transcript") or "").strip() or partial.get(item_id, "").strip()
            partial.pop(item_id, None)
        else:
            partial[item_id] = partial.get(item_id, "") + str(event.get("delta") or "")
            text = partial[item_id].strip()
        if not text:
            return
        payload: Dict[str, Any] = {
            "type": "live-transcript", "role": role, "text": text,
            "is_final": final, "item_id": item_id,
        }
        if final and role == "assistant" and item_id in self._interrupted_items:
            payload["interrupted"] = True  # the user did not hear all of this
        self._dc(payload)
        if final:
            logger.info(
                "[live] peer %s %s said: %s%s", self.peer.peer_id, role,
                text[:120], "..." if len(text) > 120 else "",
            )

    # ── delegation ────────────────────────────────────────────────────

    def _start_tool(self, call: Dict[str, str]) -> None:
        if call["call_id"] in self._seen_calls:
            return
        self._seen_calls.add(call["call_id"])
        task = asyncio.create_task(
            self._run_tool(call, self._generation),
            name=f"live-tool-{self.peer.peer_id[:8]}",
        )
        self._tool_tasks.add(task)
        task.add_done_callback(self._tool_tasks.discard)

    async def _run_tool(self, call: Dict[str, str], generation: int) -> None:
        reply = await self._call_agent(call)
        if generation != self._generation or self._ws is None:
            # The connection that asked is gone, and the new one never
            # heard of this call. The answer is in the chat regardless.
            logger.info("[live] peer %s tool result arrived after a reconnect; not spoken", self.peer.peer_id)
            self._dc({"type": "live-delegation", "state": "failed", "detail": "the call reconnected before the agent answered; its reply is in the chat"})
            return
        await self._send(proto.function_output(call["call_id"], reply.as_tool_output()))
        # Asking for a response while one is in progress is an error, so
        # let the model finish whatever it is saying first.
        try:
            await asyncio.wait_for(self._idle.wait(), RESULT_WAIT_FOR_IDLE_S)
        except asyncio.TimeoutError:
            pass
        if generation == self._generation:
            await self._send(proto.response_create())

    async def _call_agent(self, call: Dict[str, str]) -> AgentReply:
        if call["name"] != TOOL_NAME:
            return AgentReply(False, error=f"unknown function {call['name']}")
        try:
            args = json.loads(call["arguments"] or "{}")
            request = str((args or {}).get("request") or "").strip()
        except (ValueError, TypeError, AttributeError):
            request = ""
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
        try:
            reply = await self.agent.ask(request, self.config.agent_timeout_s)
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
                await session.send_audio(pcm)
    except asyncio.CancelledError:
        raise
    except Exception as e:  # MediaStreamError when the remote half-closes
        logger.debug("[live] peer %s mic pump exit: %s", peer.peer_id, e)


def attach(peer, config: LiveConfig, *, proxy_url: Optional[str]) -> None:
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
    if chat_id:
        agent = AgentTurns(proxy_url or "http://127.0.0.1:3001", str(chat_id))
        peer.parley_stream_task = asyncio.create_task(
            agent.run(), name=f"live-agent-stream-{peer.peer_id[:8]}",
        )

    session = LiveSession(peer, config, track, agent, stt_bridge._send_data_channel)
    peer.extra["live_session"] = session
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
    "INSTRUCTIONS", "TOOL", "TOOL_NAME", "LiveConfig", "LiveSession", "attach",
    "make_mic_resampler", "mic_frame_to_pcm",
]
