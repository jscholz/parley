"""Whether a hand-over answer was spoken reaches its chat row (LIVE_VOICE.md §7).

The full answer is always the agent's written reply in the chat. For a call's
delegation the bridge writes ONE completion to the hand-over row, carrying the
answer and, when the server reports which reply spoke it, ``spoken`` (yes /
cut / no). Everything here is observed from outside the session: what the
fake server was sent, what the fake proxy received, what the client saw."""
import asyncio
import json

import pytest

import greeting
import live_session
from fake_realtime import FakeProxy
from test_live_voice import live_call, until
from test_sage2 import TRACES, server_for

pytestmark = pytest.mark.asyncio
ANSWER = "Dentist at nine."


def sage_server(monkeypatch, assists="server"):
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", assists)
    monkeypatch.delenv("PARLEY_PLATFORM_TOKEN", raising=False)
    server = server_for(TRACES[0])
    server.trace[1]["session"]["sage"]["assists"] = assists
    return server


class Seq:
    """Monotonic server seq per connection (the trace used seq 1-2)."""

    def __init__(self):
        self.n = 2

    def __call__(self):
        self.n += 1
        return self.n


async def ask(server, proxy, seq, call_id="c"):
    before = len(proxy.posts)
    await server.send("response.function_call_arguments.done", seq=seq(), name="ask_agent", call_id=call_id,
                      arguments=json.dumps({"request": "What is on tomorrow?"}),
                      sage=dict(origin="model", reply_id="r", utterance_id="u"))
    await until(lambda: len(proxy.posts) > before)


async def answered(server, proxy, outputs=1):
    await proxy.agent_replies(ANSWER)
    await until(lambda: len([e for e in server.sent("conversation.item.create")
                             if e["item"]["type"] == "function_call_output"]) >= outputs)


async def barrier(server, call, seq):
    """Everything sent before this has been handled (events are handled in order)."""
    n = len(call.of("live-idle-warning"))
    await server.send("sage.idle_warning", seq=seq(), seconds_left=60)
    await until(lambda: len(call.of("live-idle-warning")) > n)


def reply_done(seq, reason="completed", source=None, text=ANSWER, reply_id="r2"):
    event = dict(seq=seq(), reply_id=reply_id, utterance_id="u", text=text, last_seq=1, reason=reason)
    if reason == "interrupted":
        event.update(cause="barge_in", evidence={})
    elif reason == "cancelled":
        event.update(cause="response_cancel")
    if source is not None:
        event["source"] = source
    return event


def completions(proxy):
    return [row["completion"] for row in proxy.live_rows if "completion" in row]


async def hang_up(call):
    call.peer.closed = True
    call.task.cancel()
    await asyncio.gather(call.task, return_exceptions=True)


async def settled(proxy, n=1):
    await until(lambda: len(completions(proxy)) >= n)
    await asyncio.sleep(.05)  # and nothing more arrives
    return completions(proxy)


@pytest.mark.parametrize("assists", ["server", "client"])
async def test_a_completed_reply_marks_the_answer_spoken_in_one_completion(monkeypatch, assists):
    server, proxy, seq = sage_server(monkeypatch, assists), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="result", call_id="c")))
        rows = await settled(proxy)
        assert [(r.get("spoken"), r.get("answer")) for r in rows] == [("yes", ANSWER)]
        assert rows[0]["user_message_id"] == proxy.posts[0]["user_message_id"]
        await hang_up(call)
        await asyncio.sleep(.05)
        # Settled once: the audio bench's "full answer reached the chat once" (bench/handover.py).
        from bench.stub_proxy import rows
        chat = rows([dict(t=0, path="/api/parley/sessions/chat-1/live-rows", body=dict(rows=[row]))
                     for row in proxy.live_rows])
        assert sum(r["kind"] == "completion" and r["text"] == ANSWER for r in chat) == 1


