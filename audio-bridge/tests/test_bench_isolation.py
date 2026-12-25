"""The saved-call bench's isolation and hand-over summary, without Sage or sage_bench."""
import asyncio
import socket
import sys
from contextlib import ExitStack
from pathlib import Path

import aiohttp
import pytest
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bench import handover, isolation
from bench.stub_proxy import StubProxy, rows
from live_recording import LiveRecorder


def destinations():
    d = isolation.Destinations()
    d.allow("ws://127.0.0.1:18080/v1/realtime")
    d.allow("http://127.0.0.1:8645/v1/llm")
    return d


def test_verdicts():
    d = destinations()
    assert d.verdict("127.0.0.1", 18080) == "allow"
    assert d.verdict("127.0.0.1", 8645) == "allow"
    assert d.verdict("api.deepgram.com", 443) == "allow"
    assert d.verdict("127.0.0.1", 3001) != "allow"
    assert d.verdict("localhost", 3001) != "allow"
    assert d.verdict("192.0.2.7", 3001) != "allow"      # the live proxy on any host
    assert d.verdict("::1", 3000) != "allow"             # unlisted loopback port
    assert d.verdict("localhost", 18080) == "allow"


def test_allow_refuses_live_proxy_and_bad_urls():
    d = isolation.Destinations()
    with pytest.raises(isolation.IsolationError):
        d.allow("http://127.0.0.1:3001")
    with pytest.raises(isolation.IsolationError):
        d.allow("")
    with pytest.raises(isolation.IsolationError):
        d.allow("ftp://127.0.0.1")


def test_check_logs_and_raises():
    d = destinations()
    d.check("127.0.0.1", 18080, "create_connection")
    with pytest.raises(isolation.IsolationError):
        d.check("127.0.0.1", 3001, "sock_connect")
    assert [e["verdict"] == "allow" for e in d.log] == [True, False]
    assert {(s["port"], s["count"]) for s in d.summary()} == {(18080, 1), (3001, 1)}


def test_proxy_base_must_be_the_stub():
    d = destinations()
    d.allow("http://127.0.0.1:40123")
    isolation.check_proxy_base("http://127.0.0.1:40123", "http://127.0.0.1:40123/", d)
    for base in (None, "", "http://127.0.0.1:3001", "http://127.0.0.1:40124"):
        with pytest.raises(isolation.IsolationError):
            isolation.check_proxy_base(base, "http://127.0.0.1:40123", d)
    # The stub itself on a port the guard would refuse is not isolation either.
    with pytest.raises(isolation.IsolationError):
        isolation.check_proxy_base("http://127.0.0.1:40125", "http://127.0.0.1:40125", d)


