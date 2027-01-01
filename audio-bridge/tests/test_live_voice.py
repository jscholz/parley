"""Live voice against a fake Realtime-compatible server (fake_realtime.py)
and a fake proxy: session setup, audio both ways with the sample rates
checked numerically, interruption, the ask_agent round trip, the older
event names, reconnection, and no key in any log line."""

import asyncio
import contextlib
import json
import logging
import os
import re
import sys

import aiohttp
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeProxy, FakeRealtimeServer  # noqa: E402
from fakes import SECRET, dominant_hz, rms, serve, tone  # noqa: E402

import agent_turn  # noqa: E402
import live_protocol as proto  # noqa: E402
import live_session
import live_voice  # noqa: E402
import signaling  # noqa: E402
from agent_turn import AgentTurns  # noqa: E402
from catalogue import build_catalogue  # noqa: E402
from config import VoiceConfig  # noqa: E402
from live_sinks import SinkDeps, sinks_for
from live_io import RtcIO
from live_context import StartContext
from live_voice import INSTRUCTIONS, TOOL, LiveConfig, LiveSession  # noqa: E402
from tts_bridge import PCMTrack  # noqa: E402


class _Peer:
    def __init__(self):
        self.peer_id = "live-test-peer-0001"
        self.closed = False
        self.extra = {}
        self.touched = 0

    def touch(self):
        self.touched += 1


class _Call:
    def __init__(self, session, track, peer, sent, task):
        self.session, self.track, self.peer, self.sent, self.task = session, track, peer, sent, task

    def states(self):
        return [e["state"] for e in self.sent if e["type"] == "live-state"]

    def of(self, kind):
        return [e for e in self.sent if e["type"] == kind]

    def queued_pcm(self) -> bytes:
        out = bytearray()
        while not self.track._frame_queue.empty():  # noqa: SLF001
            out.extend(self.track._frame_queue.get_nowait())  # noqa: SLF001
        return bytes(out)


async def until(predicate, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.005)


@contextlib.asynccontextmanager
async def live_call(server, proxy=None, *, wait_ready=True, start=None, spec=None, transcript_proxy=None, **config):
    async with contextlib.AsyncExitStack() as stack:
        base = await stack.enter_async_context(serve(server.routes))
        agent = agent_task = None
        if proxy is not None:
            proxy_base = await stack.enter_async_context(serve(proxy.routes))
            agent = AgentTurns(proxy_base, "chat-1")
            agent_task = asyncio.create_task(agent.run())
        peer, sent = _Peer(), []
        track = PCMTrack(sample_rate=proto.SAMPLE_RATE, max_frames=live_voice.MAX_PLAYBACK_FRAMES)
        from dataclasses import replace
        cfg = replace(LiveConfig.from_env(), **{"url": base + "/v1/realtime", "api_key": SECRET, "model": "test-realtime", "voice": "marin", **config})
        context = StartContext.admit(cfg, peer.peer_id, start or {}, stt_spec=spec,
                                     chat_id="room" if transcript_proxy else "chat-1",
                                     proxy_url=transcript_proxy or (agent.proxy_url if agent else None))
        sinks = sinks_for(context, SinkDeps(lambda *_: agent, lambda *_: None))
        session = LiveSession(context, RtcIO(peer, track, lambda _peer, payload: (sent.append(payload), True)[1]), sinks)
        task = asyncio.create_task(session.run())
        call = _Call(session, track, peer, sent, task)
        try:
            if wait_ready:
                await until(lambda: "ready" in call.states())
            yield call
        finally:
            peer.closed = True
            for t in (task, agent_task):
                if t is not None:
                    t.cancel()
            await asyncio.gather(*[t for t in (task, agent_task) if t is not None], return_exceptions=True)


@pytest.fixture(autouse=True)
def _fast_reconnects(monkeypatch):
    monkeypatch.setattr(live_session, "RECONNECT_BASE_S", 0.02)
    monkeypatch.setattr(live_session, "RECONNECT_MAX_S", 0.05)


