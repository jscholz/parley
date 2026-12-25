"""With Assist, the bridge hands over the WHOLE answer and the library decides how
much of it is said (sage_assist "How much of an answer is spoken"). The chat row
keeps the whole answer; when only its first part was said, the row also records
that part (``spoken_part``) and ``truncated``. Paths without Assist still cut."""
import json
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import live_assist  # noqa: E402
import live_session
import live_voice
from agent_turn import AgentReply
from fake_realtime import FakeProxy
from live_context import LiveConfig
from test_handover_spoken import Seq, ask, reply_done, sage_server, settled
from test_live_voice import live_call, until

pytestmark = pytest.mark.asyncio

# Over 700 characters and 90 words, as markdown, closing with a question that sits
# past the old 700-character cut: if Assist says it, Assist was given the whole answer.
SENTENCES = [f"Item {i} on the list is a meeting that was moved to a later slot today." for i in range(1, 16)]
QUESTION = "Shall I move the rest as well?"
LONG = "## Today\n\n" + "\n".join(f"- **{s}**" for s in SENTENCES) + "\n\n" + QUESTION


def outputs(server):
    return [json.loads(e["item"]["output"]) for e in server.sent("conversation.item.create")
            if e["item"]["type"] == "function_call_output"]


async def delivered(server, proxy, text):
    await proxy.agent_replies(text)
    await until(lambda: outputs(server))
    return outputs(server)[-1]["reply"]


async def test_a_long_answer_reaches_assist_whole_and_the_row_records_what_was_said(monkeypatch):
    assert len(live_voice.plain_text(LONG)) > live_voice.MAX_SPOKEN_RESULT_CHARS
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        assert call.session.link.assist.truncated_note == live_assist.TRUNCATED_NOTE == "The rest is in the chat."
        await ask(server, proxy, seq)
        said = await delivered(server, proxy, LONG)
        assert said.endswith(f"{live_assist.TRUNCATED_NOTE} {QUESTION}"), said
        assert said.startswith("Today. Item 1 on the list") and "**" not in said and "…" not in said
        assert len(said.split()) <= 90
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="result", call_id="c"), text=said))
        row, = await settled(proxy)
        assert row["answer"] == LONG and row["spoken"] == "yes"
        assert row["spoken_part"] == said and row["truncated"] is True


async def test_an_answer_said_whole_adds_nothing_to_the_row(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await ask(server, proxy, seq)
        said = await delivered(server, proxy, "Dentist at **nine**.")
        assert said == "Dentist at nine."
        await server.send("sage.reply.done", **reply_done(seq, source=dict(kind="result", call_id="c"), text=said))
        row, = await settled(proxy)
        assert row["answer"] == "Dentist at **nine**." and row["spoken"] == "yes"
        assert "spoken_part" not in row and "truncated" not in row


async def test_word_budgets_come_from_the_config_and_zero_says_the_whole_answer(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, spoken_words=0) as call:
        assert call.session.link.assist.spoken_words == 0
        await ask(server, proxy, seq)
        said = await delivered(server, proxy, LONG)
        assert said == live_voice.plain_text(LONG)


def test_word_budgets_are_library_defaults_unless_set():
    assert live_assist.shaping_options(LiveConfig()) == dict(truncated_note="The rest is in the chat.")
    cfg = LiveConfig.from_env({"PARLEY_LIVE_SPOKEN_WORDS": "60", "PARLEY_LIVE_LONG_SPOKEN_WORDS": "0"})
    assert live_assist.shaping_options(cfg) == dict(truncated_note="The rest is in the chat.",
                                                    spoken_words=60, long_spoken_words=0)
    for bad in ("", "x", "-1"):
        assert LiveConfig.from_env({"PARLEY_LIVE_SPOKEN_WORDS": bad}).spoken_words is None


def test_public_result_is_plain_and_not_cut():
    out = live_assist.public_result(LONG, user_name="Sam")
    assert out == live_voice.plain_text(LONG) and out.endswith(QUESTION)
    assert len(out) > live_voice.MAX_SPOKEN_RESULT_CHARS


def link_with(shaped):
    link = live_assist.BridgeLink.__new__(live_assist.BridgeLink)
    link.port = SimpleNamespace(shaped=lambda meta, answer: shaped.append((dict(meta), answer)))
    link.answers = {}
    return link


def test_assist_result_marks_the_row_of_its_own_call_only_when_truncated():
    shaped = []
    link = link_with(shaped)
    first, second = dict(user_message_id="m1", call_id="c1"), dict(user_message_id="m2", call_id="c2")
    link.answers = {"c1": (first, "Whole one."), "c2": (second, "Whole two.")}
    link.log(dict(type="assist.result", call_id="c2", utterance_id="u", spoken="Part. The rest is in the chat.",
                  remainder="More.", truncated=True))
    link.log(dict(type="assist.result", call_id="c1", utterance_id="u", spoken="Whole one.", remainder="",
                  truncated=False))
    assert shaped == [(dict(second, spoken_part="Part. The rest is in the chat.", truncated=True), "Whole two.")]
    assert "spoken_part" not in first and link.answers == {}
    # An unknown call (a check, or an entry already dropped) changes nothing.
    link.log(dict(type="assist.result", call_id="other", spoken="x", remainder="y", truncated=True))
    assert len(shaped) == 1


async def test_a_withheld_answer_does_not_pile_up():
    link = link_with([])
    link.calls, link.requests = {}, {}
    link.port = SimpleNamespace(scope=lambda: {}, shaped=None)

    async def dispatch(query, meta):
        return "answer"

    link.dispatch = dispatch
    for n in range(live_assist.MAX_PENDING_RESULTS + 5):
        await link.ask(SimpleNamespace(call_id=f"c{n}", utterance_id="u", query="q"))
    assert len(link.answers) == live_assist.MAX_PENDING_RESULTS and "c0" not in link.answers


def test_an_untracked_hand_over_row_is_written_again_and_a_waiting_one_is_not():
    session = live_session.VoiceSession.__new__(live_session.VoiceSession)
    session.config = SimpleNamespace(meeting="Atlas")
    writes = []
    session.sinks = SimpleNamespace(completion=lambda meta, answer: writes.append((meta, answer)))
    waiting = dict(user_message_id="m1", call_id="c1", kind="delegate", spoken_part="A.", truncated=True)
    session._unsaid = {"m1": {"meta": waiting}}
    session._assist_shaped(waiting, "A. B.")
    assert writes == []
    meeting = dict(user_message_id="m2", call_id="c2", kind="delegate", meeting=True, spoken_part="A.", truncated=True)
    session._assist_shaped(meeting, "A. B.")
    assert writes == [(meeting, "A. B.")]


def test_paths_without_assist_still_cut():
    long = "This is a sentence. " * 60
    out = live_session.spoken_tool_output(AgentReply(True, text=long))["reply"]
    assert len(out) <= live_voice.MAX_SPOKEN_RESULT_CHARS and out.endswith("…")

