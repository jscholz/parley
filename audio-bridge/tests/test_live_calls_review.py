"""Live calls: the Sage extensions the bridge uses when a server advertises
them (live_protocol.py "Server extensions"), and the fixes from the
2026-12-20 reviews of the live-call work ("live #N" = the recording
review, "duplex #N" = the duplex-calls review).

Every Sage behaviour is checked against a server that does NOT advertise
it too: such a server must be spoken to exactly as before."""

import asyncio
import base64
import contextlib
import json
import os
import sys

import aiohttp
import pytest
from aiohttp import web

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeCaptures, FakeProxy, FakeRealtimeServer  # noqa: E402
from fakes import SECRET, serve, tone  # noqa: E402

import live_protocol as proto  # noqa: E402
import live_recording  # noqa: E402
import live_test  # noqa: E402
import live_session
import live_voice  # noqa: E402
import signaling  # noqa: E402
from agent_turn import AgentTurns  # noqa: E402
from live_recording import LiveRecorder, wav_bytes  # noqa: E402
from live_sinks import SinkDeps, sinks_for
from live_io import RtcIO
from live_context import StartContext
from live_voice import LiveConfig, LiveSession  # noqa: E402
from tts_bridge import PCMTrack  # noqa: E402

RATE = 24000
JPEG = b"\xff\xd8\xff\xe0" + bytes(range(256)) * 40 + b"\xff\xd9"


async def until(predicate, timeout=4.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.005)


class _Peer:
    def __init__(self):
        self.peer_id = "review-test-peer-0001"
        self.closed = False
        self.extra = {}
        self.close_calls = 0

    def touch(self):
        pass

    async def close(self):
        self.close_calls += 1
        self.closed = True


class _Call:
    def __init__(self, session, track, peer, sent):
        self.session, self.track, self.peer, self.sent = session, track, peer, sent

    def of(self, kind):
        return [e for e in self.sent if e.get("type") == kind]

    def states(self):
        return [e["state"] for e in self.of("live-state")]


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(live_session, "RECONNECT_BASE_S", 0.02)
    monkeypatch.setattr(live_session, "RECONNECT_MAX_S", 0.05)
    monkeypatch.setattr(live_session, "TERMINAL_GRACE_S", 0.05)
    monkeypatch.setattr(live_recording, "UPLOAD_RETRY_BASE_S", 0.01)
    monkeypatch.setattr(live_recording, "UPLOAD_RETRY_MAX_S", 0.02)
    monkeypatch.setattr(live_recording, "LIFECYCLE_RETRY_BASE_S", 0.01)


@contextlib.asynccontextmanager
async def call(server, *, proxy=None, recorder=None, wait_ready=True, start=None, spec=None, transcript_proxy=None, **config):
    async with contextlib.AsyncExitStack() as stack:
        base = await stack.enter_async_context(serve(server.routes))
        agent = agent_task = None
        if proxy is not None:
            proxy_base = await stack.enter_async_context(serve(proxy.routes))
            agent = AgentTurns(proxy_base, "chat-1")
            agent_task = asyncio.create_task(agent.run())
        peer, sent = _Peer(), []
        track = PCMTrack(sample_rate=RATE, max_frames=live_voice.MAX_PLAYBACK_FRAMES)
        from dataclasses import replace
        cfg = replace(LiveConfig.from_env(), **{"url": base + "/v1/realtime", "api_key": SECRET, **config})
        context = StartContext.admit(cfg, peer.peer_id, start or {}, stt_spec=spec,
                                     keyterms=(start or {}).get("keyterms", ()),
                                     chat_id="room" if transcript_proxy else "chat-1",
                                     proxy_url=transcript_proxy or (agent.proxy_url if agent else None))
        sinks = sinks_for(context, SinkDeps(lambda *_: agent, lambda *_: recorder))
        session = LiveSession(context, RtcIO(peer, track, lambda _p, payload: (sent.append(payload), True)[1]), sinks)
        task = asyncio.create_task(session.run())
        c = _Call(session, track, peer, sent)
        c.task = task
        try:
            if wait_ready:
                await until(lambda: session._ready)  # noqa: SLF001
            yield c
        finally:
            peer.closed = True
            for t in (task, agent_task):
                if t is not None:
                    t.cancel()
            await asyncio.gather(*[t for t in (task, agent_task) if t is not None], return_exceptions=True)