async def test_an_older_server_without_reply_provenance_leaves_the_mark_absent(monkeypatch):
    """C2: a sage.2 server whose reply.done carries no structured source."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        for source in ("result", None):
            await server.send("sage.reply.done", **reply_done(seq, source=source))
        await barrier(server, call, seq)
        await hang_up(call)
        rows = await settled(proxy)
        assert [(("spoken" in r), r.get("answer")) for r in rows] == [(False, ANSWER)]


async def test_a_cut_reply_that_is_not_resumed_is_cut(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await server.send("sage.reply.done", **reply_done(seq, "interrupted", dict(kind="result", call_id="c"), "Dentist"))
        await barrier(server, call, seq)
        assert completions(proxy) == []
        await hang_up(call)
        rows = await settled(proxy)
        assert [(r.get("spoken"), r.get("answer")) for r in rows] == [("cut", ANSWER)]


async def test_a_reply_cancelled_before_any_audio_is_not_spoken(monkeypatch):
    """M4."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.reply.done", **reply_done(seq, "cancelled", dict(kind="result", call_id="c"), ""))
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Hm.", reply_id="r3"))
        await barrier(server, call, seq)
        await hang_up(call)
        assert [r.get("spoken") for r in await settled(proxy)] == ["no"]


async def test_hanging_up_mid_speech_is_cut(monkeypatch):
    """H3: audio of the result reply went out, no reply.done before hang-up."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Hm.", reply_id="r3"))
        await barrier(server, call, seq)
        await hang_up(call)
        assert [r.get("spoken") for r in await settled(proxy)] == ["cut"]


async def test_an_answer_never_spoken_before_hang_up_says_so(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Hm.", reply_id="r3"))
        await barrier(server, call, seq)
        await hang_up(call)
        rows = await settled(proxy)
        assert [(r.get("spoken"), r.get("answer")) for r in rows] == [("no", ANSWER)]


async def test_hanging_up_while_the_agent_works_marks_the_row_unspoken(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Sure.", reply_id="r0"))
        await ask(server, proxy, seq)
        await hang_up(call)
        rows = await settled(proxy)
        assert rows[0]["spoken"] == "no" and "answer" not in rows[0]
        assert rows[0]["user_message_id"] == proxy.posts[0]["user_message_id"]


async def test_an_answer_resent_after_a_reconnect_is_spoken_by_its_inject(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await server.drop()
        await until(lambda: call.states().count("ready") == 2)
        seq.n = 2
        await proxy.agent_replies(ANSWER)
        # The call's opening line (greeting.py) is an inject too; this is the answer's.
        answers = lambda: [e for e in server.sent("sage.inject") if e["query"] != greeting.QUERY]
        await until(answers)
        inject = answers()[-1]
        # The old connection's call id means nothing now.
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="result", call_id="c"), reply_id="r9"))
        await barrier(server, call, seq)
        assert completions(proxy) == []
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="inject", command_id=inject["event_id"])))
        assert [r.get("spoken") for r in await settled(proxy)] == ["yes"]


async def test_an_answer_that_lands_during_the_reconnect_handshake_is_still_followed(monkeypatch):
    """H2: the agent answers while the new connection has not said hello."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    server.created_delay = .3
    async with live_call(server, proxy) as call:
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Sure.", reply_id="r0"))
        await ask(server, proxy, seq)
        await server.drop()
        await until(lambda: "reconnecting" in call.states() or len(server.connections) == 2)
        await proxy.agent_replies(ANSWER)          # lands before the new hello
        await until(lambda: call.states().count("ready") == 2)
        await until(lambda: server.sent("sage.inject"))
        await hang_up(call)
        assert [r.get("spoken") for r in await settled(proxy)] == ["no"]


async def test_a_fast_reply_to_an_inject_is_not_missed(monkeypatch):
    """M3: the reply.done is handled while the inject is still being sent."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        s = call.session
        await ask(server, proxy, seq)
        await server.drop()
        await until(lambda: call.states().count("ready") == 2)
        send = s.send_provider

        async def racing(event):
            ok = await send(event)
            if event.get("type") == "sage.inject":
                await s.on_provider_event(dict(type="sage.reply.done", seq=50, **{
                    k: v for k, v in reply_done(Seq(), source=dict(kind="inject", command_id=event["event_id"])).items()
                    if k != "seq"}))
            return ok

        monkeypatch.setattr(s, "send_provider", racing)
        await proxy.agent_replies(ANSWER)
        assert [r.get("spoken") for r in await settled(proxy)] == ["yes"]


async def test_odd_reply_sources_never_drop_the_call(monkeypatch):
    """H4: whatever shape source takes, the connection survives and nothing is marked."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    shapes = ["result", 3, None, [], {}, {"kind": "result"}, {"kind": "result", "call_id": ["c"]},
              {"kind": "result", "call_id": {"x": 1}}, {"kind": "inject", "command_id": ["x"]},
              {"kind": ["result"], "call_id": "c"}, {"kind": {}, "command_id": "x"}, {"kind": "inject"}]
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        for i, source in enumerate(shapes):
            event = reply_done(seq, source=source, reply_id=f"odd{i}")
            if source is None:
                event.pop("source", None)
            await server.send("sage.reply.done", **event)
        await barrier(server, call, seq)
        assert len(server.connections) == 1 and "reconnecting" not in call.states()
        assert completions(proxy) == []


