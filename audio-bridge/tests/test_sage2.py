"""Pinned server traces. Supply the absent client side over the real fake-server socket."""
import asyncio
import json
from pathlib import Path

import pytest

from test_live_voice import live_call, until
from fake_realtime import FakeProxy, FakeRealtimeServer
from fakes import serve
from providers import Transcript
import greeting
import live_assist
import live_session
import live_voice

ROOT = Path(__file__).parent / "sage2"
TRACES = sorted((ROOT / "traces").glob("*.jsonl"))


def server_for(path):
    server = FakeRealtimeServer()
    server.trace = list(map(json.loads, path.read_text().splitlines()))
    return server


def required(direction):
    variants = json.loads((ROOT / (direction + ".schema.json")).read_text())["oneOf"]
    return {v["properties"]["type"]["const"]: set(v["required"]) for v in variants}


@pytest.mark.asyncio
@pytest.mark.parametrize("path", TRACES, ids=lambda p: p.name.split(".")[0])
async def test_trace(monkeypatch, path):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(path)
    events = server.trace
    meeting = events[1]["session"]["sage"]["speak"] == "never"
    incoming, outgoing = required("server"), required("client")
    for e in events:
        assert incoming.get(e["type"], set()) <= e.keys()
    async with live_call(server, meeting="Atlas" if meeting else None) as call:
        s = call.session
        settings = server.events[0]["session"]
        if meeting:
            assert settings["sage"].pop("profile")["context"] == "meeting"
        assert settings["sage"] == dict(assists="client", units=True, speak="never" if meeting else "always")
        assert "transcription" not in settings["audio"]["input"]
        outcomes = {}
        for e in events[2:]:
            if e["type"] == "session.updated" and e["session"]["sage"]["assists"] != "client":
                # before_audio switches owners twice. Parley never switches owners mid-call.
                with pytest.raises(ValueError):
                    await s.on_provider_event(e)
                continue
            if e["type"] == "sage.command":
                cid = e["id"]
                if cid not in outcomes:
                    # Trace names are deterministic; map them onto generated command ids.
                    name = cid.split("_")[-1]
                    if name in ("mute", "quiet"):
                        key = await s.command("sage."+name, on=not s.effective[name])
                    elif name == "grant":
                        key = await s.command("response.create", sage={"held_id": "stale"})
                    elif name == "cancel":
                        key = await s.command("sage.cancel", target="wait")
                    elif name in ("keepalive", "frames.clear"):
                        key = await s.command("sage."+name)
                    elif cid in ("drop", "i", "too_late") or path.stem.startswith(("superseded","cancel_inject","deferred")):
                        key = await s.command("sage.inject", query="France?", content="Paris", expires_ms=1000)
                    else:
                        key = await s.command("sage.handover", query="France?", utterance_id=e.get("utterance_id"))
                    outcomes[cid] = key
                e = dict(e, id=outcomes[cid])
            await server.ws.send_json(e)
            await until(lambda: s._last_seq == e["seq"])
            if e["type"] == "sage.command":
                assert s.commands[e["id"]][1]["status"] == e["status"]
            if e["type"] == "sage.reply.done":
                assert s.replies[e["reply_id"]]["source"] == e["source"]
            if e["type"] == "response.function_call_arguments.done":
                assert e["call_id"] in s._seen_calls
        calls = [e["call_id"] for e in events if e["type"] == "response.function_call_arguments.done"]
        items = [e["item"] for e in server.sent("conversation.item.create")]
        if meeting:
            assert items[0]["role"] == "user" and "ask_agent" in items[0]["content"][0]["text"]
        outputs = [item["call_id"] for item in items if item["type"] == "function_call_output"]
        assert calls == outputs
        for cmd in server.events:
            assert outgoing.get(cmd["type"], set()) <= cmd.keys()
            if cmd["type"] == "response.create":
                assert cmd["event_id"] and cmd["sage"]["held_id"]


@pytest.mark.asyncio
async def test_busy_then_hosted_mute(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"].update(assists="server", speak="when_addressed")
    server.refuse = 503
    async with live_call(server, meeting="Atlas", wait_ready=False) as call:
        await until(lambda: "reconnecting" in call.states())
        server.refuse = None
        await until(lambda: "ready" in call.states())
        await call.session.set_meeting_mute(True)
        await until(lambda: server.sent("sage.mute"))
        assert server.sent("sage.mute")[0]["event_id"]
        assert not server.sent("response.cancel") and len(server.sent("session.update")) == 1


@pytest.mark.asyncio
async def test_audio_route_change_in_meeting_sends_no_reset(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "echo_warmup"])
    server.trace[1]["session"]["sage"].update(assists="server", speak="when_addressed")
    server.trace[1]["session"]["sage"]["input"] = {"echo": "cancelled"}
    async with live_call(server, meeting="Atlas", start={"echoCancelled": True}, wait_ready=False) as call:
        await until(lambda: "ready" in call.states())
        call.session.on_audio_route("receiver")
        call.session.on_audio_route("speaker")
        await asyncio.sleep(.05)
        assert not server.sent("sage.input.reset")


