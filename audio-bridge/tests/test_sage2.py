"""Pinned server traces. Supply the absent client side over the real fake-server socket."""
import asyncio
import json
import logging
from pathlib import Path

import pytest
from aiohttp import web

from test_live_voice import live_call, until
from fake_realtime import FakeProxy, FakeRealtimeServer
from fakes import serve
from providers import Transcript
from agent_turn import AgentReply
import live_assist
import live_stt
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
    async with live_call(server, meeting="redacted" if meeting else None) as call:
        s = call.session
        settings = server.events[0]["session"]
        assert settings["sage"] == dict(assists="client", units=True, speak="never" if meeting else "always")
        assert "transcription" not in settings["audio"]["input"]
        outcomes = {}
        for e in events[2:]:
            if e["type"] == "session.updated" and e["session"]["sage"]["assists"] != "client":
                # before_audio switches owners twice. Parley never switches owners mid-call.
                with pytest.raises(ValueError):
                    await s._on_event(e)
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


@pytest.mark.parametrize("text,expected", [
    ("redacted.", True), ("redacted, start.", True), ("Hey redacted, stop", True),
    ("Please, redacted, stop", True), ("Stop, redacted.", True), ("I like redacted.", False),
    ("redacted. Bot, stop", False), ("redactedany", False), ("redacted. Start recording.", True)])
def test_wake(text, expected):
    value = live_stt.addressed(text, ["redacted", "redacted"])
    assert bool(value) == expected
    if text.startswith("redacted. Start"):
        assert "Start recording" in value


def test_gate():
    for text, limit in [("You!", 250), ("Thank you.", 250), ("Paris", 150)]:
        assert live_stt.accepted(text, limit, True)
        assert not live_stt.accepted(text, limit-1, True)
        assert not live_stt.accepted(text, 1000, False)
    assert not live_stt.accepted("...", 400, True)


@pytest.mark.asyncio
async def test_relay(monkeypatch):
    async def relay(request):
        assert request.headers["Authorization"] == "Bearer test"
        body = await request.json()
        assert body["reasoning_effort"] == "none" and body["stream"] is False
        assert body["response_format"]["json_schema"]["strict"]
        assert "independent answer" in body["messages"][0]["content"]
        return web.json_response(dict(choices=[dict(message=dict(content='{"action":"confirmed","correction":""}'))]))
    async with serve(lambda app: app.router.add_post("/v1/llm/chat/completions", relay)) as url:
        monkeypatch.setenv("PARLEY_PLATFORM_URL", url)
        monkeypatch.setenv("PARLEY_PLATFORM_TOKEN", "test")
        assert await live_assist.decide("compare", independent="Paris") == ("confirmed", "")


CALENDAR = "Hey, redacted. What's on the calendar for Friday afternoon?"
DEFLECTION = ("I don't have a calendar view, but I can help you find one if you tell me what kind of "
              "event or appointment you're looking for.")