@contextlib.asynccontextmanager
async def mic(session, every=0.01):
    """Mic audio flowing into the session, like _pump_mic, until the block ends."""
    async def pump():
        while True:
            await session.send_audio(b"\x01\x00" * 480)       # 20 ms at 24 kHz
            await asyncio.sleep(every)
    task = asyncio.create_task(pump())
    try:
        yield
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


# ── the protocol module: extensions parsed and spoken only when advertised ──

def test_server_extensions_are_read_from_session_sage_only():
    sage = {"type": "session.created", "session": {"sage": {
        "capabilities": ["speak_control", "context_seed", "frames_clear", "idle_warning", 7],
        "max_session_seconds": 14400, "idle_seconds": 600}}}
    ext = proto.server_extensions(sage)
    assert ext.capabilities == {"speak_control", "context_seed", "frames_clear", "idle_warning"}
    assert (ext.max_session_seconds, ext.idle_seconds) == (14400, 600)
    assert proto.server_extensions({"type": "session.created", "session": {"id": "s"}}) is None
    assert proto.server_extensions({"type": "session.created"}) is None
    assert proto.server_extensions({"session": {"sage": {"capabilities": "frames_clear"}}}).capabilities == frozenset()
    # Without the capability: nothing to send, exactly as before.
    none = proto.ServerExtensions()
    assert proto.frames_forget() is None and proto.frames_forget(none) is None
    assert proto.keepalive(none) is None and proto.context_seed(none, [("user", "hi")]) == []
    assert proto.frames_forget(ext) == {"type": "sage.frames.clear"}
    assert proto.keepalive(ext) == {"type": "sage.keepalive"}


def test_context_seed_is_oldest_first_typed_by_role_and_capped_by_tokens():
    ext = proto.ServerExtensions(["context_seed"])
    lines = [("user", "What is on tomorrow?"), ("assistant", "  Two  meetings. "), ("user", "Move the first.")]
    items = proto.context_seed(ext, lines)
    assert [i["item"]["role"] for i in items] == ["user", "assistant", "user"]
    assert [i["item"]["content"][0] for i in items] == [
        {"type": "input_text", "text": "What is on tomorrow?"},
        {"type": "text", "text": "Two meetings."},
        {"type": "input_text", "text": "Move the first."},
    ]
    assert all(i["type"] == "conversation.item.create" and i["item"]["type"] == "message" for i in items)
    # Over the budget: the NEWEST that fit are kept, still oldest first.
    long = [("user", f"line {n} " + "x" * 400) for n in range(40)]
    kept = proto.context_seed(ext, long, budget_tokens=500)
    texts = [i["item"]["content"][0]["text"] for i in kept]
    assert texts and texts[-1].startswith("line 39") and texts == sorted(texts, key=lambda t: int(t.split()[1]))
    assert sum(proto.estimate_tokens(t) for t in texts) <= 500
    assert len(proto.context_seed(ext, long)) < 40                  # the default budget (2,000) bites too


def test_server_error_words_never_carry_the_servers_text():
    err = {"type": "invalid_request_error", "code": "invalid_api_key",
           "message": f"Incorrect API key provided: {SECRET}"}
    assert proto.safe_error_detail(err, SECRET) == "the server refused the key"
    odd = {"type": "", "code": "weird_thing", "message": SECRET}
    assert proto.safe_error_detail(odd, SECRET) == "the server reported an error (weird_thing)"
    assert proto.safe_error_detail({"code": SECRET}, SECRET) == "the server reported an error"
    assert proto.safe_error_detail({"code": "has space"}) == "the server reported an error"


# ── frames.clear ──────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_camera_off_asks_a_sage_server_to_forget_its_frames():
    server = FakeRealtimeServer(sage=True)
    async with call(server) as c:
        assert c.session._caps.has(proto.CAP_FRAMES_CLEAR)  # noqa: SLF001
        await c.session.send_provider(proto.input_image_item(base64.b64encode(JPEG).decode()))  # noqa: SLF001
        c.session.on_camera_off()
        await until(lambda: server.sent("sage.frames.clear"))
        await until(lambda: c.session.frames_cleared_server == 1)


