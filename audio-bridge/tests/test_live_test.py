"""Test connection for the live slot (live_test.py, POST /v1/live/test),
against the fake Realtime server: reachable with an audio reaction, busy
from /api/health (without taking a slot) and from a 503 handshake, a
refused key, an unreachable host, and the route's body handling. No key in
any answer."""

import json
import os
import sys

import aiohttp
import pytest
from aiohttp import web

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeRealtimeServer  # noqa: E402
from fakes import SECRET, serve  # noqa: E402

import live_test  # noqa: E402
import live_voice  # noqa: E402
import signaling  # noqa: E402
from live_voice import LiveConfig  # noqa: E402

SHORT = b"\x10\x00" * 2400       # 0.1 s at 24 kHz: enough for the fake's VAD with pace=0


def _with_health(server, doc, status=200):
    def routes(app):
        server.routes(app)

        async def health(_req):
            return web.json_response(doc, status=status)
        app.router.add_get("/api/health", health)
    return routes


@pytest.fixture(autouse=True)
def _quick(monkeypatch):
    monkeypatch.setattr(live_test, "SILENCE_S", 0.6)
    monkeypatch.setattr(live_test, "REACTION_WAIT_S", 1.0)


def test_health_url_and_public_server_never_carry_a_secret():
    url = "wss://user:pw@gpu.example:10443/v1/realtime?token=abc&model=m"
    assert live_test.health_url(url) == "https://user:pw@gpu.example:10443/api/health"
    assert live_test.public_server(url) == "wss://gpu.example:10443/v1/realtime"
    assert live_test.health_url("ws://127.0.0.1:8000/v1/realtime") == "http://127.0.0.1:8000/api/health"
    assert live_test.read_health({"ready": True, "busy": False, "conversations": 1, "max_conversations": 2, "x": 1}) == {
        "ready": True, "busy": False, "conversations": 1, "max_conversations": 2}
    assert live_test.read_health({"status": "ok"}) is None
    assert live_test.read_health("nope") is None


@pytest.mark.asyncio
async def test_a_working_server_is_reachable_with_session_and_an_audio_reaction():
    server = FakeRealtimeServer(auto=True)
    async with serve(_with_health(server, {"ready": True, "busy": False, "conversations": 0, "max_conversations": 2})) as base:
        cfg = LiveConfig(url=base + "/v1/realtime", api_key=SECRET, voice="redacted")
        r = await live_test.run_test(cfg, signal=live_test.test_signal(0.5), pace=0)
    assert r["state"] == "reachable", r
    assert r["checks"]["reachable"] and r["checks"]["session"]
    assert r["checks"]["audio"]["ok"] and r["checks"]["audio"]["event"] == "input_audio_buffer.speech_started"
    assert isinstance(r["checks"]["audio"]["ms"], int)
    assert r["health"] == {"ready": True, "busy": False, "conversations": 0, "max_conversations": 2}
    # The session the test sets up carries the voice, as a call would.
    assert server.sent("session.update")[0]["session"]["audio"]["output"]["voice"] == "redacted"
    assert SECRET not in json.dumps(r)


@pytest.mark.asyncio
async def test_no_reaction_to_the_test_signal_is_still_reachable_and_says_so():
    server = FakeRealtimeServer()           # acknowledges the session, never reacts to audio
    async with serve(server.routes) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime"), signal=SHORT, pace=0)
    assert r["state"] == "reachable" and r["checks"]["session"] is True
    assert r["checks"]["audio"] == {"ok": False, "ms": None, "event": None}
    assert "did not react" in r["detail"]
    assert r["health"] is None              # no /api/health on this server


@pytest.mark.asyncio
async def test_a_full_server_is_busy_and_no_connection_is_made():
    server = FakeRealtimeServer(auto=True)
    async with serve(_with_health(server, {"ready": True, "busy": True, "conversations": 2, "max_conversations": 2})) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime"), pace=0)
    assert r["state"] == "busy" and "busy" in r["detail"]
    assert r["health"]["conversations"] == 2
    assert server.connections == []          # the test did not take a slot