def test_reply_prompt_classifies_deflections():
    prompt, _ = live_assist.PROMPTS["reply"]
    assert f"For '{CALENDAR}', '{DEFLECTION}' -> decline" in prompt
    assert "'Can you tell me what's in your inbox?' -> decline" in prompt
    assert "'I can help you find that out.' -> decline" in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("action,interrupted", [
    ("promise", False), ("check", False), ("decline", False), ("decline", True), ("check", True),
])
async def test_decisions_across_covered_race(monkeypatch, caplog, action, interrupted):
    caplog.set_level(logging.INFO)
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    retry_expected = action != "check"
    name = "promise_retry" if retry_expected else "transit"
    server = server_for(ROOT/"traces"/(name+".realtime.jsonl"))
    question = CALENDAR if interrupted or action == "decline" else "Capital of France?"
    answer = "You have a meeting Friday at three." if question == CALENDAR else "Paris"
    if question == CALENDAR:
        for event in server.trace:
            if event["type"] == "sage.reply.done" and event["reply_id"] == "item_2":
                event["text"] = DEFLECTION if action == "decline" else "Your Friday afternoon is free."
                if interrupted:
                    event["reason"] = "interrupted"
    checks = []

    class Agent:
        async def ask(self, text, timeout, live_ask):
            live_ask["user_message_id"] = "user"
            return AgentReply(True, answer)

        async def append_spoken(self, row):
            checks.append(row["completion"])

    async def decide(kind, **data):
        if kind == "reply":
            assert data["interrupted"] == interrupted
            if action == "decline":
                assert data["spoken"] == DEFLECTION
        return {"request": "delegate", "reply": action, "compare": "corrected"}[kind], answer

    monkeypatch.setattr(live_assist, "decide", decide)
    async with live_call(server) as call:
        s = call.session
        s.agent = Agent()
        for e in server.trace[2:]:
            if e["type"] == "sage.command":
                if e["id"] == "retry":
                    break
                e = dict(e, id=server.sent("sage.handover")[0]["event_id"])
            await server.ws.send_json(e)
            await until(lambda: s._last_seq == e["seq"])
            if e["seq"] == 6:
                s.assist.line("utt_1", question, 0, True)
                await until(lambda: server.sent("sage.handover"))
        first = server.sent("sage.handover")[0]
        assert first["unless_replied"] and 0 < first["ttl_ms"] <= 12000
        if retry_expected:
            await until(lambda: len(server.sent("sage.handover")) == 2)
            retry = server.sent("sage.handover")[1]
            assert retry["unless_replied_after"] == "item_2" and retry["event_id"] != first["event_id"]
        else:
            await until(lambda: server.sent("sage.inject"))
            assert "[assist] decide compare -> corrected (reply=item_2, utterance=utt_1)" in caplog.messages
            assert len(checks) == 1 and checks[0]["verdict"]["kind"] == "corrected"
            assert server.sent("sage.inject")[0]["utterance_id"] == "utt_1"

        assert "[assist] decide request -> delegate (reply=None, utterance=utt_1)" in caplog.messages
        assert f"[assist] decide reply -> {action} (reply=item_2, utterance=utt_1)" in caplog.messages


@pytest.mark.asyncio
async def test_evaluate_skips_and_interrupted_promise(monkeypatch, caplog):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(TRACES[0])
    async with live_call(server) as call:
        assist = call.session.assist
        assist.questions["u"] = CALENDAR
        reply = dict(utterance_id="u", source=dict(kind="model"), reason="cancelled", text="Let me check.")
        call.session.replies["r"] = reply
        caplog.set_level(logging.DEBUG)
        assist.evaluate("u", "r")
        assist.current = "u"
        assist.evaluate("u", "r")
        assist.dispatched.add("u")
        assist.evaluate("u", "r")
        assist.dispatched.clear()
        reply.update(reason="interrupted", text=" ")
        assist.evaluate("u", "r")
        skips = [record.message for record in caplog.records if record.levelno == logging.DEBUG]
        for reason in ("not allowed", "reason=cancelled", "already dispatched", "empty interrupted reply"):
            assert f"[assist] evaluate skipped: {reason} (reply=r, utterance=u)" in skips
        assert not assist.evaluated

        async def promise(kind, **data):
            return "promise", ""

        monkeypatch.setattr(live_assist, "decide", promise)
        assist.latest["u"] = "r"
        reply.update(text="Let me check.")
        assist.evaluate("u", "r")
        await asyncio.gather(*assist.tasks)
        assert "[assist] decide reply -> promise (reply=r, utterance=u)" in caplog.messages
        assert not assist.pending


@pytest.mark.asyncio
async def test_busy_then_hosted_mute(monkeypatch):
    monkeypatch.delenv("PARLEY_LIVE_ASSISTS", raising=False)
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"].update(assists="server", speak="when_addressed")
    server.refuse = 503
    async with live_call(server, meeting="redacted", wait_ready=False) as call:
        await until(lambda: "reconnecting" in call.states())
        server.refuse = None
        await until(lambda: "ready" in call.states())
        await call.session.set_meeting_mute(True)
        await until(lambda: server.sent("sage.mute"))
        assert server.sent("sage.mute")[0]["event_id"]
        assert not server.sent("response.cancel") and len(server.sent("session.update")) == 1