@pytest.mark.asyncio
@pytest.mark.parametrize("raw", [False, True])
async def test_mic_tee_and_grant_after_early_hold(monkeypatch, raw):
    from config import ProviderSpec
    import providers
    server = server_for(ROOT/"traces/granted_call.realtime.jsonl")
    server.created_delay = .05
    if raw:
        server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "playback_ack"])
        server.trace[1]["session"]["sage"]["input"] = {"echo": "raw"}
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.setenv("TEST_STT", "test")
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    received = bytearray()
    interject = asyncio.Event()

    class Provider:
        async def stream(self, audio):
            async for pcm in audio:
                received.extend(pcm)
                if len(received) == len(pcm):
                    yield Transcript("Wrong", False, .9, start=0, duration=.3)
                    if raw:
                        yield Transcript("Check tomorrow's calendar", True, .9, start=0, duration=.5)
                        await interject.wait()
                    yield Transcript("Start now.", True, .9, start=.5, duration=.4)
                    yield Transcript(("Check tomorrow's calendar " if raw else "") + "At las.", True, .9, start=0, duration=.5)

    def make_provider(spec):
        assert spec.options["model"] == "nova-3"
        assert spec.options["keyterms"] == ["Atlas", "At las"]
        return Provider()

    monkeypatch.setattr(providers, "get_stt_provider", make_provider)
    async with live_call(server, meeting="Atlas", wait_ready=False,
                         start=dict(keyterms=["Dictation only"], agentAliases=["At las"]),
                         spec=ProviderSpec("deepgram", "TEST_STT")) as call:
        s = call.session
        await until(lambda: s._ws)
        pcm = bytes(48000)
        await s.send_audio(pcm)
        await until(lambda: s._ready)
        await until(lambda: len(received))
        assert len(server.audio) == len(pcm) and 31900 < len(received) <= 32000
        if raw:
            await until(lambda: s.link.assist.raw)
            logs = []
            original = s.link.assist.log

            def record(event):
                logs.append(event)
                original(event)

            s.link.assist.log = record
            s.sent_frame("item_42", bytes(960))
            await s.playback(dict(reply_id="item_42", played_ms=500, at_sample=12000, queued_ms=0))
            assert s.link.assist.self_speech.reports["item_42"]["played_ms"] == 500
            # Generation far from playout. Only the report aligns these words.
            await server.send("sage.unit", seq=3, input_seq=0, client_samples=[0, 240000],
                              action="speak", reply_id="item_42", text="Check tomorrow's calendar")
        for e in server.trace[2:10]:
            await server.ws.send_json(dict(e, seq=e["seq"] + int(raw)))
        if raw:
            await until(lambda: any(e.get("reason") == "self_speech" for e in logs))
            assert not call.of("live-transcript") and not server.sent("response.create")
            assert s.link.assist.turns["utt_1"].decision is None
            interject.set()
        await until(lambda: server.sent("response.create"))
        grant, = server.sent("response.create")
        assert grant["sage"]["held_id"] == server.trace[8]["held_id"]
        lines = [e for e in call.of("live-transcript") if e["is_final"]]
        assert [l["text"] for l in lines] == ["At las. Start now."]
        assert lines[0]["live_ask"]["validated"]
        await s.set_meeting_mute(True)
        await server.ws.send_json(server.trace[-1])
        await until(lambda: s._last_seq == server.trace[-1]["seq"])
        assert len(server.sent("response.create")) == 1


@pytest.mark.asyncio
async def test_hosted_check_keeps_turn_and_reply_ids(monkeypatch):
    from fake_realtime import FakeProxy
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"]["assists"] = "server"
    proxy = FakeProxy()
    async with live_call(server, proxy) as call:
        await server.send("response.function_call_arguments.done", seq=3, name="ask_agent", call_id="c",
                          arguments=json.dumps({"request": 'Capital? The voice model has already answered the person: "Paris." Write two lines'}),
                          sage=dict(origin="model", reply_id="r", utterance_id="u"))
        await until(lambda: proxy.posts)
        post, = proxy.posts
        assert post["live_ask"]["kind"] == "check"
        assert post["live_ask"]["call_id"] == "c"
        assert post["live_ask"]["reply_id"] == "r"
        # The hand-over row's disclosure: the request exactly as the agent got
        # it (everything after the request header), the call lines as sent, the frames.
        sent = post["live_ask"]["sent_request"]
        assert sent.endswith('Capital? The voice model has already answered the person: "Paris." Write two lines')
        assert all(line in post["text"] for line in sent.splitlines())
        assert post["live_ask"]["pictures"] == 0
        assert all(line.strip() and not line.startswith("[") for line in post["live_ask"]["context"])
        await proxy.agent_replies("Paris\nCONFIRMED")
        await until(lambda: proxy.live_rows and server.sent("conversation.item.create"))
        update = proxy.live_rows[0]["completion"]
        assert isinstance(update["answered_ms"], int) and update["answered_ms"] >= 0
        assert update["sent_request"] == sent
        assert update["user_message_id"] == post["user_message_id"]
        assert update["answer"] == "Paris" and update["verdict"]["kind"] == "confirmed"
        assert not server.sent("response.create")


