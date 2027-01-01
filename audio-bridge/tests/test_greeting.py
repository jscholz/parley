"""The call's opening line (greeting.py, docs/LIVE_VOICE.md "Greeting")."""
import asyncio
import json
import random
import re

import pytest

from test_live_voice import live_call, until  # puts audio-bridge/ on the path
import greeting
from fake_realtime import FakeProxy, FakeRealtimeServer
from fakes import serve
from providers import Transcript
from test_sage2 import ROOT, TRACES, server_for

BANNED = re.compile(r"\b(assist\w*|help you|today\?$|may i|how can i|agent)\b", re.I)


# ── choosing the line ─────────────────────────────────────────────────

def test_every_line_is_short_casual_and_nameless():
    for line in greeting.ALL_LINES:
        words = line.replace(".", " ").replace(",", " ").replace("?", " ").split()
        assert 3 <= len(words) <= 8, line
        assert not BANNED.search(line.replace("What's up today?", "")), line


def test_never_the_same_line_twice_in_a_row():
    rng = random.Random(7)
    last = None
    for continuing in (False, True):
        for hour in (None, 8, 23, 15):
            for _ in range(200):
                line = greeting.choose(hour, continuing, last, rng)
                assert line != last
                last = line


def test_no_time_of_day_line_without_the_callers_clock():
    rng = random.Random(1)
    seen = {greeting.choose(None, False, None, rng) for _ in range(400)}
    assert seen == set(greeting.GENERAL)
    assert {greeting.choose(None, True, None, rng) for _ in range(400)} == set(greeting.CONTINUING)


def test_time_of_day_sets_follow_the_callers_hour():
    rng = random.Random(2)
    morning = {greeting.choose(8, False, None, rng) for _ in range(400)}
    late = {greeting.choose(1, False, None, rng) for _ in range(400)}
    afternoon = {greeting.choose(15, False, None, rng) for _ in range(400)}
    assert morning == set(greeting.GENERAL) | set(greeting.MORNING)
    assert late == set(greeting.GENERAL) | set(greeting.LATE)
    assert afternoon == set(greeting.GENERAL)
    # A chat that was called before gets the "again" lines, whatever the hour.
    assert {greeting.choose(8, True, None, rng) for _ in range(200)} == set(greeting.CONTINUING)


def test_greeter_remembers_per_chat_in_memory():
    g = greeting.Greeter(random.Random(3))
    first = g.line_for("a")
    assert first in greeting.GENERAL
    second = g.line_for("a")
    assert second in greeting.CONTINUING and second != first
    assert g.line_for("a") != second
    assert g.line_for("b") in greeting.GENERAL       # another chat starts fresh
    assert g.line_for(None) in greeting.GENERAL      # no chat: nothing to remember
    assert g.line_for(None) in greeting.GENERAL


# ── the session sends it ──────────────────────────────────────────────

def greetings(server):
    return [e for e in server.sent("sage.inject") if e["query"] == greeting.QUERY]


@pytest.fixture(autouse=True)
def fresh_greeter(monkeypatch):
    monkeypatch.setattr(greeting, "GREETER", greeting.Greeter(random.Random(0)))
    # Off by default (a call opens with the ready tone, live_cues.py); these
    # tests are about the operator switch PARLEY_LIVE_GREETING=1.
    monkeypatch.setenv("PARLEY_LIVE_GREETING", "1")


@pytest.mark.asyncio
async def test_by_default_a_call_is_not_greeted(monkeypatch):
    monkeypatch.delenv("PARLEY_LIVE_GREETING")
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"]["assists"] = "server"
    async with live_call(server) as call:
        await call.session.send_audio(bytes(4800))
        await until(lambda: server.audio)
        await asyncio.sleep(.1)
        assert not server.sent("sage.inject")


@pytest.mark.asyncio
@pytest.mark.parametrize("assists", ["client", "server"])
async def test_a_call_opens_with_one_inject_right_after_set_up(monkeypatch, assists):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", assists)
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"]["assists"] = assists
    async with live_call(server) as call:
        await until(lambda: greetings(server))
        await call.session.send_audio(bytes(4800))
        await until(lambda: server.audio)
        await asyncio.sleep(.05)
        sent, = greetings(server)
        assert sent["content"] in greeting.GENERAL
        assert sent["expires_ms"] > 0 and sent["event_id"] and "utterance_id" not in sent
        kinds = ["audio" if e == "audio" else e["type"] for _, e in server.order]
        # Configuration first, then the line, before any microphone audio.
        assert kinds[0] == "session.update"
        assert kinds.index("sage.inject") < kinds.index("audio")
        assert len(server.sent("sage.inject")) == 1


@pytest.mark.asyncio
async def test_echo_warmup_call_is_greeted(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "echo_warmup"])
    server.trace[1]["session"]["sage"].update(assists="server", input={"echo": "cancelled"})
    async with live_call(server, start={"echoCancelled": True}):
        await until(lambda: greetings(server))


@pytest.mark.asyncio
@pytest.mark.parametrize("owner,speak", [("client", "never"), ("server", "when_addressed")])
async def test_a_meeting_is_never_greeted(monkeypatch, owner, speak):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", owner)
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"].update(assists=owner, speak=speak)
    async with live_call(server, meeting="Atlas") as call:
        await call.session.send_audio(bytes(4800))
        await until(lambda: server.audio)
        await asyncio.sleep(.1)
        assert not server.sent("sage.inject")