@pytest.mark.asyncio
async def test_mic_tee_and_grant_after_early_hold(monkeypatch):
    from config import ProviderSpec
    import stt_bridge
    server = server_for(ROOT/"traces/granted_call.realtime.jsonl")
    server.created_delay = .05
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.setenv("TEST_STT", "test")
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    received = bytearray()

    class Provider:
        async def stream(self, audio):
            async for pcm in audio:
                received.extend(pcm)
                if len(received) == len(pcm):
                    yield Transcript("Wrong", False, .9, start=0, duration=.3)
                    yield Transcript("Start now.", True, .9, start=.5, duration=.4)
                    yield Transcript("redacted.", True, .9, start=0, duration=.5)

    def make_provider(spec):
        assert spec.options["model"] == "nova-3"
        assert spec.options["keyterms"] == ["redacted", "redacted"]
        return Provider()

    monkeypatch.setattr(stt_bridge, "get_stt_provider", make_provider)
    async with live_call(server, meeting="redacted", wait_ready=False) as call:
        s = call.session
        s.stt_spec = ProviderSpec("deepgram", "TEST_STT")
        await until(lambda: s._ws)
        pcm = bytes(48000)
        await s.send_audio(pcm)
        await until(lambda: s._ready)
        await until(lambda: len(received))
        assert len(server.audio) == len(pcm) and 31900 < len(received) <= 32000
        for e in server.trace[2:10]:
            await server.ws.send_json(e)
        await until(lambda: server.sent("response.create"))
        grant, = server.sent("response.create")
        assert grant["sage"]["held_id"] == server.trace[8]["held_id"]
        lines = [e for e in call.of("live-transcript") if e["is_final"]]
        assert [l["text"] for l in lines] == ["redacted. Start now."]
        assert lines[0]["live_ask"]["validated"]
        await s.set_meeting_mute(True)
        await server.ws.send_json(server.trace[-1])
        await until(lambda: s._last_seq == server.trace[-1]["seq"])
        assert len(server.sent("response.create")) == 1


@pytest.mark.asyncio
async def test_hosted_check_keeps_turn_and_reply_ids(monkeypatch):
    from fake_realtime import FakeProxy
    monkeypatch.delenv("PARLEY_LIVE_ASSISTS", raising=False)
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
        await proxy.agent_replies("Paris\nCONFIRMED")
        await until(lambda: proxy.live_rows and server.sent("conversation.item.create"))
        update = proxy.live_rows[0]["completion"]
        assert update["user_message_id"] == post["user_message_id"]
        assert update["answer"] == "Paris" and update["verdict"]["kind"] == "confirmed"
        assert not server.sent("response.create")