@pytest.mark.asyncio
async def test_addressed_meeting_grants_separately_held_result(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    proxy = FakeProxy()
    async with live_call(server, proxy, meeting="Atlas", start=dict(capture_id="cap_123_abcdef")) as call:
        s = call.session
        for e in server.trace[2:10]:
            await s.on_provider_event(e)
        assert not server.sent("response.create")
        # Deepgram finishes just after the original 750 ms close deadline.
        await asyncio.sleep(.85)
        s.link.stt.final(Transcript("Atlas, check that.", True, .9, start=0, duration=.8))
        await until(lambda: server.sent("response.create"))
        await s.on_provider_event(server.trace[10])
        await s.on_provider_event(server.trace[14])
        await until(lambda: proxy.posts)
        assert proxy.posts[0]["live_ask"]["meeting"]
        assert live_voice.MEETING_PREAMBLE in proxy.posts[0]["text"]
        await proxy.agent_replies("Paris. PRIVATE: hotel")
        await until(lambda: len(server.sent("conversation.item.create")) == 2)
        output = server.sent("conversation.item.create")[-1]["item"]
        # The private-screen note comes first, so shaping a long answer can never drop it.
        assert json.loads(output["output"]) == {"reply": "I've put the details on the owner's screen. Paris."}
        await until(lambda: any("completion" in row for row in proxy.live_rows))
        s._on_transcript("assistant", dict(item_id="reply", transcript="Paris."), final=True)
        await s.on_provider_event(dict(type="sage.reply.done", reply_id="reply", reason="completed"))
        await until(lambda: proxy.meeting_posts)
        line, = proxy.meeting_posts[0]["lines"]
        assert line["name"] == "Atlas" and line["text"] == "Paris."
        second = server.trace[-2]
        assert second["type"] == "sage.reply_held"
        await s.on_provider_event(second)
        await until(lambda: len(server.sent("response.create")) == 2)
        grants = server.sent("response.create")
        assert [e["sage"]["held_id"] for e in grants] == [server.trace[8]["held_id"], second["held_id"]]
        assert len({e["event_id"] for e in grants}) == 2


@pytest.mark.asyncio
async def test_call_leaves_interruption_to_sage(monkeypatch):
    """In a call too: speech_started is not a barge-in; only Sage's clear cuts the reply."""
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/later_reply.realtime.jsonl")
    async with live_call(server) as call:
        s = call.session
        assert s.sage2 and not s.config.meeting
        s._active_response = "resp_1"
        call.track.feed(bytes(960))
        before = len(server.sent("response.cancel"))
        await s.on_provider_event(dict(type="input_audio_buffer.speech_started", item_id="u0"))
        assert call.track.queued_frames(), "an utterance start must not flush the reply"
        assert not call.of("live-interrupted")
        assert len(server.sent("response.cancel")) == before, "and must not cancel it on the server"
        await s.on_provider_event(dict(type="output_audio_buffer.cleared", response_id="resp_1", reason="you started talking"))
        assert not call.track.queued_frames(), "Sage's own clear does"


@pytest.mark.asyncio
async def test_meeting_leaves_interruption_to_sage(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    async with live_call(server, meeting="Atlas") as call:
        s = call.session
        call.track.feed(bytes(960))
        for i, ms in enumerate([80, 600]):
            uid = f"u{i}"
            await s.on_provider_event(dict(type="input_audio_buffer.speech_started", item_id=uid))
            assert call.track.queued_frames()
            await s.on_provider_event(dict(server.trace[4], n=i+1, seq=5+i, utterance_id=uid, voice_ms=ms))
        assert call.track.queued_frames()
        assert not call.of("live-interrupted")



@pytest.mark.asyncio
async def test_word_clock_after_long_silence(monkeypatch):
    from providers.deepgram import _parse_results
    monkeypatch.delenv("PARLEY_LIVE_ASSISTS", raising=False)
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    async with live_call(server, meeting="Atlas") as call:
        s = call.session
        for event in server.trace[2:10]:
            if event.get("client_samples"):
                event = dict(event, client_samples=[n + 312000 for n in event["client_samples"]])
            await s.on_provider_event(event)
        # The provider's 12.73s result midpoint precedes Sage's 13s
        # boundary. Only the actual words are inside this utterance.
        tx, = _parse_results(dict(is_final=True, start=10.8, duration=3.86, channel=dict(alternatives=[
            dict(transcript="Hey, Atlas. Are you there?", words=[dict(start=13.12, end=14.24)])])))
        s.link.stt.final(tx)
        await until(lambda: server.sent("response.create"))
        assert call.of("live-transcript")[0]["text"] == tx.text


@pytest.mark.asyncio
async def test_profile_change(monkeypatch):
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    monkeypatch.setenv("PARLEY_OWNER_LABEL", "Sam")
    async with live_call(server, meeting="Atlas") as call:
        s = call.session
        await s.update_profile(s.identity.updated(dict(agentAliases=["Al"], agentAbout="read calendars")))
        await until(lambda: len(server.sent("session.update")) == 2)
        update = server.sent("session.update")[-1]
        p = update["session"]["sage"]["profile"]
        assert p["abilities"] == "read calendars" and p["user"]["name"] == "Sam"
        assert p["tell_model"] == "none"
        echo = server.trace[1]
        await s.on_provider_event(dict(echo, seq=3, event_id=update["event_id"],
                               session=dict(sage=dict(echo["session"]["sage"], profile_set=True))))
        await until(lambda: s.link.assist.names == ("Atlas", "Al"))
        assert live_assist.public_result("PRIVATE: test", user_name="Sam") == "I've put the details on Sam's screen."


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [{}, {"echoCancelled": False}, {"echoCancelled": True}])
async def test_meeting_socket(monkeypatch, options):
    import aiohttp
    import base64
    import signaling
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    monkeypatch.setenv("PARLEY_STT_CLEANED", "1")
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "playback_ack", "cleaned_audio", "echo_warmup"])
    expected = {"echo": "cancelled"} if options.get("echoCancelled") else {"echo": "raw", "cleaned_audio": True}
    server.trace[1]["session"]["sage"]["input"] = expected
    proxy = FakeProxy()

    def routes(app):
        app.router.add_get("/v1/rtc/meeting", signaling.handle_meeting)

    async with serve(server.routes) as upstream, serve(proxy.routes) as backend, serve(routes) as bridge:
        monkeypatch.setenv("PARLEY_LIVE_URL", upstream + "/v1/realtime")
        monkeypatch.setattr(signaling, "_PROXY_URL", backend)
        async with aiohttp.ClientSession() as http, http.ws_connect(bridge + "/v1/rtc/meeting") as ws:
            await ws.send_json(dict(type="start", mode="live", meeting="Atlas", capture_id="cap_123_abcdef", recorder_ms=42000,
                                    chat_id="chat-1", liveCallSave="off", muted=False, **options))
            assert await ws.receive_json(timeout=3) == dict(type="ready", speak_control=True)
            await ws.send_bytes(bytes(960))
            await until(lambda: len(server.audio) == 960)
            jpeg = base64.b64encode(b"\xff\xd8\xffimage").decode()
            await ws.send_json(dict(type="camera-frame", jpeg=jpeg))
            await until(lambda: server.images())
            await ws.send_json(dict(type="camera-off"))
            await until(lambda: server.sent("sage.frames.clear"))
            await server.say("Hi", bytes([42])*962)
            assert await ws.receive_json(timeout=2) == dict(type="live-reply", playback_ack=True, reply_id=1)
            prefix = (1).to_bytes(4, "big")
            assert await ws.receive_bytes(timeout=2) == prefix + bytes([42])*960
            assert await ws.receive_bytes(timeout=2) == prefix + bytes([42])*2 + bytes(958)
            assert server.events[0]["session"]["sage"]["input"] == expected
            await ws.send_json(dict(type="live-playback", reply_id=1, at_sample=480, played_ms=20))
            await until(lambda: server.sent("sage.playback"))
            assert server.sent("sage.playback") == [
                dict(type="sage.playback", reply_id="item_asst_1", at_sample=480, played_ms=20)]
            await server.send("sage.reply.done", reply_id="item_asst_1", reason="cancelled", text="Hi")
            await until(lambda: proxy.live_rows)
            assert proxy.live_rows[0]["role"] == "assistant"
            await until(lambda: proxy.meeting_posts)
            post = proxy.meeting_posts[0]
            assert post["source"] == "agent" and post["chat_id"] == "chat-1"
            line, = post["lines"]
            assert line["text"] == "Hi" and line["name"] == "Atlas"
            assert 42000 <= line["t_ms"] < line["end_ms"]
            assert line["interrupted"] and proxy.live_rows[0]["interrupted"]
            assert await ws.receive_json(timeout=2) == dict(type="live-interrupted", reply_id=1)
            await server.send("response.function_call_arguments.done", name="ask_agent", call_id="job",
                              arguments=json.dumps({"request": "Check calendar"}), sage=dict(origin="model"))
            await until(lambda: proxy.posts)
            meta = proxy.posts[0]["live_ask"]
            assert meta["meeting"] and meta["call_id"] == "job"
            await proxy.agent_replies("Free tomorrow.")
            await until(lambda: any("completion" in r for r in proxy.live_rows))
            for state in ("started", "finished"):
                msg = await ws.receive_json(timeout=2)
                assert msg["type"] == "live-delegation" and msg["state"] == state
            await ws.send_json(dict(type="meeting-mute", muted=True))
            await until(lambda: len(server.sent("session.update")) == 2)
            assert server.sent("session.update")[-1]["session"]["sage"]["mute"]
            await server.drop()
            assert (await ws.receive_json(timeout=3))["state"] == "reconnecting"
            assert (await ws.receive_json(timeout=3))["state"] == "ready"
            assert server.sent("session.update")[-1]["session"]["sage"]["mute"]
            await server.say("Still muted", bytes(960))
            await ws.send_bytes(bytes(960))
            await until(lambda: len(server.audio) == 1920)
            await ws.send_json(dict(type="meeting-mute", muted=False))
            await until(lambda: len(server.sent("session.update")) == 4)
            await server.say("Back", bytes(960), response_id="resp_2", item_id="item_2")
            assert await ws.receive_json(timeout=2) == dict(type="live-reply", playback_ack=True, reply_id=2)
            assert await ws.receive_bytes(timeout=2) == (2).to_bytes(4, "big") + bytes(960)
            await server.say("Next", bytes(960), response_id="resp_3", item_id="item_3")
            assert (await ws.receive_json(timeout=2))["reply_id"] == 3
            await ws.receive_bytes(timeout=2)
            # A late flush belongs to the previous reply, even after a new marker.
            await ws.send_json(dict(type="live-playback", reply_id=2, at_sample=480, played_ms=20, queued_ms=0))
            await until(lambda: len(server.sent("sage.playback")) == 2)
            assert server.sent("sage.playback")[-1] == dict(
                type="sage.playback", reply_id="item_2", at_sample=480, played_ms=20, queued_ms=0)
            await ws.send_bytes(b"bad")
            assert (await ws.receive_json(timeout=2))["code"] == "protocol"
        await until(lambda: server.ws is None)