@pytest.mark.asyncio
async def test_camera_off_sends_nothing_to_a_server_that_did_not_advertise_it():
    server = FakeRealtimeServer()
    async with call(server) as c:
        c.session.on_camera_off()
        c.session.on_keepalive()
        await asyncio.sleep(0.1)
    assert not [e for e in server.events if e["type"].startswith("sage.")]


# ── idle warning, keepalive, session_ending ──────────────────────────

@pytest.mark.asyncio
async def test_idle_warning_reaches_the_call_and_keep_going_sends_keepalive():
    server = FakeRealtimeServer(sage=True)
    async with call(server) as c:
        await server.send("sage.idle_warning", seconds_left=60)
        await until(lambda: c.of("live-idle-warning"))
        assert c.of("live-idle-warning")[0]["seconds_left"] == 60
        # "Keep going", through the data channel as the client sends it.
        import dispatch_listener
        c.peer.live_session = c.session
        dispatch_listener._handle_inbound(c.peer, json.dumps({"type": "live-keepalive"}))  # noqa: SLF001
        await until(lambda: server.sent("sage.keepalive"))
        assert c.of("live-idle-cleared") == [{"type": "live-idle-cleared"}]
        # Speech clears a second warning by itself.
        await server.send("sage.idle_warning", seconds_left=30)
        await until(lambda: len(c.of("live-idle-warning")) == 2)
        await server.user_speaks("Still here.")
        await until(lambda: len(c.of("live-idle-cleared")) == 2)
        assert len(server.sent("sage.keepalive")) == 1


@pytest.mark.asyncio
async def test_session_ending_ends_the_call_cleanly_without_reconnecting():
    server = FakeRealtimeServer(sage=True)
    async with call(server) as c:
        await server.end_session("idle")
        await until(lambda: "ended" in c.states())
        await asyncio.wait_for(c.task, 3)          # the session is over…
        assert c.of("live-state")[-1] == {"type": "live-state", "state": "ended", "detail": "idle"}
        assert "reconnecting" not in c.states()
        assert len(server.connections) == 1        # …and did not reconnect
        await until(lambda: c.peer.close_calls == 1)   # nobody hung up: the bridge ends the peer


@pytest.mark.asyncio
async def test_a_server_gone_for_good_ends_the_peer_too(monkeypatch):
    """duplex #10: after the last retry the peer (mic, camera frames) does
    not stay up with no model behind it."""
    monkeypatch.setattr(live_session, "MAX_CONNECT_FAILURES", 2)
    server = FakeRealtimeServer(refuse=503)
    async with call(server, wait_ready=False) as c:
        await until(lambda: "failed" in c.states())
        assert "busy" in c.of("live-state")[-1]["detail"]
        await until(lambda: c.peer.close_calls == 1)


# ── a reconnect: the call re-read, then the mic ──────────────────────

@pytest.mark.asyncio
async def test_reconnect_seeds_the_call_before_any_audio_on_a_sage_server():
    server = FakeRealtimeServer(sage=True)
    async with call(server) as c:
        async with mic(c.session):
            await server.user_speaks("Book the dentist.", item_id="item_u1")
            await server.say("Which day?", tone(RATE, 0.05), "resp_1", "item_a1")
            await until(lambda: len(c.session._seed_lines) == 2)  # noqa: SLF001
            await server.drop()
            await until(lambda: len(server.connections) == 2 and c.session._ready)  # noqa: SLF001
            await until(lambda: "audio" in server.on_connection(2))
            await server.send("sage.context_trimmed", dropped_items=1, kept_items=1, kept_tokens=9)
            await until(lambda: c.session.seed_trimmed == 1)
    second = server.on_connection(2)
    first_audio = second.index("audio")
    seeds = FakeRealtimeServer.text_items(second[:first_audio])
    assert [(i["role"], i["content"][0]["type"], i["content"][0]["text"]) for i in seeds] == [
        ("user", "input_text", "Book the dentist."), ("assistant", "text", "Which day?"),
    ]
    assert not FakeRealtimeServer.text_items(second[first_audio:])    # nothing after audio
    assert not FakeRealtimeServer.text_items(server.on_connection(1))  # the first connection has nothing to re-read
    assert c.session.seed_items_sent == 2