async def test_guard_refuses_before_connecting_and_probe_proves_it():
    d = destinations()
    with pytest.raises(isolation.IsolationError, match="not installed"):
        await isolation.probe_refused(d)     # no guard: refused without probing at all
    assert d.log == []
    with ExitStack() as stack:
        isolation.install(stack, isolation.Destinations())   # another guard is not this one
        with pytest.raises(isolation.IsolationError, match="not installed"):
            await isolation.probe_refused(d)
    d = destinations()
    hits = []
    server = await asyncio.start_server(lambda r, w: hits.append(1) or w.close(), "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        with ExitStack() as stack:
            isolation.install(stack, d)
            await isolation.probe_refused(d)
            assert d.log[-1]["probe"] and d.log[-1]["port"] == 3001
            with pytest.raises(isolation.IsolationError):           # aiohttp (sock_connect path)
                async with aiohttp.ClientSession() as http:
                    await http.get(f"http://127.0.0.1:{port}/")
            with pytest.raises(isolation.IsolationError):           # create_connection path
                await asyncio.open_connection("127.0.0.1", port)
            d.allow(f"http://127.0.0.1:{port}")
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
        await asyncio.sleep(0.05)
        assert len(hits) == 1      # only the allowed connect reached the server
    finally:
        server.close()
        await server.wait_closed()


async def test_verify_fails_closed():
    d = destinations()
    d.allow("http://127.0.0.1:40123")

    async def yes():
        return True

    async def no():
        return False

    with pytest.raises(isolation.IsolationError):   # guard not installed
        await isolation.verify("http://127.0.0.1:40123", "http://127.0.0.1:40123", d, yes)
    with ExitStack() as stack:
        isolation.install(stack, d)
        await isolation.verify("http://127.0.0.1:40123", "http://127.0.0.1:40123", d, yes)
        with pytest.raises(isolation.IsolationError):
            await isolation.verify("http://127.0.0.1:40123", "http://127.0.0.1:40123", d, no)
        with pytest.raises(isolation.IsolationError):
            await isolation.verify("http://127.0.0.1:3001", "http://127.0.0.1:40123", d, yes)


async def test_stub_records_a_real_text_capture():
    stub = StubProxy()
    app = web.Application()
    stub.attach(app)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    base = f"http://127.0.0.1:{runner.addresses[0][1]}"
    try:
        async with aiohttp.ClientSession() as http:
            assert await stub.ok(http, base)
        rec = LiveRecorder(base, "bench", text_only=True)
        rec.begin()
        rec.add_line(role="user", item_id="item_1", text="What is the capital of Italy?")
        rec.add_line(role="assistant", item_id="item_2", text="The meeting starts at noon.",
                     live_ask=dict(call_id="call_1"))
        await rec.close("call ended")
        assert await stub.wait_stopped(1)
    finally:
        await runner.cleanup()
    paths = [r["path"].split("/")[-1] for r in stub.requests]
    assert paths[0] == "captures" and paths[1] == "activate" and paths[-1] == "stop"
    lines = [r for r in rows(stub.requests) if r["kind"] == "capture_line"]
    assert [(l["role"], l["call_id"]) for l in lines] == [("user", None), ("assistant", "call_1")]


def test_rows_flatten_chat_writes():
    reqs = [dict(t=1, path="/api/parley/messages", body=dict(text="ask", origin="live_ask", user_message_id="u1",
                                                              live_ask=dict(call_id="c1", request="Italy?"))),
            dict(t=2, path="/api/parley/sessions/bench/live-rows",
                 body=dict(rows=[dict(completion=dict(call_id="c1", answer="Rome is the capital."))])),
            dict(t=3, path="/api/parley/captures/cap_1/live-notes", body=dict(counters={}))]
    out = rows(reqs)
    assert [r["kind"] for r in out] == ["message", "completion"]
    assert out[1]["text"] == "Rome is the capital."


def trace(*extra):
    return [dict(type="submitted", t=1.0, utterance_id="utt_6", text="And what is the capital of Italy?"),
            dict(type="call", t=3.0, call_id="c1", query="What is the capital of Italy?", utterance_id="utt_6"),
            dict(type="delegation_end", t=4.0, call_id="c1"), *extra]


def done(rid, t, text, reason="completed", call_id=None):
    source = dict(kind="result", call_id=call_id) if call_id else dict(kind="model")
    return dict(type="sage.reply.done", t=t, reply_id=rid, utterance_id="utt_6", text=text, reason=reason, source=source)


ANSWER = "The meeting starts at noon."
CHAT = [dict(kind="completion", call_id="c1", text=ANSWER)]


def classify(text, question):
    return "promise" if text.startswith("Let me") else "answer"


def result(played, to_spoken=1.2):
    return dict(reply_completeness={rid: dict(played_seconds=s, generated_seconds=s or 1) for rid, s in played.items()},
                handover_to_spoken=dict(c1=to_spoken))


def test_spoken_once_after_a_promise():
    s = handover.summarize(trace(done("item_9", 2.0, "Let me check."), done("item_15", 5.0, ANSWER, call_id="c1")),
                           result(dict(item_9=1.0, item_15=2.0)), CHAT, ANSWER, classify)
    h = s["handovers"][0]
    assert (s["count"], h["outcome"], h["answer_to_speech_s"], h["answer_reached_chat_once"]) == (1, "spoken once", 1.2, True)
    assert h["asked"] == "What is the capital of Italy?" and h["utterance"].startswith("And what")


def test_doubled_when_the_model_also_answered():
    s = handover.summarize(trace(done("item_15", 5.0, ANSWER, call_id="c1"), done("item_16", 7.5, "Rome")),
                           result(dict(item_15=2.0, item_16=0.5)), CHAT, ANSWER, classify)
    assert s["handovers"][0]["outcome"] == "voice repeated the answer"
    s = handover.summarize(trace(done("item_15", 5.0, ANSWER, call_id="c1"), done("item_16", 7.0, ANSWER, call_id="c1")),
                           result(dict(item_15=2.0, item_16=2.0)), CHAT + CHAT, ANSWER, classify)
    h = s["handovers"][0]
    assert h["outcome"] == "spoken more than once" and not h["answer_reached_chat_once"]
    assert handover.failures(s) == ["hand-over c1 spoken more than once", "hand-over c1: full answer in 2 chat rows"]


def test_cut_lost_pending():
    cut = handover.summarize(trace(done("item_15", 5.0, ANSWER[:5], reason="interrupted", call_id="c1")),
                             result(dict(item_15=0.4)), CHAT, ANSWER, classify)
    assert cut["handovers"][0]["outcome"] == "cut"
    lost = handover.summarize(trace(dict(type="sage.command", t=6.0, id="h1", status="expired", utterance_id="utt_6")),
                                 result({}, None), CHAT, ANSWER, classify)
    assert lost["handovers"][0]["outcome"] == "lost"
    assert handover.summarize(trace(), result({}, None), [], ANSWER, classify)["handovers"][0]["outcome"] == "lost"
    pending = trace()[:2]
    assert handover.summarize(pending, result({}, None), [], ANSWER, classify)["handovers"][0]["outcome"] == "pending"


def test_decided_but_never_asked():
    t = [dict(type="submitted", t=1.0, utterance_id="utt_2", text="Capital of France?"),
         dict(type="decision", t=2.0, utterance_id="utt_2", decision="delegate", reason="supervisor", query="France?"),
         dict(type="sage.command", t=2.5, id="h1", status="covered", utterance_id="utt_2")]
    s = handover.summarize(t, result({}), [], ANSWER, classify)
    assert s["count"] == 0
    assert s["decided_not_asked"][0]["commands"][0]["status"] == "covered"


def test_doubled_by_a_reply_to_an_unsaid_turn():
    echo = dict(done("item_16", 4.5, "The capital of Italy is Rome."), utterance_id="utt_16")
    t = trace(dict(type="decision", t=2.0, utterance_id="utt_6", decision="delegate", query="Italy?"),
              dict(type="assist.dropped", t=4.6, utterance_id="utt_16", reason="self_speech"),
              echo, done("item_19", 6.0, ANSWER, call_id="c1"))
    s = handover.summarize(t, result(dict(item_16=1.5, item_19=2.0)), CHAT, ANSWER, classify)
    h = s["handovers"][0]
    assert h["outcome"] == "voice repeated the answer" and h["unsaid_turn_replies"][0]["dropped"] == "self_speech"
    assert h["result_says_answer"]
    # The same reply, unplayed, doubles nothing.
    s = handover.summarize(t, result(dict(item_16=0, item_19=2.0)), CHAT, ANSWER, classify)
    assert s["handovers"][0]["outcome"] == "spoken once"


def agreed(cid="c1", t=6.0):
    return dict(type="decision", t=t, utterance_id="utt_6", decision="confirmed", reason="backend_agrees", call_id=cid)


def test_withheld_after_a_model_reply_is_not_doubled_nor_expired():
    # The voice answered; the backend agreed, Sage withheld the result and cancelled the command.
    t = trace(done("item_9", 2.0, "Rome"), agreed(),
              dict(type="sage.command", t=6.1, id="h1", status="cancelled", call_id="c1"))
    s = handover.summarize(t, result(dict(item_9=0.5)), CHAT, ANSWER, classify)
    h = s["handovers"][0]
    assert h["outcome"] == "withheld (voice agreed)" and h["withheld"][0]["reason"] == "backend_agrees"
    assert handover.failures(s) == [] and s["outcomes"] == {"withheld (voice agreed)": 1}
    # No completion row at all is fine for a withheld result, two are not.
    assert handover.failures(handover.summarize(t, result(dict(item_9=0.5)), [], ANSWER, classify)) == []
    assert handover.failures(handover.summarize(t, result(dict(item_9=0.5)), CHAT + CHAT, ANSWER, classify)) == [
        "hand-over c1: full answer in 2 chat rows"]


def test_confirmation_for_another_call_does_not_withhold_this_one():
    s = handover.summarize(trace(agreed("c2")), result({}, None), CHAT, ANSWER, classify)
    assert s["handovers"][0]["outcome"] == "lost"


def test_a_model_reply_before_a_spoken_result_is_not_a_double():
    # A clarifying/early model reply, then the result spoken once.
    s = handover.summarize(trace(done("item_9", 2.0, "Rome"), done("item_15", 8.0, ANSWER, call_id="c1")),
                           result(dict(item_9=0.5, item_15=2.0)), CHAT, ANSWER, classify)
    assert s["handovers"][0]["outcome"] == "spoken once" and handover.failures(s) == []


def test_spoken_result_needs_exactly_one_chat_row():
    t = trace(done("item_15", 5.0, ANSWER, call_id="c1"))
    assert handover.failures(handover.summarize(t, result(dict(item_15=2.0)), [], ANSWER, classify)) == [
        "hand-over c1: full answer in 0 chat rows"]


def test_pending_cut_and_lost_are_failures():
    cut = handover.summarize(trace(done("item_15", 5.0, ANSWER[:5], reason="interrupted", call_id="c1")),
                             result(dict(item_15=0.4)), CHAT, ANSWER, classify)
    assert handover.failures(cut)[0] == "hand-over c1 cut"
    assert handover.failures(handover.summarize(trace()[:2], result({}, None), CHAT, ANSWER, classify))[0] == "hand-over c1 pending"
    assert handover.failures(handover.summarize(trace(), result({}, None), CHAT, ANSWER, classify))[0] == "hand-over c1 lost"


def test_scripted_answer_is_chosen_per_request():
    agent = dict(answer="x", answers=[dict(match="Italy", answer=ANSWER)])
    assert handover.answer_for(agent, "What is the capital of Italy?") == ANSWER
    assert handover.answer_for(agent, "other") == "x"
    s = handover.summarize(trace(done("item_15", 5.0, ANSWER, call_id="c1")), result(dict(item_15=2.0)), CHAT, "", classify,
                           agent=agent)
    assert s["handovers"][0]["completions_with_full_answer"] == 1 and handover.failures(s) == []


def cancel_sent(cid="c1", t=5.0):
    return dict(type="command_sent", t=t, sent=True, command=dict(type="sage.cancel", event_id="x", target=cid))


def decision(kind, t, cid="c1", reason="supervisor", uid="utt_12"):
    # A withdrawal belongs to the utterance that withdrew the call, not the one that asked it.
    return dict(type="decision", t=t, utterance_id=uid, decision=kind, reason=reason, query="q", call_id=cid)


def test_a_call_the_bridge_withdrew_is_cancelled_not_lost():
    for evidence in ([decision("cancel", 3.5), cancel_sent(t=3.5)],    # cancel decision + sage.cancel
                     [decision("cancel", 3.5)],                        # the decision alone
                     [cancel_sent(t=3.5)],                             # the command alone
                     [decision("steer", 3.5), decision("delegate", 3.5, reason="steer_restart")]):
        s = handover.summarize(trace(*evidence), result({}, None), CHAT, ANSWER, classify)
        h = s["handovers"][0]
        assert (h["outcome"], h["cancelled_t"]) == ("cancelled", 3.5), evidence
        assert handover.failures(s) == []
        # The withdrawn answer need not reach the chat, but never twice.
        assert handover.failures(handover.summarize(trace(*evidence), result({}, None), [], ANSWER, classify)) == []
        assert handover.failures(handover.summarize(trace(*evidence), result({}, None), CHAT + CHAT, ANSWER, classify)) == [
            "hand-over c1: full answer in 2 chat rows"]


def test_a_withdrawn_call_whose_result_played_fails():
    for played in (2.0, 0.4):  # played whole, or cut
        s = handover.summarize(trace(decision("cancel", 3.5), done("item_15", 5.0, ANSWER, call_id="c1")),
                               result(dict(item_15=played)), CHAT, ANSWER, classify)
        assert s["handovers"][0]["outcome"] == "spoken after cancel"
        assert handover.failures(s) == ["hand-over c1 spoken after cancel"]


def test_withdrawal_evidence_must_name_this_call():
    other = [decision("cancel", 3.5, cid="c2"), cancel_sent("c2"),
             decision("steer", 3.5, cid="c2"), decision("delegate", 3.5, cid="c2", reason="steer_restart"),
             # A steer alone (no restart: the call finished first) withdraws nothing.
             decision("steer", 3.6)]
    s = handover.summarize(trace(*other), result({}, None), CHAT, ANSWER, classify)
    assert s["handovers"][0]["outcome"] == "lost"
    # The withheld path also cancels the call: that stays withheld.
    t = trace(done("item_9", 2.0, "Rome"), agreed(), cancel_sent(t=6.0))
    assert handover.summarize(t, result(dict(item_9=0.5)), CHAT, ANSWER, classify)["handovers"][0]["outcome"] == \
        "withheld (voice agreed)"


def test_a_steer_restart_is_one_cancelled_call_and_one_spoken_once():
    t = trace(decision("steer", 3.5), cancel_sent(t=3.5), decision("delegate", 3.5, reason="steer_restart"),
              dict(type="call", t=4.5, call_id="c2", query="Italy? On Sunday.", utterance_id="utt_12"),
              dict(type="submitted", t=3.0, utterance_id="utt_12", text="Actually, Sunday."),
              dict(type="delegation_end", t=6.0, call_id="c2"),
              dict(done("item_20", 8.0, ANSWER, call_id="c2"), utterance_id="utt_12"))
    chat = CHAT + [dict(kind="completion", call_id="c2", text=ANSWER)]
    s = handover.summarize(t, result(dict(item_20=2.0)), chat, ANSWER, classify)
    assert s["outcomes"] == {"cancelled": 1, "spoken once": 1} and handover.failures(s) == []