@pytest.mark.asyncio
@pytest.mark.parametrize("custom", [False, True])
async def test_relay_decides_and_a_completed_call_reply_stands(monkeypatch, custom):
    from aiohttp import web

    requests = []

    async def relay(request):
        requests.append((request.headers["Authorization"], await request.json()))
        decision = json.dumps(dict(decision="leave", query="", form="short"))
        return web.json_response(dict(choices=[dict(message=dict(content=decision))]))

    def routes(app):
        app.router.add_post(("/custom" if custom else "/v1/llm") + "/chat/completions", relay)

    proxy = FakeProxy()
    server = server_for(ROOT / "traces/later_reply.realtime.jsonl")
    async with serve(routes) as url:
        monkeypatch.setenv("PARLEY_PLATFORM_URL", url)
        monkeypatch.setenv("PARLEY_LIVE_DECIDER_URL", url + "/custom" if custom else "")
        monkeypatch.setenv("PARLEY_LIVE_DECIDER_MODEL", "bench" if custom else "")
        monkeypatch.setenv("PARLEY_PLATFORM_TOKEN", "test")
        monkeypatch.delenv("PARLEY_AGENT_LABEL", raising=False)
        async with live_call(server, proxy) as call:
            assert "profile" not in server.events[0]["session"]["sage"]
            s = call.session
            for event in server.trace[2:9]:
                await s.on_provider_event(event)
            s.link.stt.final(Transcript("Which river runs through Paris?", True, start=0, duration=.8))
            await until(lambda: requests)
            auth, body = requests[0]
            assert auth == "Bearer test" and body["reasoning_effort"] == "none"
            assert body["model"] == ("bench" if custom else "hermes")
            assert body["timeout"] > 0
            assert body["response_format"]["type"] == "json_schema"
            await s.on_provider_event(dict(server.trace[16], text="The Seine runs through Paris."))
            # Calls answer once: the model's completed reply stands. No
            # after-the-fact check goes to the agent and nothing is injected
            # as a correction (sage_assist one-answer rule, 2026-12-24).
            await asyncio.sleep(0.5)
            assert not proxy.posts
            assert [e["query"] for e in server.sent("sage.inject")] == [greeting.QUERY]


@pytest.mark.asyncio
async def test_a_personal_request_in_a_call_is_handed_over_at_once_and_a_reply_cannot_cover_it(monkeypatch):
    """A question about the user's own data goes to the agent on the transcript,
    without asking the decider, and the model's own completed reply (which can
    only be an invention) does not cancel it (sage_assist, 2026-12-25)."""
    from aiohttp import web

    requests = []

    async def relay(request):
        requests.append(await request.json())
        decision = json.dumps(dict(decision="leave", query="", form="short"))
        return web.json_response(dict(choices=[dict(message=dict(content=decision))]))

    def routes(app):
        app.router.add_post("/v1/llm/chat/completions", relay)

    proxy = FakeProxy()
    server = server_for(ROOT / "traces/later_reply.realtime.jsonl")
    async with serve(routes) as url:
        monkeypatch.setenv("PARLEY_PLATFORM_URL", url)
        monkeypatch.setenv("PARLEY_LIVE_DECIDER_URL", "")
        monkeypatch.setenv("PARLEY_LIVE_DECIDER_MODEL", "")
        monkeypatch.setenv("PARLEY_PLATFORM_TOKEN", "test")
        async with live_call(server, proxy) as call:
            s = call.session
            for event in server.trace[2:9]:
                await s.on_provider_event(event)
            s.link.stt.final(Transcript("What's on my calendar?", True, start=0, duration=.8))
            await until(lambda: server.sent("sage.handover"))
            handover = server.sent("sage.handover")[0]
            assert "calendar" in json.dumps(handover).lower()
            assert "unless_replied" not in handover and "unless_replied_after" not in handover
            await s.on_provider_event(dict(server.trace[16], text="Your calendar has a meeting at noon."))
            await asyncio.sleep(0.5)
            assert len(server.sent("sage.handover")) == 1
            assert not requests, "the decider is not asked about a personal request"