async def test_a_meeting_hand_over_is_not_marked(monkeypatch):
    """M6: a meeting folds the written answer into the hand-over row; no spoken mark there."""
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    server, proxy, seq = server_for(TRACES[0]), FakeProxy(), Seq()
    server.trace[1]["session"]["sage"].update(assists="server", speak="when_addressed")
    async with live_call(server, proxy, meeting="Atlas") as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="model"), text="Hm.", reply_id="r3"))
        await until(lambda: completions(proxy))
        await hang_up(call)
        rows = await settled(proxy)
        assert all("spoken" not in r for r in rows) and rows[0]["answer"]


async def test_a_check_is_not_tracked(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await server.send("response.function_call_arguments.done", seq=seq(), name="ask_agent", call_id="c",
                          arguments=json.dumps({"request": 'Capital? The voice model has already answered the person: "Paris." Write two lines'}),
                          sage=dict(origin="model", reply_id="r", utterance_id="u"))
        await until(lambda: proxy.posts)
        await proxy.agent_replies("Paris\nCONFIRMED")
        await until(lambda: completions(proxy))
        await hang_up(call)
        rows = await settled(proxy)
        assert [r.get("verdict", {}).get("kind") for r in rows] == ["confirmed"]
        assert all("spoken" not in r for r in rows)


async def test_completion_writes_for_one_hand_over_arrive_in_order(monkeypatch):
    """H1: a slow first write cannot land after (and overwrite) a later one."""
    import live_sinks

    order = []

    class Agent:
        async def append_spoken(self, row):
            update = row["completion"]
            if update.get("answer") == "first":
                await asyncio.sleep(.1)
            order.append(update["answer"])

    closing = live_sinks.ClosingTasks()
    sinks = live_sinks.Sinks(True, closing, Agent(), None, live_sinks.LiveDump("p", enabled=False))
    meta = dict(version=1, kind="delegate", user_message_id="umsg_1")
    sinks.completion(meta, "first")
    sinks.completion(meta, "second", spoken="yes")
    await closing.drain()
    assert order == ["first", "second"]


def delegations(call):
    return [e["state"] for e in call.of("live-delegation")]


@pytest.mark.parametrize("assists", ["server", "client"])
async def test_the_client_hears_answering_once_before_the_result_reply_audio(monkeypatch, assists):
    """The chime cue: ``answering`` when a unit admits the hand-over's result
    into a reply — after the agent finished, before that reply's audio, and
    only once however many replies carry it. For a client that plays its
    own cues (callCues: output, the web)."""
    server, proxy, seq = sage_server(monkeypatch, assists), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        await ask(server, proxy, seq)
        await answered(server, proxy)
        assert delegations(call) == ["started", "finished"]
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        assert call.track._frame_queue.empty()  # noqa: SLF001 — no audio of the answer yet
        await server.reply_audio(bytes(9600), response_id="resp_r2", item_id="r2")
        await until(lambda: not call.track._frame_queue.empty())  # noqa: SLF001
        # Cut, then said again by a later reply: still one cue.
        await server.send("sage.unit", seq=seq(), input_seq=2, n=2, reply_id="r4", utterance_id="u",
                          action="speak", text="Dentist", admitted=[dict(kind="result", id="c")])
        await barrier(server, call, seq)
        assert delegations(call) == ["started", "finished", "answering"]


async def test_no_answering_for_a_result_the_call_does_not_track(monkeypatch):
    """A result id the call never asked for (or a model reply) is no cue."""
    server, proxy, seq = sage_server(monkeypatch), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r2", utterance_id="u",
                          action="speak", text="Hi", admitted=[dict(kind="result", id="other")])
        await barrier(server, call, seq)
        assert delegations(call) == []