@pytest.mark.asyncio
async def test_reconnect_to_a_plain_server_sends_no_seed_and_keeps_the_audio():
    server = FakeRealtimeServer()
    async with call(server) as c:
        async with mic(c.session):
            await server.user_speaks("Book the dentist.", item_id="item_u1")
            await until(lambda: c.session._seed_lines)  # noqa: SLF001
            await server.drop()
            await until(lambda: len(server.connections) == 2 and c.session._ready)  # noqa: SLF001
            await until(lambda: server.on_connection(2).count("audio") >= 5)
    assert not FakeRealtimeServer.text_items(server.on_connection(2))
    assert c.session.seed_items_sent == 0


@pytest.mark.asyncio
async def test_a_slow_session_created_does_not_hold_the_mic_forever(monkeypatch):
    monkeypatch.setattr(live_session, "SEED_WAIT_S", 0.1)
    server = FakeRealtimeServer()
    async with call(server) as c:
        async with mic(c.session):
            await server.user_speaks("Hello.", item_id="item_u1")
            await until(lambda: c.session._seed_lines)  # noqa: SLF001
            server.created_delay = 0.5                 # the next session says nothing for a while
            server.acknowledge = False
            await server.drop()
            await until(lambda: len(server.connections) == 2)
            await until(lambda: "audio" in server.on_connection(2), timeout=2)
            assert c.session._audio_open  # noqa: SLF001


# ── live #5: per-connection ids ───────────────────────────────────────

class _Rec:
    """The recorder surface LiveSession uses, recording add_line calls."""

    def __init__(self):
        self.lines, self.notes = [], []
        self.begun = True
        self.capture_id = None
        self.failed = False

    def t_ms(self):
        return 1000

    def add_line(self, **kw):
        self.lines.append(kw)

    def add_frame(self, jpeg, t_ms):
        return True

    def note(self, n):
        self.notes.append(n)

    async def close(self, reason):
        pass


@pytest.mark.asyncio
async def test_a_new_connection_reusing_ids_loses_no_line_audio_or_call():
    server = FakeRealtimeServer()
    rec = _Rec()
    async with call(server, recorder=rec) as c:
        await server.user_speaks("One.", item_id="item_1")
        await server.start_reply("resp_1", "item_a")
        await server.reply_audio(tone(RATE, 1.0), "resp_1", "item_a")
        await until(lambda: c.track.queued_frames() > 10)
        await server.user_speaks("Stop.", item_id="item_2")   # interrupts item_a
        await until(lambda: "item_a" in c.session._interrupted_items)  # noqa: SLF001
        await server.call_function("ask_agent", {"request": "x"}, call_id="call_1")
        await until(lambda: len(server.sent("conversation.item.create")) >= 1)
        await server.drop()
        await until(lambda: len(server.connections) == 2 and c.session._ready)  # noqa: SLF001
        # The new connection numbers from 1 again.
        await server.say("Hello again.", tone(RATE, 0.1), "resp_1", "item_a")
        await until(lambda: c.track.queued_frames() > 0)      # NOT muted as "interrupted"
        await server.user_speaks("One again.", item_id="item_1")
        await server.call_function("ask_agent", {"request": "y"}, call_id="call_1")
        await until(lambda: len([e for e in server.sent("conversation.item.create")
                                 if (e.get("item") or {}).get("type") == "function_call_output"]) == 2)
    ids = [(l["role"], l["item_id"]) for l in rec.lines]
    assert ("user", "item_1") in ids and ("user", "c2:item_1") in ids
    assert ("assistant", "c2:item_a") in ids
    assert len(set(ids)) == len(ids)


# ── duplex #2: camera off revokes a request still waiting ─────────────