@pytest.mark.asyncio
@pytest.mark.parametrize("owner,addressed", [("client", "never"), ("server", "when_addressed")])
async def test_meeting_speech_mode_echo_without_local_cut(monkeypatch, owner, addressed, caplog):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", owner)
    monkeypatch.setenv("PARLEY_AGENT_LABEL", "Ignored")
    caplog.set_level("INFO")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    echo = server.trace[1]["session"]["sage"]
    echo.update(assists=owner, speak=addressed)
    async with live_call(server, meeting="Atlas") as call:
        s = call.session
        for seq, (mode, expected) in enumerate([("free", "always"), ("addressed", addressed)], 3):
            await s.update_profile(s.identity.updated(dict(meetingAgentSpeak=mode)))
            await until(lambda: len(server.sent("session.update")) == seq - 1)
            assert server.sent("session.update")[-1]["session"]["sage"]["speak"] == expected
            await s.on_provider_event(dict(type="session.updated", seq=seq, session=dict(sage=dict(echo, speak=expected))))
            assert s.effective["speak"] == expected
        call.track.feed(bytes(960))
        for i, (measured, ms) in enumerate([(True, 800), (False, 400), (True, 349), (True, 350)]):
            await s.on_provider_event(dict(type="input_audio_buffer.speech_started", item_id=f"u{i}"))
            assert call.track.queued_frames()
            await s.on_provider_event(dict(server.trace[4], n=i+1, seq=5+i, utterance_id=f"u{i}",
                                   voice_measured=measured, voice_ms=ms))
        assert call.track.queued_frames()
        await s.on_provider_event(dict(type="sage.reply.done", reply_id="r", reason="complete", source="model", seq=9))
        assert "[live] reply ended: complete source=model" in caplog.text
        await s.update_profile(s.identity.updated(dict(agentLabel="", agentAliases=["Old"])))
        assert live_assist.profile(s.config, s.identity) is None
        if s.link:
            assert s.link.assist.names == ("Agent",)
            assert not s.link.assist.profile


