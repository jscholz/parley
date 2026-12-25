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
    cfg = LiveConfig.from_env({"PARLEY_LIVE_SPOKEN_WORDS": "60", "PARLEY_LIVE_LONG_SPOKEN_WORDS": "0",
                               "PARLEY_LIVE_LONG_PARTS": "3"})
    assert live_assist.shaping_options(cfg) == dict(truncated_note="The rest is in the chat.",
                                                    spoken_words=60, long_spoken_words=0, long_parts=3)
    for bad in ("", "x", "-1"):
        assert LiveConfig.from_env({"PARLEY_LIVE_SPOKEN_WORDS": bad}).spoken_words is None


def test_public_result_is_plain_and_not_cut():
    out = live_assist.public_result(LONG, user_name="Sam")
    assert out == live_voice.plain_text(LONG) and out.endswith(QUESTION)
    assert len(out) > live_voice.MAX_SPOKEN_RESULT_CHARS


def link_with(shaped, **answers):
    link = live_assist.BridgeLink.__new__(live_assist.BridgeLink)
    link.port = SimpleNamespace(shaped=lambda meta, answer: shaped.append((dict(meta), answer)))
    link.answers = {cid: dict(meta=meta, answer=answer, parts=[]) for cid, (meta, answer) in answers.items()}
    link.asking, link.restarts, link.returned = {}, {}, {}
    return link


def result(cid, spoken, remainder="", part=1):
    return dict(type="assist.result", call_id=cid, utterance_id="u", spoken=spoken, remainder=remainder,
                truncated=bool(remainder), **(dict(part=part) if part > 1 else {}))


def test_assist_result_marks_the_row_of_its_own_call_only_when_truncated():
    shaped = []
    first, second = dict(user_message_id="m1", call_id="c1"), dict(user_message_id="m2", call_id="c2")
    link = link_with(shaped, c1=(first, "Whole one."), c2=(second, "Whole two."))
    link.log(result("c2", "Part. The rest is in the chat.", "More."))
    link.log(result("c1", "Whole one."))
    assert shaped == [(dict(second, spoken_part="Part. The rest is in the chat.", truncated=True), "Whole two.")]
    assert "spoken_part" not in first and list(link.answers) == ["c2"]  # c2 may still be read on
    # An unknown call (a check, or an entry already dropped) changes nothing.
    link.log(result("other", "x", "y"))
    assert len(shaped) == 1


def test_a_reading_on_accumulates_its_parts_and_clears_truncated_when_read_to_the_end():
    shaped = []
    meta = dict(user_message_id="m1", call_id="c1")
    link = link_with(shaped, c1=(meta, "A. B. C."))
    link.log(result("c1", "A.", "B. C."))

    def others(prefix, n=100):  # other hand-overs come and go meanwhile, as ask() adds them
        for i in range(n):
            link.answers[f"{prefix}{i}"] = dict(meta={}, answer="", parts=[])
            while len(link.answers) > live_assist.MAX_PENDING_RESULTS:
                del link.answers[next(iter(link.answers))]

    others("x")
    link.log(result("c1", "B.", "C.", part=2))  # a part read on makes the entry the newest again
    others("y")
    assert "c1" in link.answers
    link.log(result("c1", "C. Anything else?", part=3))
    assert [(m["spoken_part"], m["truncated"]) for m, _ in shaped] == [
        ("A.", True), ("A. B.", True), ("A. B. C. Anything else?", False)]
    assert all(answer == "A. B. C." for _, answer in shaped) and "c1" not in link.answers


@pytest.mark.parametrize("reason,said", [("interrupted", "A. B."), ("new_utterance", "A. B."), ("muted", "A. B."),
                                         ("cancelled", "A."), ("expired", "A.")])
def test_a_stopped_reading_keeps_truncated_and_says_why(reason, said):
    shaped = []
    meta = dict(user_message_id="m1", call_id="c1")
    link = link_with(shaped, c1=(meta, "A. B. C."))
    link.log(result("c1", "A.", "B. C."))
    link.log(result("c1", "B.", "C.", part=2))
    link.log(dict(type="assist.read_stopped", call_id="c1", utterance_id="u", reason=reason, remainder="C."))
    assert shaped[-1] == (dict(meta, spoken_part=said, truncated=True, read_stopped=reason), "A. B. C.")
    assert link.answers == {}
    link.log(result("c1", "C.", part=3))  # nothing after the stop rewrites the row
    assert len(shaped) == 3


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