# ── session setup ─────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_handshake_and_session_configuration(caplog):
    caplog.set_level(logging.DEBUG)
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        conn = server.connections[0]
        assert conn["query"] == {"model": "test-realtime"}
        assert conn["headers"]["Authorization"] == f"Bearer {SECRET}"
        assert "OpenAI-Beta" not in conn["headers"]
        assert server.events[0] == {"type": "session.update", "session": {
            "type": "realtime",
            "instructions": INSTRUCTIONS,
            "output_modalities": ["audio"],
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "turn_detection": {"type": "server_vad", "create_response": True, "interrupt_response": True},
                    "transcription": {"model": "gpt-transcribe"},
                },
                "output": {"format": {"type": "audio/pcm", "rate": 24000}, "voice": "marin"},
            },
            "tools": [{
                "type": "function", "name": "ask_agent", "description": TOOL["description"],
                "parameters": {"type": "object", "properties": {"request": TOOL["parameters"]["properties"]["request"]}, "required": ["request"]},
            }],
            "tool_choice": "auto",
        }}
        assert call.states() == ["connecting", "ready"]
        assert call.of("listening") == [{"type": "listening"}]  # the client's "your turn" cue
    assert SECRET not in caplog.text


def test_connection_url_and_optional_parts():
    assert LiveConfig(url="wss://api.openai.com/v1/realtime", model="gpt-realtime-2.1").ws_url() == "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1"
    assert LiveConfig(url="http://127.0.0.1:8000/v1/realtime").ws_url() == "ws://127.0.0.1:8000/v1/realtime"
    assert LiveConfig(url="wss://h/v1/realtime?model=a", model="b").ws_url() == "wss://h/v1/realtime?model=a"
    assert LiveConfig(url="ws://h/rt").headers() == {}
    cfg = LiveConfig.from_env({"PARLEY_LIVE_URL": " ws://h/rt ", "PARLEY_LIVE_TRANSCRIBE_MODEL": "none", "PARLEY_LIVE_AGENT_TIMEOUT_S": "45"})
    assert (cfg.url, cfg.api_key, cfg.model, cfg.voice, cfg.transcribe_model, cfg.agent_timeout_s) == ("ws://h/rt", None, None, None, None, 45.0)
    assert not LiveConfig.from_env({}).configured
    minimal = proto.session_update(instructions="x", tools=[])
    assert "transcription" not in minimal["session"]["audio"]["input"] and "voice" not in minimal["session"]["audio"]["output"]


# ── audio in: browser mic → 24 kHz PCM on the wire ────────────────────

def _mic_frames(seconds=1.0, freq=440.0):
    """What aiortc hands us from a browser: 48 kHz stereo, 20 ms frames."""
    import numpy as np
    from av.audio.frame import AudioFrame

    mono = np.frombuffer(tone(48000, seconds, freq=freq), dtype=np.int16)
    frames = []
    for i in range(0, len(mono), 960):
        chunk = mono[i:i + 960]
        stereo = np.column_stack([chunk, chunk]).reshape(1, -1)
        frame = AudioFrame.from_ndarray(stereo.copy(), format="s16", layout="stereo")
        frame.sample_rate = 48000
        frames.append(frame)
    return frames


class _MicTrack:
    kind = "audio"

    def __init__(self, frames):
        self._frames = list(frames)

    async def recv(self):
        if not self._frames:
            raise RuntimeError("track ended")
        await asyncio.sleep(0)
        return self._frames.pop(0)