@pytest.mark.asyncio
async def test_free_meeting_start_and_rapid_switch(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    echo = server.trace[1]["session"]["sage"]
    echo.update(speak="always")
    async with live_call(server, meeting="Agent", wait_ready=False,
                         start=dict(agentLabel="", meetingAgentSpeak="free")) as call:
        s = call.session
        await until(lambda: s._ready)
        initial = server.sent("session.update")[0]["session"]["sage"]
        assert initial["speak"] == "always" and "profile" not in initial
        assert s.link.stt.names == []
        await s.update_profile(s.identity.updated(dict(meetingAgentSpeak="addressed")))
        await s.update_profile(s.identity.updated(dict(meetingAgentSpeak="free")))
        for seq, mode in enumerate(["never", "always"], 3):
            await s.on_provider_event(dict(type="session.updated", seq=seq, session=dict(sage=dict(echo, speak=mode))))
            assert s.effective["speak"] == mode
        await until(lambda: not s.link.assist.wake_enabled)


@pytest.mark.asyncio
async def test_timed_self_speech():
    import aiohttp
    import signaling

    def line(t, text):
        return dict(t_ms=t, end_ms=t + 500, text=text)

    words = "Please check tomorrow's calendar"
    async with serve(lambda app: app.router.add_post("/v1/self-speech", signaling.handle_self_speech)) as base:
        async with aiohttp.ClientSession() as http:
            res = await http.post(base + "/v1/self-speech", json=dict(
                spans=[dict(line(1000, words), end_ms=9000)],
                lines=[line(1100, words), line(8100, words + " wait a minute"), line(18000, words)]))
            assert await res.json() == dict(lines=["", "wait a minute", words])


@pytest.mark.asyncio
async def test_echo_mismatch_keeps_mic_closed(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    server.trace[0]["session"]["sage"]["capabilities"].append("echo_cancel")
    server.trace[1]["session"]["sage"]["input"] = {"echo": "cancelled"}
    server.created_delay = .05
    async with live_call(server, meeting="Atlas", wait_ready=False) as call:
        await until(lambda: call.session._ws)
        await call.session.send_audio(bytes(960))
        await until(lambda: "reconnecting" in call.states())
        assert server.sent("session.update")[0]["session"]["sage"]["input"]["echo"] == "raw"
        assert not server.audio and "ready" not in call.states()


def render_meeting(events, delays):
    """Virtual 24 kHz pull clock. TCP blocks later packets behind a delayed one."""
    from collections import deque
    pending = deque()
    played = bytearray()
    positions = {}
    now = first = queued = 0
    running = ended = False
    started = None
    holes = 0

    def pull(until):
        nonlocal now, queued, running, started, holes
        if not running and queued:
            if queued < 2400 and not ended:
                now = min(until, first + 3840)
            running = now < until
        while running and now < until:
            if not pending:
                holes += 1
                running = False
                break
            if started is None:
                started = now
            key, data = pending.popleft()
            n = min(until - now, len(data) // 2)
            played.extend(data[:2*n])
            positions[key] = positions.get(key, 0) + n
            if 2*n < len(data):
                pending.appendleft((key, data[2*n:]))
            now += n
            queued -= n
        if started is not None and now < until:
            played.extend(bytes(2*(until-now)))
        now = until

    sent = 0
    for i, (key, pcm) in enumerate(events):
        pull(max(now, sent + 24*delays[i % len(delays)]))
        if pcm is None:
            ended = True
            continue
        if not queued:
            first = now
        ended = False
        if len(pending) == 500:
            raise AssertionError("unexpected overrun")
        pending.append((key, pcm))
        queued += len(pcm)//2
        sent += len(pcm)//2
    pull(now + queued)
    assert not holes and not queued
    return bytes(played), positions


@pytest.mark.asyncio
@pytest.mark.parametrize("via_proxy", [False, True])
async def test_meeting_played_pcm(monkeypatch, via_proxy, tmp_path):
    import aiohttp
    import shutil
    import struct
    import signaling
    import time

    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "playback_ack"])
    server.trace[1]["session"]["sage"]["input"] = {"echo": "raw"}
    proxy = FakeProxy()

    def routes(app):
        app.router.add_get("/v1/rtc/meeting", signaling.handle_meeting)

    def signal(seed, n):
        return b"".join(struct.pack("<H", (j*j*17 + seed*1237 + j*137) % 65536)
                        for j in range(n-3)) + struct.pack("<hhh", -32768, 32767, -30000+seed)

    a, b, c = signal(1, 480*9+73), signal(2, 480*12+1), signal(3, 481)
    expected = a + b + bytes(958) + c + bytes(958)
    async with serve(server.routes) as upstream, serve(proxy.routes) as backend, serve(routes) as bridge, \
            aiohttp.ClientSession() as http:
        monkeypatch.setenv("PARLEY_LIVE_URL", upstream + "/v1/realtime")
        monkeypatch.setattr(signaling, "_PROXY_URL", backend)
        endpoint, headers = bridge + "/v1/rtc/meeting", {}
        capture = "cap_123_abcdef"
        node = None
        if via_proxy:
            if not shutil.which("node") or not (ROOT.parents[2] / "node_modules/ws").exists():
                pytest.skip("install proxy dependencies for the Node transport")
            node = await asyncio.create_subprocess_exec(
                "node", "--experimental-strip-types", "--input-type=module", "-e", """
                import http from 'node:http';
                import { invite, upgradeMeeting } from './proxy/parley/meetingVoice.ts';
                import { initCapture, activateCapture, createCapture } from './proxy/parley/capture.ts';
                console.log = console.error;
                initCapture({ dir: process.argv[1] });
                const { id } = await createCapture({ linkedChat: 'chat-1' });
                await activateCapture(id);
                const s = http.createServer(async (req,res) => {
                    res.writeHead(await invite(req,res,id) ? 204 : 403);
                    res.end();
                });
                s.on('upgrade', (r,c,h) => upgradeMeeting(r,c,h,process.argv[2],async () => 'Atlas'));
                s.listen(0,'127.0.0.1', () => process.stdout.write(s.address().port+" "+id+String.fromCharCode(10)));
                """, str(tmp_path), bridge, cwd=ROOT.parents[2], stdout=asyncio.subprocess.PIPE)
        try:
            if node:
                port, capture = (await asyncio.wait_for(node.stdout.readline(), 5)).decode().split()
                base = f"http://127.0.0.1:{port}"
                async with http.get(base) as invite:
                    assert invite.status == 204
                    headers["Cookie"] = invite.headers["Set-Cookie"].split(";")[0]
                endpoint = base + "/api/rtc/meeting"
            async with http.ws_connect(endpoint, headers=headers) as ws:
                await ws.send_json(dict(type="start", mode="live", meeting="Atlas", capture_id=capture,
                                        chat_id="chat-1", liveCallSave="off", muted=False, continuous_pcm=True))
                assert (await ws.receive_json(timeout=3))["type"] == "ready"
                start = time.monotonic()
                await server.start_reply("r1", "a")
                await server.reply_audio(a, "r1", "a", chunk=503)
                await server.send("response.output_audio.done", response_id="r1", item_id="a")
                await asyncio.sleep(.04)
                await server.reply_audio(b, "r1", "b", chunk=3999)
                for _ in range(2):
                    await server.send("response.done", response={"id": "r1", "status": "completed"})
                await server.start_reply("r2", "c")
                await server.reply_audio(c, "r2", "c", chunk=97)
                await server.send("sage.reply.done", reply_id="c", reason="completed", text="tail")
                await asyncio.sleep(.15)
                events, markers, times = [], [], []
                while not events or events[-1] != (3, None):
                    msg = await ws.receive(timeout=3)
                    times.append(time.monotonic() - start)
                    if msg.type == aiohttp.WSMsgType.BINARY:
                        key = int.from_bytes(msg.data[:4], "big")
                        assert key == markers[-1]
                        events.append((key, msg.data[4:]))
                    else:
                        event = msg.json()
                        if event["type"] == "live-reply":
                            markers.append(event["reply_id"])
                        else:
                            assert event["type"] == "live-reply-end"
                            events.append((event["reply_id"], None))
                assert markers == [1, 2, 3]
                assert b"".join(p or b"" for _, p in events) == expected, times
                for delays in ([0], [150, 0, 27, 130, 44, 80, 3, 112]):
                    played, positions = render_meeting(events, delays)
                    assert played == expected, times
                    assert positions == {1: len(a)//2, 2: 13*480, 3: 960}
                await ws.send_json(dict(type="live-playback", reply_id=1, played_ms=183,
                                        at_sample=positions[1], queued_ms=0))
                await until(lambda: server.sent("sage.playback"))
                assert server.sent("sage.playback")[0]["reply_id"] == "a"
                # A late server cut of r1 must leave r2 and the new partial intact.
                await server.start_reply("r3", "d")
                await server.reply_audio(c, "r3", "d", chunk=481)
                assert (await ws.receive_json(timeout=2))["reply_id"] == 4
                assert await ws.receive_bytes(timeout=2) == (4).to_bytes(4, "big") + c[:960]
                await server.cancel_reply("r1")
                for key in (1, 2):
                    assert await ws.receive_json(timeout=2) == dict(type="live-interrupted", reply_id=key)
                await server.send("response.done", response={"id": "r3", "status": "completed"})
                assert await ws.receive_bytes(timeout=2) == (4).to_bytes(4, "big") + c[960:] + bytes(958)
                assert await ws.receive_json(timeout=2) == dict(type="live-reply-end", reply_id=4)
        finally:
            if node and node.returncode is None:
                node.terminate()
                await node.wait()


@pytest.mark.asyncio
async def test_meeting_cut_during_marker(monkeypatch, caplog):
    from types import SimpleNamespace
    marker, resume = asyncio.Event(), asyncio.Event()
    sent = []

    async def send_json(msg):
        if msg["reply_id"] == 1:
            marker.set()
            await resume.wait()

    async def send_bytes(data):
        sent.append(data)

    import live_io
    track = live_io.MeetingSocketIO(SimpleNamespace(send_json=send_json, send_bytes=send_bytes), "test")
    track.progress(lambda *a: None, False)
    track.ready.set()
    task = asyncio.create_task(track.playback())
    try:
        monkeypatch.setattr(live_io, "MAX_PLAYBACK_FRAMES", 1)
        track.play(bytes(960), item="a")
        await asyncio.wait_for(marker.wait(), 1)
        track.cut(item="a")
        track.play(bytes([7])*960, item="b")
        track.play(bytes(960), item="b")
        assert track.drops["speaker"] == 1 and "dropped=1" in caplog.text
        resume.set()
        await until(lambda: sent)
        assert sent == [(2).to_bytes(4, "big") + bytes([7])*960]
        assert track.controls.get_nowait() == dict(type="live-interrupted", reply_id=1)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("capable,cancelled", [(True, False), (True, True), (False, False)])
async def test_stt_input_negotiation(monkeypatch, tmp_path, capable, cancelled):
    import base64
    import wave
    from config import ProviderSpec
    import providers

    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.setenv("PARLEY_STT_CLEANED", "1")
    monkeypatch.setenv("PARLEY_LIVE_DUMP_DIR", str(tmp_path))
    monkeypatch.setenv("TEST_STT", "test")
    monkeypatch.setattr(live_session, "RECONNECT_BASE_S", .01)
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    caps = server.trace[0]["session"]["sage"]["capabilities"]
    caps.append("echo_cancel")
    if capable:
        caps.append("cleaned_audio")
    cleaned = capable and not cancelled
    inputs = {"echo": "cancelled" if cancelled else "raw"}
    if cleaned:
        inputs["cleaned_audio"] = True
    server.trace[1]["session"]["sage"]["input"] = inputs
    received = bytearray()

    class Provider:
        async def stream(self, audio):
            async for pcm in audio:
                received.extend(pcm)
                yield Transcript("test", False, .9, start=0, duration=.01)

    monkeypatch.setattr(providers, "get_stt_provider", lambda spec: Provider())
    raw, returned = b"ab" * 480, b"cd" * 480
    async with live_call(server, meeting="Atlas", wait_ready=False,
                         start=dict(echoCancelled=cancelled),
                         spec=ProviderSpec("deepgram", "TEST_STT", options={"sample_rate": 24000})) as call:
        s = call.session
        await until(lambda: s._ready)
        assert server.sent("session.update")[0]["session"]["sage"]["input"] == inputs
        stt = s.link.stt
        assert stt.source == ("cleaned" if cleaned else "raw")
        await s.send_audio(raw)
        await until(lambda: server.audio == raw)
        if cleaned:
            assert stt.offset == 0 and not received
            await server.send("input_audio_buffer.cleaned", client_samples=[0, 480],
                              audio=base64.b64encode(returned).decode(), aec=False)
        await until(lambda: received)
        assert received == (returned if cleaned else raw)
        if cleaned:
            assert stt.stats.aec_false == 1
            await server.ws.close()
            await until(lambda: s._ready and s.link and s.link.stt is not stt)
            fresh = s.link.stt
            assert fresh.source == "cleaned" and fresh.appended == fresh.offset == fresh.stats.aec_false == 0

    folder = tmp_path / s.context.peer_id
    for name, expected in [("mic-as-sent", raw), ("stt-input", received)]:
        with wave.open(str(folder / f"{name}.wav")) as wav:
            assert wav.getframerate() == 24000
            assert wav.readframes(1000) == expected
    summary = json.loads((folder / "stt-input.jsonl").read_text().splitlines()[0])
    assert summary["source"] == stt.source and summary["aec_false"] == int(cleaned)


@pytest.mark.asyncio
async def test_cleaned_audio_is_opt_in(monkeypatch):
    """A server that offers cleaned audio is not asked for it unless PARLEY_STT_CLEANED=1."""
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.delenv("PARLEY_STT_CLEANED", raising=False)
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "cleaned_audio"])
    server.trace[1]["session"]["sage"]["input"] = {"echo": "raw"}
    async with live_call(server, meeting="Atlas") as call:
        assert "cleaned_audio" not in server.sent("session.update")[0]["session"]["sage"]["input"]
        assert call.session.link.stt.source == "raw"