def session_writing(meeting=None):
    session = live_session.VoiceSession.__new__(live_session.VoiceSession)
    session.config = SimpleNamespace(meeting=meeting)
    writes = []
    session.sinks = SimpleNamespace(completion=lambda meta, answer, spoken=None: writes.append((dict(meta), answer, spoken)))
    session._unsaid, session._unsaid_by, session._settled = {}, {}, {}
    return session, writes


def test_an_untracked_hand_over_row_is_written_again_and_a_waiting_one_is_not():
    session, writes = session_writing("Atlas")
    waiting = dict(user_message_id="m1", call_id="c1", kind="delegate", spoken_part="A.", truncated=True)
    session._unsaid = {"m1": {"meta": waiting}}
    session._assist_shaped(waiting, "A. B.")
    assert writes == []
    meeting = dict(user_message_id="m2", call_id="c2", kind="delegate", meeting=True, spoken_part="A.", truncated=True)
    session._assist_shaped(meeting, "A. B.")
    assert writes == [(meeting, "A. B.", None)]


def test_a_part_read_on_after_the_row_settled_rewrites_it_with_its_mark():
    session, writes = session_writing()
    meta = dict(user_message_id="m1", call_id="c1", kind="delegate", spoken_part="A.", truncated=True)
    session._unsaid = {"m1": {"meta": meta, "answer": "A. B.", "spoken": "no", "replies": set()}}
    session._unsaid_by = {("result", 1, "c1"): "m1"}
    session._settle(session._unsaid.pop("m1"), "yes")  # part 1 heard to its end
    meta.update(spoken_part="A. B.", truncated=False)  # part 2 went to speech
    session._assist_shaped(meta, "A. B.")
    assert [(w[0].get("spoken_part"), w[0].get("truncated"), w[1], w[2]) for w in writes] == [
        ("A.", True, "A. B.", "yes"), ("A. B.", False, "A. B.", "yes")]
    # A tracked hand-over neither waiting nor settled (no answer yet) is not written.
    session._assist_shaped(dict(user_message_id="m9", call_id="c9", kind="delegate"), "x")
    assert len(writes) == 2


def test_the_private_screen_note_is_said_first_and_survives_shaping():
    from sage_assist.shaping import shape
    long = "\n".join(SENTENCES) + "\nPRIVATE: the account number is on file."
    text = live_assist.public_result(long, user_name="Sam")
    assert text.startswith("I've put the details on Sam's screen. Item 1")
    said, rest = shape(text, 90, live_assist.TRUNCATED_NOTE)
    assert said.startswith("I've put the details on Sam's screen.") and rest
    assert live_assist.public_result("PRIVATE: test", user_name="Sam") == "I've put the details on Sam's screen."


def test_only_an_agent_answer_is_left_whole_by_the_filter():
    """A supervisor's "say" and a check's correction also pass the result filter; Assist does not
    shape them (sage_assist 0632a4b), so they keep Parley's cap."""
    link = link_with([], c1=({}, LONG))
    assert link.public(LONG, user_name="Sam") == live_voice.plain_text(LONG)
    other = "This is a sentence. " * 60
    capped = link.public(other, user_name="Sam")
    assert len(capped) <= live_voice.MAX_SPOKEN_RESULT_CHARS and capped.endswith("…")


def test_the_bench_counts_rows_not_rewrites():
    from bench import handover
    rows = [dict(kind="completion", call_id="c1", user_message_id="m1", text="A. B."),
            dict(kind="completion", call_id="c1", user_message_id="m1", text="A. B.")]
    assert len(handover._rows_of(rows)) == 1
    assert len(handover._rows_of([dict(r, user_message_id=None) for r in rows])) == 2


def test_paths_without_assist_still_cut():
    long = "This is a sentence. " * 60
    out = live_session.spoken_tool_output(AgentReply(True, text=long))["reply"]
    assert len(out) <= live_voice.MAX_SPOKEN_RESULT_CHARS and out.endswith("…")