@pytest.mark.asyncio
async def test_camera_off_withholds_frames_from_a_request_still_waiting():
    server, proxy = FakeRealtimeServer(), FakeProxy()
    async with call(server, proxy=proxy) as c:
        c.session._recent_frames.append((c.session._clock_ms(), JPEG))  # noqa: SLF001
        await server.call_function("ask_agent", {"request": "first"}, call_id="call_1")
        await asyncio.wait_for(proxy.posted.wait(), 3)
        # A second request while the first holds the agent: it waits.
        await server.call_function("ask_agent", {"request": "second"}, call_id="call_2", response_id="resp_fn2")
        await until(lambda: c.of("live-delegation") and len([d for d in c.of("live-delegation") if d["state"] == "started"]) == 2)
        c.session.on_camera_off()
        proxy.posted.clear()
        await proxy.agent_replies("First answer.")
        await asyncio.wait_for(proxy.posted.wait(), 3)
    assert len(proxy.posts) == 2
    assert proxy.posts[0].get("attachments"), "the first request was asked with the camera on"
    assert "attachments" not in proxy.posts[1], "the camera went off while the second waited"


# ── live #4: the recording mark is re-sent when the channel could not carry it ──

def test_recording_announcement_is_retried_when_the_channel_is_not_open():
    peer = _Peer()
    rec = _Rec()
    rec.capture_id = "cap_1"
    out = []
    ok = {"v": False}
    context = StartContext.admit(LiveConfig(url="ws://x/v1/realtime"), peer.peer_id, {}, chat_id="chat-1")
    sinks = sinks_for(context, SinkDeps(lambda *_: None, lambda *_: rec))
    session = LiveSession(context, RtcIO(peer, None, lambda _p, payload: (out.append(payload), ok["v"])[1]), sinks)
    session.announce_recording()
    assert session._unannounced is True  # noqa: SLF001
    ok["v"] = True
    session.announce_if_needed()
    assert out[-1] == {"type": "live-recording", "state": "on", "capture_id": "cap_1"}
    assert session._unannounced is False  # noqa: SLF001


# ── live #6, #7: the recorder ─────────────────────────────────────────

def _wav(pcm):
    return wav_bytes(pcm), "audio/wav"


@pytest.mark.asyncio
async def test_activate_and_stop_are_retried_through_a_proxy_blip():
    caps = FakeCaptures()
    caps.fail_next = {"activate": 2, "stop": 2, "live-notes": 1}
    async with serve(caps.routes) as base:
        rec = LiveRecorder(base, "chat-1", encode=_wav)
        rec.begin()
        await until(lambda: rec.capture_id is not None)
        rec.feed_user(tone(RATE, 0.05))
        await asyncio.wait_for(rec.close("hung up"), 5)
    actions = [c["action"] for c in caps.calls]
    assert actions.count("activate") == 3 and actions.count("stop") == 3
    assert actions[-1] == "stop" and caps.stopped.is_set()


@pytest.mark.asyncio
async def test_frames_and_lines_before_the_recording_began_are_not_kept_on_the_wrong_clock():
    caps = FakeCaptures()
    async with serve(caps.routes) as base:
        rec = LiveRecorder(base, "chat-1", encode=_wav)
        assert not rec.begun
        assert rec.add_frame(JPEG) is False
        rec.add_line(role="assistant", item_id="item_0", text="Hello!")
        assert rec.before_start == 2 and rec.frames_kept == 0
        rec.begin()
        await until(lambda: rec.capture_id is not None)
        rec.add_line(role="user", item_id="item_1", text="Hi.")
        await asyncio.wait_for(rec.close("hung up"), 5)
        rec.add_line(role="user", item_id="item_2", text="Late.")       # after close: nothing
    assert [l["item_id"] for l in caps.lines] == ["item_1"]
    counters = [n["counters"] for n in caps.notes if "counters" in n][-1]
    assert counters["items_before_start"] == 2


# ── live_test: explicit audio errors, secrets, and the probe limits ───

class _RejectAudio(FakeRealtimeServer):
    """Accepts the session, answers every audio append with an error that
    quotes the key it was given (duplex #5, #9)."""

    async def _handle(self, request):
        self.connections.append({"headers": dict(request.headers), "query": dict(request.query)})
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self.ws = ws
        await self.send("session.created", session={"id": "s1"})
        async for msg in ws:
            event = json.loads(msg.data)
            if event["type"] == "session.update":
                await self.send("session.updated", session=event["session"])
            elif event["type"] == "input_audio_buffer.append" and self.mode == "error":
                await self.send("error", error={"type": "invalid_request_error", "code": "invalid_audio",
                                                "message": f"bad audio for key {SECRET}"})
            elif event["type"] == "input_audio_buffer.append" and self.mode == "close":
                await ws.close()
        return ws