@pytest.mark.asyncio
async def test_off_record_disconnects_the_assist_agent(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/later_reply.realtime.jsonl")
    proxy = FakeProxy()
    agents = []
    assist = live_assist.Assist

    def observe(*args, **kwargs):
        agents.append(kwargs["agent"])
        return assist(*args, **kwargs)

    monkeypatch.setattr(live_assist, "Assist", observe)
    async with live_call(server, proxy, save="off") as call:
        assert call.session.link and agents == [None]
        await call.session.on_provider_event(dict(type="response.function_call_arguments.done",
                                          name="ask_agent", call_id="private", arguments="{}"))
        await until(lambda: server.sent("conversation.item.create"))
        item = server.sent("conversation.item.create")[-1]["item"]
        assert item["call_id"] == "private" and "off the record" in item["output"]
    assert not proxy.posts and not proxy.live_rows


@pytest.mark.asyncio
@pytest.mark.parametrize("order", ["reply", "reply-first", "transcript-first", "disconnect"])
async def test_meeting_final(order):
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    proxy = FakeProxy()
    async with live_call(server, proxy, meeting="Atlas", save="off", start=dict(capture_id="cap_123_abcdef")) as call:
        s = call.session

        def transcript():
            s._on_transcript("assistant", dict(item_id="a", transcript="Hello"), final=True)

        if order in ("transcript-first", "disconnect"):
            transcript()
        if order == "disconnect":
            await server.drop()
        else:
            await s.on_provider_event(dict(type="sage.reply.done", reply_id="a", reason="interrupted", text="Hello"))
        if order == "reply-first":
            transcript()
        # The server counts reconnects before the handshake. The bridge only
        # enqueues the buffered transcript afterwards, so an early drain can be empty.
        await asyncio.wait_for(proxy.meeting_posted.wait(), timeout=3)
        await s.sinks.drain()
        if order == "disconnect":
            assert len(server.connections) == 2  # the line is written after a real reconnect, not on exit
        post, = proxy.meeting_posts
        line, = post["lines"]
        row, = proxy.live_rows
        for key in ("text", "interrupted", "item_id"):
            assert line[key] == row[key]
        assert row["interrupted"] == (order != "disconnect") and row["role"] == "assistant"


def test_socket_delegation():
    import live_io
    track = live_io.MeetingSocketIO(None, "test")
    msg = dict(type="live-delegation", state="started")
    track.send_event(msg)
    assert track.controls.get_nowait() == msg


# ── Echo warm-up: the agent's own voice in the mic is never a user line ───

RATE = 24000


def _stt_call(monkeypatch, echo, path="later_reply"):
    """A client-assist call whose Deepgram stream only consumes audio; finals are fed by hand."""
    from config import ProviderSpec
    import providers
    server = server_for(ROOT / f"traces/{path}.realtime.jsonl")
    server.trace[0]["session"]["sage"]["capabilities"].extend(["echo_cancel", "echo_warmup"])
    server.trace[1]["session"]["sage"]["input"] = {"echo": echo}
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.setenv("TEST_STT", "test")
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)

    class Provider:
        async def stream(self, audio):
            async for _ in audio:
                if False:
                    yield

    monkeypatch.setattr(providers, "get_stt_provider", lambda spec: Provider())
    return server, ProviderSpec("deepgram", "TEST_STT")