@pytest.mark.asyncio
async def test_addressed_meeting_grants_separately_held_result(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    proxy = FakeProxy()
    async with live_call(server, proxy, meeting="redacted") as call:
        s = call.session
        for e in server.trace[2:10]:
            await s._on_event(e)
        assert not server.sent("response.create")
        # Deepgram finishes just after the original 750 ms close deadline.
        await asyncio.sleep(.85)
        s.assist.stt.segments[0] = Transcript("redacted, check that.", True, .9, start=0, duration=.8)
        s.assist.stt.final_received.set()
        await until(lambda: server.sent("response.create"))
        await s._on_event(server.trace[10])
        await s._on_event(server.trace[14])
        await until(lambda: proxy.posts)
        assert proxy.posts[0]["live_ask"]["meeting"]
        assert proxy.posts[0]["text"].startswith(live_voice.MEETING_PREAMBLE)
        await proxy.agent_replies("Paris. PRIVATE: hotel")
        await until(lambda: len(server.sent("conversation.item.create")) == 2)
        output = server.sent("conversation.item.create")[-1]["item"]
        assert json.loads(output["output"]) == {"reply": "Paris."}
        second = server.trace[-2]
        assert second["type"] == "sage.reply_held"
        await s._on_event(second)
        await until(lambda: len(server.sent("response.create")) == 2)
        grants = server.sent("response.create")
        assert [e["sage"]["held_id"] for e in grants] == [server.trace[8]["held_id"], second["held_id"]]
        assert len({e["event_id"] for e in grants}) == 2


@pytest.mark.asyncio
async def test_meeting_waits_for_measured_barge(monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/granted_call.realtime.jsonl")
    async with live_call(server, meeting="redacted") as call:
        s = call.session
        call.track.feed(bytes(960))
        for i, ms in enumerate([80, 600]):
            uid = f"u{i}"
            await s._on_event(dict(type="input_audio_buffer.speech_started", item_id=uid))
            assert call.track.queued_frames()
            await s._on_event(dict(server.trace[4], n=i+1, seq=5+i, utterance_id=uid, voice_ms=ms))
        assert not call.track.queued_frames()
        assert len(call.of("live-interrupted")) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("meeting", [None, "redacted"])
@pytest.mark.parametrize("spoken,action,answer", [
    ("I don't have access to your calendar, so I can't tell you what's scheduled for Friday afternoon.", "decline", None),
    ("I'm not sure", "decline", None),
    ("You have a review at three.", "check", "You have a call at 3 pm. PRIVATE: With Pat."),
    ("No event is scheduled for Friday afternoon in your calendar.", "check", "You have a call at 3 pm."),
    ("No event is scheduled for Friday afternoon in your calendar.", "check", "PRIVATE: Call with Pat at 3 pm."),
    ("Paris.", "ignore", None),
    ("Let me check.", "promise", None),
])
async def test_reply_handover(monkeypatch, meeting, spoken, action, answer):
    question = "What's on the calendar for Friday afternoon?"
    if action == "ignore":
        question = "Capital of France?"
    decisions, prompts, comparisons, completions = [], [], [], []
    monkeypatch.setenv("PARLEY_OWNER_LABEL", "redacted")

    class Agent:
        async def ask(self, text, timeout, live_ask):
            prompts.append(text)
            live_ask["user_message_id"] = "user"
            return AgentReply(True, answer)

        async def append_spoken(self, row):
            completions.append(row["completion"])

    async def relay(request):
        body = await request.json()
        schema = body["response_format"]["json_schema"]
        assert body["reasoning_effort"] == "none"
        data = json.loads(body["messages"][-1]["content"])
        result, correction = "delegate", ""
        if schema["name"] == "reply":
            assert "decline" in schema["schema"]["properties"]["action"]["enum"]
            assert question.rstrip("?") in data["question"]
            prompt = body["messages"][0]["content"]
            assert "No event is scheduled for Friday afternoon in your calendar.' -> check" in prompt
            assert "'Paris.' -> ignore" in prompt
            decisions.append(data["spoken"])
            result = action
        elif schema["name"] == "compare":
            comparisons.append(data["independent"])
            result, correction = "corrected", "You have a call at 3 pm."
        content = json.dumps(dict(action=result, correction=correction))
        return web.json_response(dict(choices=[dict(message=dict(content=content))]))

    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    server = server_for(ROOT / "traces/promise_retry.realtime.jsonl")
    if meeting:
        server.trace[1]["session"]["sage"]["speak"] = "never"
    async with serve(lambda app: app.router.add_post("/v1/llm/chat/completions", relay)) as url:
        monkeypatch.setenv("PARLEY_PLATFORM_URL", url)
        monkeypatch.setenv("PARLEY_PLATFORM_TOKEN", "test")
        async with live_call(server, meeting=meeting) as call:
            s = call.session
            s.agent = Agent()
            for e in server.trace[2:6]:
                await s._on_event(e)
            s.assist.line("utt_1", "Hey, redacted. " + question if meeting else question, 0, True)
            reply = dict(server.trace[16], text=spoken)
            await s._on_event(reply)
            await until(lambda: not s.assist.tasks)
            assert decisions == [spoken]
            if action == "ignore":
                assert not prompts and not comparisons
                assert not server.sent("sage.inject") and not server.sent("sage.handover")
                return
            if action == "check":
                await until(lambda: server.sent("sage.inject"))
                cmd, = server.sent("sage.inject")
                prompt, = prompts
                assert spoken not in prompt and question.rstrip("?") in prompt
                assert prompt.startswith(live_voice.MEETING_PREAMBLE) == bool(meeting)
                completion, = completions
                assert completion["answer"] == answer and completion["kind"] == "check"
                assert bool(completion.get("meeting")) == bool(meeting)
                private = meeting and answer.startswith("PRIVATE:")
                public = answer.split(" PRIVATE:")[0] if meeting else answer
                assert comparisons == ([] if private else [public])
                expected = "You have a call at 3 pm."
                if private:
                    expected = "I've put the details on redacted's screen."
                assert cmd["content"] == ("Actually, " if meeting else "") + expected
                assert 0 < cmd["expires_ms"] <= 12000 and cmd["utterance_id"] == "utt_1"
                assert not server.sent("sage.handover")
                return
            await until(lambda: server.sent("sage.handover"))
            cmd, = server.sent("sage.handover")
            assert cmd["unless_replied_after"] == reply["reply_id"]
            assert question.rstrip("?") in cmd["query"]
            assert "unless_replied" not in cmd

            # A native delegation wins the race. A repeated reply must not start more work.
            covered = dict(server.trace[22], id=cmd["event_id"], status="covered", reason="model_delegated")
            await s._on_event(covered)
            await s.assist.event(reply)
            await until(lambda: not s.assist.tasks)
            assert decisions == [spoken]
            assert server.sent("sage.handover") == [cmd]