@pytest.fixture
def _quick_test(monkeypatch):
    monkeypatch.setattr(live_test, "SILENCE_S", 0.3)
    monkeypatch.setattr(live_test, "REACTION_WAIT_S", 1.0)


@pytest.mark.asyncio
async def test_connection_test_fails_on_explicit_audio_errors_and_never_echoes_the_key(_quick_test):
    for mode, words in (("error", "rejected the test audio"), ("close", "closed the connection")):
        server = _RejectAudio()
        server.mode = mode
        async with serve(server.routes) as base:
            r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime", api_key=SECRET),
                                         signal=b"\x10\x00" * 2400, pace=0)
        assert r["state"] == "failed", (mode, r)
        assert words in r["detail"] and SECRET not in json.dumps(r)
        assert r["checks"]["session"] is True and r["checks"]["audio"]["ok"] is False


@pytest.mark.asyncio
async def test_a_session_error_quoting_the_key_comes_back_as_fixed_words():
    class _RefuseSession(FakeRealtimeServer):
        async def _handle(self, request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            self.ws = ws
            async for msg in ws:
                if json.loads(msg.data)["type"] == "session.update":
                    await self.send("error", error={"type": "invalid_request_error", "code": "invalid_api_key",
                                                    "message": f"Incorrect API key provided: {SECRET}"})
            return ws

    server = _RefuseSession()
    async with serve(server.routes) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime", api_key=SECRET), pace=0)
    assert r["state"] == "unreachable" and "the server refused the key" in r["detail"]
    assert SECRET not in json.dumps(r)


@pytest.mark.asyncio
async def test_health_redirects_are_not_followed():
    hits = []

    def routes(app):
        async def health(_req):
            raise web.HTTPFound("/elsewhere")

        async def elsewhere(_req):
            hits.append(1)
            return web.json_response({"ready": True, "busy": True})
        app.router.add_get("/api/health", health)
        app.router.add_get("/elsewhere", elsewhere)

    async with serve(routes) as base:
        assert await live_test.fetch_health(base.replace("http", "ws") + "/v1/realtime") is None
    assert hits == []


def test_only_web_addresses_can_be_tested():
    assert live_test.url_allowed("wss://host:10443/v1/realtime")
    assert live_test.url_allowed("http://127.0.0.1:8000/v1/realtime")
    for bad in ("file:///etc/passwd", "gopher://x", "ftp://host/", "wss://", "", "javascript:alert(1)"):
        assert not live_test.url_allowed(bad), bad


@pytest.mark.asyncio
async def test_the_route_runs_one_test_at_a_time_and_refuses_odd_schemes(monkeypatch):
    gate = asyncio.Event()

    async def slow(config, **_kw):
        await gate.wait()
        return {"state": "reachable", "detail": "", "server": "", "health": None, "checks": {}}

    monkeypatch.setattr(live_test, "run_test", slow)

    def bridge_routes(app):
        app.router.add_post("/v1/live/test", signaling.handle_live_test)

    async with serve(bridge_routes) as bridge:
        async with aiohttp.ClientSession() as http:
            body = {"values": {"PARLEY_LIVE_URL": "ws://127.0.0.1:9/v1/realtime"}}
            first = asyncio.create_task(http.post(bridge + "/v1/live/test", json=body))
            await until(lambda: live_test.TEST_LOCK.locked())
            async with http.post(bridge + "/v1/live/test", json=body) as r:
                assert r.status == 429
            gate.set()
            r1 = await first
            assert r1.status == 200
            r1.release()
            async with http.post(bridge + "/v1/live/test", json={"values": {"PARLEY_LIVE_URL": "file:///etc/passwd"}}) as r:
                assert r.status == 400


@pytest.mark.asyncio
async def test_the_whole_test_has_a_deadline():
    class _Silent(FakeRealtimeServer):
        async def _handle(self, request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            async for _msg in ws:
                pass                               # never answers anything
            return ws

    server = _Silent()
    async with serve(server.routes) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime"), pace=0, timeout=0.3)
    assert r["state"] == "unreachable" and "did not finish" in r["detail"]


def test_meeting_private_lines():
    from agent_turn import AgentReply
    output = live_voice.spoken_tool_output
    reply = AgentReply(True, "Free after four.\n PRIVATE: clinic\nprivate: mobile\nSee you!")
    assert output(reply, meeting=True) == {"reply": "Free after four. See you!"}
    assert "clinic" in output(reply)["reply"]
    partial = output(AgentReply(False, "PRIVATE: secret"), meeting=True)
    assert partial["partial_reply"] == "I've sent that to the owner privately."
    assert LiveConfig.from_env(meeting="Atlas", save="full").save == "off"


@pytest.mark.asyncio
async def test_meeting_controls_and_rollover():
    import dispatch_listener
    server = FakeRealtimeServer(sage=True)
    async with call(server, meeting="Atlas", save="off") as c:
        c.peer.live_session = c.session
        options = {"speak": "when_addressed", "names": ["Atlas"]}
        assert server.sent("session.update")[0]["session"]["sage"] == options
        await server.user_speaks("hello")
        await server.hold_reply()
        await until(lambda: c.of("live-reply-held"))
        await server.send("sage.idle_warning")
        await until(lambda: server.sent("sage.keepalive"))
        assert not c.of("live-idle-warning")
        await server.start_reply()
        await server.reply_audio(tone(RATE, 0.2))
        await until(lambda: c.track.queued_frames())
        dispatch_listener._handle_inbound(c.peer, json.dumps({"type": "meeting-mute", "muted": True}))
        await until(lambda: len(server.sent("session.update")) == 2)
        assert server.sent("response.cancel") and not c.track.queued_frames()
        assert server.sent("session.update")[-1]["session"]["sage"]["speak"] == "never"
        async with mic(c.session):
            await server.end_session("max_seconds")
            await until(lambda: len(server.connections) == 2 and "audio" in server.on_connection(2))
            events = server.on_connection(2)
            seed = server.text_items(events[:events.index("audio")])
            assert "ask_agent" in seed[-1]["content"][0]["text"]
            assert server.sent("session.update")[-1]["session"]["sage"]["speak"] == "never"
            await c.session.set_meeting_mute(False)
            await until(lambda: len(server.sent("session.update")) == 4)
            assert server.sent("session.update")[-1]["session"]["sage"] == options
            assert not server.sent("response.create")
            assert "ended" not in c.states() and "reconnecting" not in c.states()


@pytest.mark.asyncio
async def test_meeting_handover_only_returns_public_text():
    server, proxy = FakeRealtimeServer(sage=True), FakeProxy()

    async def transcript(request):
        return web.json_response({"chat_id": "room", "content": "Corrected meeting words"})

    def routes(app):
        app.router.add_get("/api/parley/captures/cap_1_abcdef/transcript", transcript)

    async with serve(routes) as url, call(server, proxy=proxy, meeting="Atlas", save="off",
                                        start=dict(capture_id="cap_1_abcdef"), transcript_proxy=url) as c:
        await server.call_function("ask_agent", {"request": "Free tomorrow?"})
        await until(lambda: proxy.posts)
        assert proxy.posts[0]["text"].startswith("[Meeting with other people")
        assert "PRIVATE:" in proxy.posts[0]["text"]
        assert "Corrected meeting words" in proxy.posts[0]["text"]
        assert "GET " + url in proxy.posts[0]["text"]
        await proxy.agent_replies("Busy. PRIVATE: appointment")
        await until(lambda: len(server.sent("conversation.item.create")) == 2)
        item = server.sent("conversation.item.create")[1]["item"]
        assert json.loads(item["output"]) == {"reply": "Busy."}
        assert not server.sent("response.create")


@pytest.mark.asyncio
async def test_meeting_requires_speak_control_before_room_audio():
    server = FakeRealtimeServer()
    async with call(server, meeting="Atlas", wait_ready=False) as c:
        async with mic(c.session):
            await until(lambda: "ended" in c.states())
        assert "audio" not in server.on_connection(1)