async def _units(server, s, seconds, *, protected=(), done=None, seq=3):
    """One sage.unit per second; `protected` seconds carry evidence.warmup."""
    for n in seconds:
        evidence = {"warmup": True} if n in protected else {"warmup": False} if n == done else {}
        await server.send("sage.unit", seq=seq, input_seq=n + 1, client_samples=[n * RATE, (n + 1) * RATE],
                          action="listen", admitted=[], reply_id=None, evidence=evidence, user_speaking=False)
        seq += 1
    return seq


async def _utterance(server, uid, start, end, seq):
    await server.send("sage.utterance", seq=seq, utterance_id=uid, started_seq=start + 1,
                      client_samples=[start * RATE, (start + 1) * RATE])
    await server.send("sage.unit", seq=seq + 1, input_seq=start + 1, client_samples=[start * RATE, (start + 1) * RATE],
                      action="listen", admitted=[], reply_id=None, evidence={}, user_speaking=True, voice_ms=700,
                      utterance_id=uid)
    await server.send("sage.utterance", seq=seq + 2, utterance_id=uid, started_seq=start + 1, ended_seq=end + 1,
                      client_samples=[end * RATE, (end + 1) * RATE])
    await server.send("sage.unit", seq=seq + 3, input_seq=end + 1, client_samples=[end * RATE, (end + 1) * RATE],
                      action="listen", admitted=[], reply_id=None, evidence={}, user_speaking=False, utterance_id=uid)
    return seq + 4


def _heard(link):
    """Everything handed to the decider path (Assist.transcript), in order."""
    heard, original = [], link.assist.transcript

    async def record(transcript):
        heard.append((transcript.utterance_id, transcript.text))
        await original(transcript)

    link.assist.transcript = record
    return heard


def _user_rows(call):
    return [e["text"] for e in call.of("live-transcript") if e["role"] == "user" and e["is_final"]]


@pytest.mark.asyncio
@pytest.mark.parametrize("echo", ["cancelled", "raw"])
async def test_warmup_echo_never_becomes_a_user_line(monkeypatch, caplog, echo):
    caplog.set_level("INFO")
    server, spec = _stt_call(monkeypatch, echo)
    async with live_call(server, start={"echoCancelled": echo == "cancelled"}, spec=spec) as call:
        s = call.session
        await s.send_audio(bytes(2 * 6 * RATE))
        await until(lambda: s.link.stt.appended == 6 * RATE)
        # The matcher's clock is the samples sent to Sage on this connection.
        await until(lambda: len(server.audio) == 2 * s.link.stt.appended)
        assert (s.link.stt.warmup is not None) is (echo == "cancelled")
        heard = _heard(s.link)
        # Reply plays over seconds 0-2 plus the hangover: protected. The user speaks at 3 s.
        seq = await _units(server, s, range(3), protected={0, 1, 2})
        seq = await _utterance(server, "u4", 3, 4, seq)
        seq = await _units(server, s, [5], done=5, seq=seq)
        await until(lambda: s.link.assist.second == 6)
        s.link.stt.final(Transcript("Let me check the calendar.", True, .9, start=1.2, duration=1.7))
        s.link.stt.final(Transcript("What about tomorrow?", True, .9, start=3.1, duration=.8))
        await until(lambda: _user_rows(call))
        await asyncio.sleep(.05)
        if echo == "cancelled":
            assert _user_rows(call) == ["What about tomorrow?"]
            assert heard == [("u4", "What about tomorrow?")]
            assert caplog.text.count('dropped (warm-up): "Let me check the calendar."') == 1
            # The lines every sink (capture, "said:" log, digest, re-seed) receives.
            assert list(s._lines) == [("user", "What about tomorrow?")]
            assert s.link.stats.warmup_dropped == 1
            # A route change re-arms the gate along with the server's warm-up.
            s.link.stt.warming = False
            s.on_audio_route("receiver")
            s.on_audio_route("speaker")
            assert s.link.stt.warming
            await until(lambda: server.sent("sage.input.reset"))
        else:
            # Raw echo: unchanged, the nearest-within-1 s rule still applies.
            assert _user_rows(call) == ["Let me check the calendar. What about tomorrow?"]
            assert "warm-up" not in caplog.text


@pytest.mark.asyncio
async def test_warmup_gate_after_sage_reconnect(monkeypatch, caplog):
    """A new Sage connection restarts client_samples at its first append and
    the server's warm-up at zero: the new link starts a fresh clock and forgets
    the old protected seconds."""
    caplog.set_level("INFO")
    server, spec = _stt_call(monkeypatch, "cancelled")
    async with live_call(server, start={"echoCancelled": True}, spec=spec) as call:
        s = call.session
        await s.send_audio(bytes(2 * 4 * RATE))
        await until(lambda: s.link.stt.appended == 4 * RATE)
        await _units(server, s, range(4), protected={0, 1, 2, 3})
        await until(lambda: s.link.stt.warmup.consumed == 4 * RATE)
        old = s.link
        await server.drop()
        await until(lambda: s.link is not None and s.link is not old and s._ready)
        stt = s.link.stt
        assert stt.warmup.protected == [] and stt.warming and stt.appended == 0
        before = len(server.audio)
        await s.send_audio(bytes(2 * 5 * RATE))
        await until(lambda: stt.appended == 5 * RATE)
        await until(lambda: len(server.audio) - before == 2 * stt.appended)
        heard = _heard(s.link)
        seq = await _units(server, s, [0], protected={0})
        seq = await _units(server, s, [1], done=1, seq=seq)
        seq = await _utterance(server, "u3", 2, 3, seq)
        await _units(server, s, [4], seq=seq)
        await until(lambda: s.link.assist.second == 5)
        stt.final(Transcript("Let me", True, .9, start=.1, duration=.8))         # new connection's warm-up
        stt.final(Transcript("Tell me", True, .9, start=1.2, duration=.7))       # protected only on the OLD clock
        stt.final(Transcript("more.", True, .9, start=2.1, duration=.6))
        await until(lambda: _user_rows(call))
        await asyncio.sleep(.05)
        assert heard == [("u3", "Tell me more.")]
        assert _user_rows(call) == ["Tell me more."]
        assert caplog.text.count('dropped (warm-up): "Let me"') == 1


@pytest.mark.asyncio
async def test_meeting_has_no_warmup_gate(monkeypatch):
    server, spec = _stt_call(monkeypatch, "cancelled", path="granted_call")
    async with live_call(server, meeting="Atlas", start={"echoCancelled": True}, spec=spec) as call:
        assert call.session.link.stt.warmup is None and not call.session.link.stt.warming