@pytest.mark.asyncio
async def test_a_starting_server_and_a_503_handshake_are_busy():
    server = FakeRealtimeServer()
    async with serve(_with_health(server, {"ready": False, "busy": False})) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime"), pace=0)
    assert r["state"] == "busy" and "starting" in r["detail"]
    server = FakeRealtimeServer(refuse=503)
    async with serve(server.routes) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime"), pace=0)
    assert r["state"] == "busy" and r["checks"]["reachable"] is True


@pytest.mark.asyncio
async def test_a_refused_key_and_an_unreachable_host():
    server = FakeRealtimeServer(refuse=401)
    async with serve(server.routes) as base:
        r = await live_test.run_test(LiveConfig(url=base + "/v1/realtime", api_key=SECRET), pace=0)
    assert r["state"] == "refused" and "401" in r["detail"] and SECRET not in json.dumps(r)
    r = await live_test.run_test(LiveConfig(url="ws://127.0.0.1:9/v1/realtime"), pace=0)
    assert r["state"] == "unreachable" and r["checks"]["reachable"] is False
    r = await live_test.run_test(LiveConfig(url=""), pace=0)
    assert r["state"] == "not_configured"


def test_typed_values_win_over_what_the_bridge_was_started_with():
    env = {"PARLEY_LIVE_URL": "wss://saved/v1/realtime", "PARLEY_LIVE_VOICE": "marin"}
    import os as _os
    old = dict(_os.environ)
    try:
        _os.environ.update(env)
        saved = live_test.config_from_request({})
        assert (saved.url, saved.voice) == ("wss://saved/v1/realtime", "marin")
        typed = live_test.config_from_request({"values": {"PARLEY_LIVE_URL": " wss://typed/v1/realtime ", "PARLEY_LIVE_VOICE": "redacted"}})
        assert (typed.url, typed.voice, typed.api_key) == ("wss://typed/v1/realtime", "redacted", None)
    finally:
        _os.environ.clear()
        _os.environ.update(old)


@pytest.mark.asyncio
async def test_the_route_runs_the_test_from_the_bridge(monkeypatch):
    monkeypatch.setattr(live_test, "test_signal", lambda *a, **k: SHORT)
    server = FakeRealtimeServer(auto=True)

    def bridge_routes(app):
        app.router.add_post("/v1/live/test", signaling.handle_live_test)

    async with serve(server.routes) as realtime_base, serve(bridge_routes) as bridge:
        async with aiohttp.ClientSession() as http:
            async with http.post(bridge + "/v1/live/test", json={"values": {
                "PARLEY_LIVE_URL": realtime_base + "/v1/realtime", "PARLEY_LIVE_API_KEY": SECRET}}) as r:
                assert r.status == 200
                doc = await r.json()
            async with http.post(bridge + "/v1/live/test", data=b"{not json") as r:
                assert r.status == 400
    assert doc["state"] == "reachable" and doc["checks"]["session"] is True
    assert server.connections[0]["headers"]["Authorization"] == f"Bearer {SECRET}"
    assert SECRET not in json.dumps(doc)
    # The session is the bridge's own: its instructions and its one tool.
    update = server.sent("session.update")[0]["session"]
    assert update["instructions"] == live_voice.INSTRUCTIONS and update["tools"][0]["name"] == "ask_agent"


def test_sage_preset_in_the_catalogue():
    presets = {p["id"]: p for p in live_voice.REALTIME_INFO.presets}
    sage = presets["sage"]
    assert sage["placeholders"]["PARLEY_LIVE_URL"] == "wss://your-gpu-host:10443/v1/realtime"
    assert sage["values"]["PARLEY_LIVE_URL"] == "" and sage["requires"] == []
    assert [c["id"] for c in sage["choices"]["PARLEY_LIVE_VOICE"]] == ["", "redacted", "thalia"]
    assert "openai" in presets