@pytest.mark.asyncio
async def test_mic_audio_reaches_the_server_at_24k():
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        await live_voice._pump_mic(_MicTrack(_mic_frames(1.0, 440.0)), call.session, call.peer)  # noqa: SLF001
        await until(lambda: len(server.audio) >= 24000 * 2 * 0.95)
        await asyncio.sleep(0.05)
    pcm = bytes(server.audio)
    assert abs(len(pcm) // 2 - 24000) <= 240          # one second of 48 kHz in → one second at 24 kHz
    assert abs(dominant_hz(pcm, 24000) - 440.0) <= 2.0
    assert abs(rms(pcm[2000:-2000]) - 10000 / 2 ** 0.5) < 400
    assert call.peer.touched >= 1                      # mic audio keeps the peer alive


# ── audio out: model speech → the peer's outbound track ───────────────

@pytest.mark.asyncio
async def test_model_audio_is_played_unchanged_at_24k():
    server = FakeRealtimeServer()
    speech = tone(24000, 1.0, freq=330.0)
    # A client that sounds its own cues: nothing is mixed into the call audio.
    async with live_call(server, start={"callCues": "output"}) as call:
        await server.say("Hello there.", speech)
        await until(lambda: call.of("live-transcript") and call.of("live-transcript")[-1]["is_final"])
        frame = await call.track.recv()
        assert (frame.sample_rate, frame.samples) == (24000, 480)
        first = frame.to_ndarray().tobytes()
        rest = call.queued_pcm()
    played = first + rest
    assert played[:len(speech)] == speech              # no resampling on the way out
    assert len(played) - len(speech) < live_voice.FRAME_BYTES and not any(played[len(speech):])
    assert abs(dominant_hz(played[:len(speech)], 24000) - 330.0) <= 2.0
    assert call.of("live-transcript")[-1] == {
        "type": "live-transcript", "role": "assistant", "text": "Hello there.", "is_final": True, "item_id": "item_asst_1",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("save", ["text", "full"])
async def test_user_transcript_is_forwarded_and_only_logged_for_full(caplog, save):
    caplog.set_level(logging.INFO)
    server = FakeRealtimeServer()
    async with live_call(server, save=save) as call:
        await server.user_speaks("What is on my calendar?")
        await until(lambda: any(e["is_final"] for e in call.of("live-transcript")))
        events = call.of("live-transcript")
    assert [(e["text"], e["is_final"]) for e in events] == [
        ("What is on", False), ("What is on my calendar?", False), ("What is on my calendar?", True),
    ]
    assert all(e["role"] == "user" and e["item_id"] == "item_user_1" for e in events)
    assert ("user said: What is on my calendar?" in caplog.text) == (save == "full")


# ── interruption ──────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_interruption_flushes_playback_and_cancels_the_reply():
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        await server.start_reply("resp_long", "item_long")
        await server.reply_audio(tone(24000, 5.0), "resp_long", "item_long")
        await until(lambda: call.track.queued_frames() >= 249)
        for _ in range(5):                               # 100 ms reaches the listener
            await call.track.recv()
        await server.send("input_audio_buffer.speech_started", item_id="item_user_2", audio_start_ms=5000)
        await until(lambda: server.sent("response.cancel"))
        assert call.track.queued_frames() == 0           # nothing more is played
        assert not call.track.is_active() or call.track.is_halt_tail()
        assert server.sent("conversation.item.truncate") == [
            {"type": "conversation.item.truncate", "item_id": "item_long", "content_index": 0, "audio_end_ms": 100},
        ]
        assert server.sent("response.cancel") == [{"type": "response.cancel", "response_id": "resp_long"}]
        assert call.of("live-interrupted") == [{"type": "live-interrupted"}]
        # Audio of the cancelled reply that was still on its way is not played.
        await server.reply_audio(tone(24000, 0.5), "resp_long", "item_long")
        await server.send("response.output_audio_transcript.done", response_id="resp_long", item_id="item_long", transcript="A very long answer")
        await until(lambda: call.of("live-transcript"))
        assert call.track.queued_frames() == 0
        assert call.of("live-transcript")[-1]["interrupted"] is True
        # The next reply plays normally.
        await server.say("Yes?", tone(24000, 0.2), "resp_next", "item_next")
        await until(lambda: call.track.queued_frames() == 10)


@pytest.mark.asyncio
async def test_speech_with_nothing_playing_sends_nothing():
    server = FakeRealtimeServer()
    async with live_call(server):
        await server.user_speaks("Hello")
        await asyncio.sleep(0.1)
    assert not server.sent("response.cancel") and not server.sent("conversation.item.truncate")


# ── delegation ────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_off_answers_locally_without_agent_rows_or_dump(monkeypatch, tmp_path, caplog):
    monkeypatch.setenv("PARLEY_LIVE_DUMP_DIR", str(tmp_path))
    caplog.set_level(logging.INFO)
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy, save="off") as call:
        assert call.session.sinks.agent is None and call.session.sinks.recorder is None
        assert not server.events[0]["session"]["tools"]
        assert "off the record" in server.events[0]["session"]["instructions"]
        await server.user_speaks("Private words", item_id="item_u1")
        await server.say("Hello", tone(24000, 0.1), "resp_1", "item_a1")
        await server.call_function("ask_agent", {"request": "What's on my calendar?"})
        await until(lambda: server.sent("response.create"))
        outputs = server.sent("conversation.item.create")
        assert len(outputs) == 1
        item = outputs[0]["item"]
        assert (item["type"], item["call_id"]) == ("function_call_output", "call_1")
        assert "off the record" in json.loads(item["output"])["error"]
        assert not call.of("live-delegation")
    assert not proxy.posts and not proxy.live_rows
    assert "Private words" not in caplog.text and not list(tmp_path.iterdir())


@pytest.mark.asyncio
async def test_ask_agent_round_trip_through_the_proxy(caplog):
    caplog.set_level(logging.DEBUG)
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy) as call:
        await call.session.update_profile(call.session.identity.updated({"agentLabel": "Atlas"}))
        await server.call_function("ask_agent", {"request": "What is on my calendar tomorrow?"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        post = proxy.posts[0]
        # Marked as the call asking (box round 1): clients show one compact
        # line; not a dictation, so no [voice] tag on the agent's side.
        assert post["chat_id"] == "chat-1" and post["origin"] == "live_ask" and "voice" not in post
        assert "“Atlas” refers to you, the agent" in post["text"]
        assert post["text"].endswith("[Request from the live call]\nWhat is on my calendar tomorrow?")
        assert post["user_message_id"].startswith("umsg_")
        # The model keeps talking while the agent works; the call stays up.
        await server.say("Let me check.", tone(24000, 0.2), "resp_wait", "item_wait")
        await asyncio.sleep(0.3)
        assert not server.sent("conversation.item.create")
        await proxy.agent_replies("You have **two** meetings: standup at 9 and a review at 2.")
        await until(lambda: server.sent("response.create"))
        outputs = server.sent("conversation.item.create")
        assert len(proxy.posts) == 1 and len(outputs) == 1   # announced four ways, run once
        item = outputs[0]["item"]
        assert (item["type"], item["call_id"]) == ("function_call_output", "call_1")
        # The model gets plain text; the chat keeps the agent's Markdown.
        assert json.loads(item["output"]) == {"reply": "You have two meetings: standup at 9 and a review at 2."}
        order = [e["type"] for e in server.events]
        assert order.index("conversation.item.create") < order.index("response.create")
        assert [e["state"] for e in call.of("live-delegation")] == ["started", "finished"]
        assert call.states() == ["connecting", "ready"]
    assert SECRET not in caplog.text


@pytest.mark.asyncio
async def test_agent_without_turn_brackets_and_agent_failures(monkeypatch):
    monkeypatch.setattr(agent_turn, "QUIET_AFTER_REPLY_S", 0.15)
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy):
        await server.call_function("ask_agent", {"request": "Ping"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        await proxy.agent_replies("Pong.", lifecycle=False)
        await until(lambda: server.sent("response.create"))
        assert json.loads(server.sent("conversation.item.create")[0]["item"]["output"]) == {"reply": "Pong."}

    server, proxy = FakeRealtimeServer(), FakeProxy(post_status=503)
    async with live_call(server, proxy) as call:
        await server.call_function("ask_agent", {"request": "Ping"})
        await until(lambda: server.sent("response.create"))
        out = json.loads(server.sent("conversation.item.create")[0]["item"]["output"])
        assert out == {"error": "the agent could not be reached (HTTP 503)"}
        assert [e["state"] for e in call.of("live-delegation")] == ["started", "failed"]
        assert call.of("live-delegation")[-1]["detail"] == "the agent could not be reached (HTTP 503)"
        # Bad arguments and unknown functions are answered, not dropped.
        await server.call_function("ask_agent", {}, call_id="call_2")
        await server.call_function("format_disk", {"x": 1}, call_id="call_3")
        await until(lambda: len(server.sent("conversation.item.create")) == 3)
        errors = [json.loads(e["item"]["output"])["error"] for e in server.sent("conversation.item.create")[1:]]
        assert errors == ["the request was empty", "unknown function format_disk"]


@pytest.mark.asyncio
async def test_a_slow_agent_times_out_without_ending_the_call(monkeypatch):
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy, agent_timeout_s=0.2) as call:
        await server.call_function("ask_agent", {"request": "Do the long thing"})
        await until(lambda: server.sent("response.create"))
        out = json.loads(server.sent("conversation.item.create")[0]["item"]["output"])
        assert "has not finished" in out["error"]
        await server.say("Still here.", tone(24000, 0.1), "resp_after", "item_after")
        await until(lambda: call.track.queued_frames() == 5)
        assert "failed" not in call.states() and "reconnecting" not in call.states()


@pytest.mark.asyncio
async def test_a_call_without_a_chat_answers_the_model_instead_of_hanging():
    server = FakeRealtimeServer()
    async with live_call(server) as call:      # no proxy, no chat: agent is None
        await server.call_function("ask_agent", {"request": "Anything"})
        await until(lambda: server.sent("response.create"))
        out = json.loads(server.sent("conversation.item.create")[0]["item"]["output"])
        assert "not attached to a chat" in out["error"]


# ── tolerant reading ──────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_preview_generation_event_names_are_understood():
    server = FakeRealtimeServer(legacy=True)
    speech = tone(24000, 0.4, freq=500.0)
    async with live_call(server) as call:
        await server.say("Older server.", speech)
        await until(lambda: any(e["is_final"] for e in call.of("live-transcript")))
        assert call.queued_pcm()[:len(speech)] == speech
        assert call.of("live-transcript")[-1]["text"] == "Older server."
        # Strict writer: nothing the bridge sent uses a name outside the contract.
        assert {e["type"] for e in server.events} <= proto.CLIENT_EVENTS
    assert proto.canonical("response.audio.delta") == proto.S_AUDIO_DELTA
    assert proto.canonical("response.output_audio.delta") == proto.S_AUDIO_DELTA
    assert proto.canonical("something.new") == "something.new"
    assert proto.parse(b"\x00\x01") is None and proto.parse("not json") is None


def test_event_names_live_in_one_module():
    source = open(os.path.join(os.path.dirname(__file__), "..", "live_session.py")).read()
    literal = re.compile(r"""["'](?:session|response|conversation|input_audio_buffer|output_audio_buffer)\.[a-z_.]+["']""")
    assert literal.findall(source) == []


@pytest.mark.asyncio
async def test_a_server_that_never_acknowledges_still_becomes_ready():
    server = FakeRealtimeServer(acknowledge=False)
    async with live_call(server, wait_ready=False) as call:
        await until(lambda: server.sent("session.update"))
        assert call.states() == ["connecting"]
        await server.say("Hi.", tone(24000, 0.1))
        await until(lambda: "ready" in call.states())


@pytest.mark.asyncio
async def test_state_is_announced_once_the_data_channel_can_carry_it():
    """The model server usually answers before the client's data channel is
    writable; the state and the listening cue must not be lost to that."""
    server = FakeRealtimeServer()
    async with serve(server.routes) as base:
        peer, delivered, channel_open = _Peer(), [], [False]

        def send(_peer, payload):
            if channel_open[0]:
                delivered.append(payload)
            return channel_open[0]

        track = PCMTrack(sample_rate=proto.SAMPLE_RATE, max_frames=100)
        context = StartContext.admit(LiveConfig(url=base + "/v1/realtime"), peer.peer_id, {})
        sinks = sinks_for(context, SinkDeps(lambda *_: None, lambda *_: None))
        session = LiveSession(context, RtcIO(peer, track, send), sinks)
        task = asyncio.create_task(session.run())
        try:
            await until(lambda: session._ready)  # noqa: SLF001
            assert delivered == []
            session.announce_if_needed()         # still closed: nothing, and nothing forgotten
            channel_open[0] = True
            session.announce_if_needed()         # what the mic pump does on every frame
            # …and whether the call is recorded (no recorder here: it is not).
            assert delivered == [{"type": "live-state", "state": "ready"}, {"type": "listening"},
                                 {"type": "live-recording", "state": "off"}]
            session.announce_if_needed()
            assert len(delivered) == 3           # once
        finally:
            peer.closed = True
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


# ── errors and reconnection ───────────────────────────────────────────

@pytest.mark.asyncio
async def test_server_errors_surface_without_ending_the_session(caplog):
    caplog.set_level(logging.DEBUG)
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        await server.send("error", error={"type": "invalid_request_error", "code": "invalid_value", "message": f"Bad thing with {SECRET}", "param": None})
        await until(lambda: "error" in call.states())
        detail = call.of("live-state")[-1]["detail"]
        assert detail == "Bad thing with [redacted]"
        # Cancelling a reply that had already ended is not worth reporting.
        await server.send("error", error={"type": "invalid_request_error", "code": "response_cancel_not_active", "message": "no active response"})
        await server.send("response.created", response={"id": "resp_f", "status": "in_progress"})
        await server.send("response.done", response={"id": "resp_f", "status": "failed", "status_details": {"type": "failed", "error": {"code": "server_error", "message": "model crashed"}}})
        await until(lambda: call.states().count("error") == 2)
        assert call.of("live-state")[-1]["detail"] == "model crashed"
        await server.say("Still fine.", tone(24000, 0.1))
        await until(lambda: call.track.queued_frames() == 5)
        assert len(server.connections) == 1
    assert SECRET not in caplog.text


@pytest.mark.asyncio
async def test_reconnect_after_a_dropped_connection(caplog):
    caplog.set_level(logging.DEBUG)
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        await server.start_reply()
        await server.reply_audio(tone(24000, 2.0))
        await until(lambda: call.track.queued_frames() > 50)
        await server.drop()
        await until(lambda: call.states().count("ready") == 2)
        assert call.states() == ["connecting", "ready", "reconnecting", "ready"]
        assert call.track.queued_frames() == 0           # the lost conversation's audio is not played
        assert len(server.connections) == 2
        assert len(server.sent("session.update")) == 2   # the new session is configured again
        assert len(call.of("listening")) == 2
        await server.say("Back.", tone(24000, 0.1), "resp_2", "item_2")
        await until(lambda: call.track.queued_frames() == 5)
    assert SECRET not in caplog.text


@pytest.mark.asyncio
async def test_a_refused_key_fails_once_and_an_unreachable_server_gives_up(monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    server = FakeRealtimeServer(refuse=401)
    async with live_call(server, wait_ready=False) as call:
        await until(lambda: "failed" in call.states())
        await asyncio.sleep(0.1)
        assert len(server.connections) == 1              # a wrong key is not retried
        assert "HTTP 401" in call.of("live-state")[-1]["detail"]
    monkeypatch.setattr(live_session, "MAX_CONNECT_FAILURES", 3)
    server = FakeRealtimeServer(refuse=503)
    async with live_call(server, wait_ready=False) as call:
        await until(lambda: "failed" in call.states())
        assert len(server.connections) == 3
        assert call.states() == ["connecting", "reconnecting", "reconnecting", "failed"]
    assert SECRET not in caplog.text


# ── agent turn watcher on its own ─────────────────────────────────────

@pytest.mark.asyncio
async def test_agent_turns_pick_the_final_bubble_and_report_failed_turns():
    proxy = FakeProxy()
    async with serve(proxy.routes) as base:
        agent = AgentTurns(base, "chat-1")
        task = asyncio.create_task(agent.run())
        try:
            ask = asyncio.create_task(agent.ask("Do it", 5))
            await asyncio.wait_for(proxy.posted.wait(), 3)
            umid = proxy.posts[0]["user_message_id"]
            await proxy.push(type="turn_start", chat_id="chat-1", turn_id="t", user_message_id=umid)
            await proxy.push(type="reply_delta", chat_id="chat-1", message_id="m1", text="Half an ans")
            await proxy.push(type="turn_end", chat_id="chat-1", turn_id="t", user_message_id=umid, outcome="failure")
            reply = await ask
            assert (reply.ok, reply.text) == (False, "Half an ans")
            assert reply.as_tool_output() == {"error": "the agent's turn ended with failure", "partial_reply": "Half an ans"}
            # Another turn's end does not finish ours.
            proxy.posted.clear()
            ask = asyncio.create_task(agent.ask("Again", 5))
            await asyncio.wait_for(proxy.posted.wait(), 3)
            await proxy.push(type="turn_end", chat_id="chat-1", turn_id="x", user_message_id="umsg_someone_else", outcome="success")
            await asyncio.sleep(0.05)
            assert not ask.done()
            await proxy.agent_replies("Done.")
            assert (await ask).as_tool_output() == {"reply": "Done."}
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


# ── catalogue and signaling ───────────────────────────────────────────

def test_live_slot_in_the_catalogue():
    off = build_catalogue(VoiceConfig.defaults(), {})["slots"][2]
    assert off["id"] == "live" and off["current"] is None
    realtime, gemini = off["options"]
    assert (realtime["id"], realtime["kind"], realtime["available"], realtime["configured"]) == ("realtime", "endpoint", True, False)
    assert [(f["name"], f["type"], f["required"]) for f in realtime["fields"]] == [
        ("PARLEY_LIVE_URL", "url", True), ("PARLEY_LIVE_API_KEY", "secret", False),
        ("PARLEY_LIVE_MODEL", "text", False), ("PARLEY_LIVE_VOICE", "text", False),
    ]
    assert realtime["presets"][0]["values"]["PARLEY_LIVE_URL"] == "wss://api.openai.com/v1/realtime"
    assert (gemini["id"], gemini["available"], gemini["note"]) == ("gemini-live", False, "via a Realtime-compatible gateway")
    on = build_catalogue(VoiceConfig.defaults(), {"PARLEY_LIVE_URL": "ws://127.0.0.1:1/v1/realtime", "PARLEY_LIVE_API_KEY": SECRET})
    assert on["slots"][2]["current"] == {"provider": "realtime", "configured": True}
    assert on["slots"][2]["options"][0]["configured"] is True
    assert SECRET not in json.dumps(on)


@pytest.mark.asyncio
async def test_live_offers_are_refused_until_configured(monkeypatch):
    for name in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, name, getattr(signaling, name))
    monkeypatch.delenv("PARLEY_LIVE_URL", raising=False)

    def routes(app):
        signaling.register_routes(app, voice_config=VoiceConfig.defaults(), proxy_url="http://127.0.0.1:9")
        app.on_startup.clear()

    async with serve(routes) as base:
        async with aiohttp.ClientSession() as http:
            offer = {"sdp": "v=0", "type": "offer", "mode": "live", "chat_id": "chat-1"}
            async with http.post(f"{base}/v1/rtc/offer", json=offer) as resp:
                body = await resp.json()
                assert resp.status == 501 and body["error"]["type"] == "live_not_configured"


@pytest.mark.asyncio
async def test_restart_holds_agent_answer_through_twenty_seconds_of_502(monkeypatch):
    # Scale wall time by 20 while retaining the production backoff shape.
    monkeypatch.setattr(live_session, "RECONNECT_BASE_S", 0.5 / 20)
    monkeypatch.setattr(live_session, "RECONNECT_MAX_S", 5 / 20)
    monkeypatch.setattr(live_session, "RECONNECT_WINDOW_S", 60 / 20)
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with live_call(server, proxy) as call:
        await server.call_function("ask_agent", {"request": "Ping"})
        await asyncio.wait_for(proxy.posted.wait(), 3)
        server.refuse = 502
        await server.drop()
        await until(lambda: "reconnecting" in call.states())
        await proxy.agent_replies("Pong.")
        await asyncio.sleep(20 / 20)
        assert call.states()[-1] == "reconnecting"
        assert not server.sent("response.create")
        server.refuse = None
        await until(lambda: server.sent("response.create"))
        assert call.states()[-1] == "ready"
        [result] = server.sent("conversation.item.create")
        assert result["item"]["type"] == "function_call_output"
        assert json.loads(result["item"]["output"]) == {"reply": "Pong."}


@pytest.mark.asyncio
async def test_reconnect_window_limits_a_persistent_502(monkeypatch):
    monkeypatch.setattr(live_session, "RECONNECT_WINDOW_S", 0.15)
    server = FakeRealtimeServer()
    async with live_call(server) as call:
        server.refuse = 502
        await server.drop()
        await until(lambda: "failed" in call.states())
        assert 1 <= call.states().count("reconnecting") < live_voice.MAX_CONNECT_FAILURES - 1


def test_foreign_bubbles():
    agent = AgentTurns("", "room")
    turn = agent._turn = agent_turn._Turn("own")
    agent.feed_envelope("reply_delta", dict(message_id="early", text="unrelated"))
    agent.feed_envelope("turn_start", dict(user_message_id="own", turn_id="t"))
    agent.feed_envelope("turn_start", dict(user_message_id="other", turn_id="x"))
    agent.feed_envelope("reply_delta", dict(message_id="legacy", text="private"))
    agent.feed_envelope("turn_end", dict(user_message_id="other", turn_id="x"))
    agent._reply_ids = True
    agent.feed_envelope("reply_delta", dict(message_id="a", text="answer", user_message_id="own"))
    agent.feed_envelope("reply_final", dict(message_id="a", user_message_id="own"))
    for tag in [{}, dict(user_message_id="other"), dict(turn_id="x"), dict(live_ask=dict(user_message_id="other"))]:
        agent.feed_envelope("reply_delta", dict(message_id="b", text="private", **tag))
        agent.feed_envelope("reply_final", dict(message_id="b", **tag))
    assert turn.reply_text() == "answer"
    assert turn.bubbles == {"a": "answer"} and turn.finished == ["a"]


@pytest.mark.asyncio
async def test_drain_closing(caplog):
    task = asyncio.create_task(asyncio.sleep(.05), name="slow-write")
    from live_sinks import ClosingTasks
    closing = ClosingTasks()
    closing.background(task)
    await closing.drain(.001)
    assert "slow-write" in caplog.text and not task.done()
    await closing.drain(1)
    assert task.done() and not task.cancelled()


@pytest.mark.parametrize("declared,trusted,cap", [
    (True, True, True), (True, True, False), (True, False, True), (False, True, True),
])
async def test_start_settings_never_send_echo_warmup(declared, trusted, cap):
    server = FakeRealtimeServer(sage=True)
    server.SAGE_CAPABILITIES = ["echo_cancel"] + (["echo_warmup"] if cap else [])
    async with live_call(server, start={"echoCancelled": declared}, trust_client_echo=trusted) as call:
        sent = server.sent("session.update")[0]["session"]["sage"]["input"]
        assert sent == {"echo": "cancelled" if declared and trusted else "raw"}


async def _resets(server):
    await asyncio.sleep(.05)
    return server.sent("sage.input.reset")


@pytest.mark.parametrize("declared,trusted,caps,expected", [
    (True, True, ["echo_cancel", "echo_warmup"], 1),
    (True, True, ["echo_cancel"], 0),
    (True, False, ["echo_cancel", "echo_warmup"], 0),
    (False, True, ["echo_cancel", "echo_warmup"], 0),
    (True, True, ["echo_warmup"], 0),
])
async def test_audio_route_change_rearms_server_warmup(declared, trusted, caps, expected):
    server = FakeRealtimeServer(sage=True)
    server.SAGE_CAPABILITIES = caps
    async with live_call(server, start={"echoCancelled": declared}, trust_client_echo=trusted) as call:
        call.session.on_audio_route("receiver")      # first report: nothing to re-arm
        assert await _resets(server) == []
        call.session.on_audio_route("receiver")      # unchanged
        assert await _resets(server) == []
        call.session.on_audio_route("speaker")       # changed
        resets = await _resets(server)
        assert len(resets) == expected
        if expected:
            assert resets[0]["reason"] == "audio-route" and resets[0]["event_id"]
        call.session.on_audio_route("speaker")       # repeated
        assert len(await _resets(server)) == expected


async def test_first_route_report_never_resets_even_late():
    server = FakeRealtimeServer(sage=True)
    server.SAGE_CAPABILITIES = ["echo_cancel", "echo_warmup"]
    async with live_call(server, start={"echoCancelled": True}) as call:
        call.session._call_started -= 60
        call.session.on_audio_route("speaker")
        assert await _resets(server) == []