@pytest.mark.asyncio
async def test_a_reconnect_mid_call_does_not_greet_again(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"]["assists"] = "server"
    async with live_call(server) as call:
        await until(lambda: greetings(server))
        await server.drop()
        await until(lambda: call.states().count("ready") == 2)
        await call.session.send_audio(bytes(4800))
        await until(lambda: server.audio)
        await asyncio.sleep(.1)
        assert len(greetings(server)) == 1


@pytest.mark.asyncio
async def test_a_second_call_to_the_same_chat_gets_another_line(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    lines = []
    for _ in range(3):
        server = server_for(TRACES[0])
        server.trace[1]["session"]["sage"]["assists"] = "server"
        async with live_call(server):
            await until(lambda: greetings(server))
            lines.append(greetings(server)[0]["content"])
    assert lines[0] in greeting.GENERAL
    assert all(line in greeting.CONTINUING for line in lines[1:])
    assert lines[1] != lines[2]


@pytest.mark.asyncio
async def test_servers_without_inject_are_not_greeted(monkeypatch):
    # A plain Realtime server (no sage.2) and a sage.2 server that does not offer inject.
    async with live_call(FakeRealtimeServer()) as call:
        await asyncio.sleep(.1)
        assert not [e for e in call.session.commands.values() if e[0]["type"] == "sage.inject"]
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[0]["session"]["sage"]["capabilities"].remove("inject")
    server.trace[1]["session"]["sage"]["assists"] = "server"
    async with live_call(server):
        await asyncio.sleep(.1)
        assert not server.sent("sage.inject")


@pytest.mark.asyncio
async def test_the_greeting_is_a_spoken_line_and_the_first_request_is_handled_as_before(monkeypatch):
    """Client assists: the greeting reply (source inject, no utterance) is a
    normal final agent line, writes no hand-over row, asks nothing; the
    caller's first utterance afterwards is decided and handed over as ever."""
    from aiohttp import web

    requests = []

    async def relay(request):
        body = await request.json()
        requests.append(body)
        decision = json.dumps(dict(decision="delegate", query="What's on my calendar tomorrow?", form="short"))
        return web.json_response(dict(choices=[dict(message=dict(content=decision))]))

    def routes(app):
        app.router.add_post("/v1/llm/chat/completions", relay)

    proxy = FakeProxy()
    server = server_for(ROOT / "traces/later_reply.realtime.jsonl")
    async with serve(routes) as url:
        monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
        monkeypatch.setenv("PARLEY_PLATFORM_URL", url)
        monkeypatch.setenv("PARLEY_PLATFORM_TOKEN", "test")
        monkeypatch.delenv("PARLEY_LIVE_DECIDER_URL", raising=False)
        async with live_call(server, proxy) as call:
            s = call.session
            await until(lambda: greetings(server))
            cmd = greetings(server)[0]
            line = cmd["content"]
            seq = iter(range(3, 1000))
            gid, rid = "item_g", "resp_g"
            for e in (
                dict(type="sage.command", id=cmd["event_id"], status="queued", input_seq=0, utterance_id=None),
                dict(type="sage.command", id=cmd["event_id"], status="admitted", input_seq=1, utterance_id=None),
                dict(type="sage.unit", input_seq=1, client_samples=[0, 24000], action="speak", reply_id=gid,
                     utterance_id=None, admitted=[dict(kind="inject", id=cmd["event_id"])], text=line,
                     user_speaking=False, evidence={}),
                dict(type="response.created", response=dict(id=rid, status="in_progress", output=[])),
                dict(type="response.output_audio_transcript.done", item_id=gid, response_id=rid, transcript=line),
                dict(type="response.done", response=dict(id=rid, status="completed", output=[])),
                dict(type="sage.reply.done", reply_id=gid, utterance_id=None, text=line, last_seq=1,
                     reason="completed", source=dict(kind="inject", command_id=cmd["event_id"])),
            ):
                await s.on_provider_event(dict(e, seq=next(seq)))
            rows = [e for e in call.of("live-transcript") if e["is_final"]]
            assert [(r["role"], r["text"]) for r in rows] == [("assistant", line)]
            assert ("assistant", line) in list(s._lines)
            await asyncio.sleep(.2)
            assert not proxy.posts and not proxy.live_rows and not requests
            assert not server.sent("sage.handover") and not call.of("live-delegation")
            # The caller's first request, exactly as in a call without a greeting.
            for e in server.trace[2:9]:
                await s.on_provider_event(dict(e, seq=e["seq"] + 20))
            s.link.stt.final(Transcript("What's on my calendar tomorrow?", True, start=1.0, duration=.8))
            await until(lambda: server.sent("sage.handover"))
            handover, = server.sent("sage.handover")
            assert handover["utterance_id"] == "utt_1"
            assert "calendar" in handover["query"]
            assert not requests  # a personal request is handed over without asking the decider
            users = [e["text"] for e in call.of("live-transcript") if e["is_final"] and e["role"] == "user"]
            assert users == ["What's on my calendar tomorrow?"]
