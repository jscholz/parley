"""A personal request's answer delivered by ``sage.inject`` instead of the call's result
(sage_assist "personal requests": Assist stops the voice's own reply with ``sage.cancel``,
decision ``silenced``, and after a stopped reply sends the agent's answer as
``sage.inject {call_id, query, content}`` with no utterance id; the reply that reads it
has source ``inject`` + the inject's event id).

The bridge must treat that reply exactly like a result reply: the answer cue and
``answering`` before it, the hand-over row's spoken mark, one transcript line filed with
the hand-over's utterance. The stopped fragment of the voice's own reply is the voice's
line marked cut, never a finished statement, and it was not interrupted by anyone.

Driven through a real call with client-side Assist and the fake server: the server events
are the ones the library and the server produce (tests/test_personal_silence.py in the
library shows the same sequence against the server's own dialogue logic)."""
import asyncio
import json
import logging

import pytest

from test_live_voice import live_call, until  # puts audio-bridge/ on the path
import live_cues
import live_protocol as proto
from fake_realtime import FakeProxy
from live_io import FRAME_BYTES
from test_handover_spoken import Seq, barrier, completions, delegations, hang_up, sage_server, settled
from test_live_cues import queued

pytestmark = pytest.mark.asyncio
ANSWER = "Your appointment is on Thursday at half past two."
FRAGMENT = "Your appointment is at 3"


class Personal:
    """One personal request on a call: utterance ``u``, the voice's own reply ``r1``
    stopped by Assist, the hand-over ``c``, the answer read by reply ``r3``."""

    def __init__(self, server, proxy, call, seq):
        self.server, self.proxy, self.call, self.seq = server, proxy, call, seq
        self.link = call.session.link

    async def send(self, kind, **fields):
        await self.server.send(kind, seq=self.seq(), **fields)

    async def speaking(self, rid="r1", text=FRAGMENT, audio=True):
        """The voice starts its own reply to the request: Assist stops it."""
        await self.send("sage.utterance", utterance_id="u", started_seq=1)
        await until(lambda: "u" in self.link.assist.turns)
        # What the personal-request check found (the library's own transcript path is
        # covered by its tests): from here Assist stops the voice's replies to "u".
        self.link.assist.turns["u"].personal = True
        cancels = len(self.server.sent("sage.cancel"))
        await self.server.send("response.created", response=dict(id="resp_" + rid, status="in_progress", output=[]))
        await self.send("sage.unit", input_seq=2, n=2, reply_id=rid, utterance_id="u", action="speak", text=text)
        await self.server.send("response.output_audio_transcript.delta", response_id="resp_" + rid, item_id=rid,
                               output_index=0, content_index=0, delta=text)
        if audio:
            await self.server.reply_audio(bytes(9600), response_id="resp_" + rid, item_id=rid)
        await until(lambda: len(self.server.sent("sage.cancel")) > cancels)
        return self.server.sent("sage.cancel")[-1]

    async def stopped(self, rid="r1", text=FRAGMENT, reason="cancelled", cause="sage_cancel"):
        """The server stops the reply as the library asked (output_audio_buffer.cleared,
        response.done cancelled, sage.reply.done cancelled with cause sage_cancel)."""
        await self.server.send("output_audio_buffer.cleared", response_id="resp_" + rid, epoch=1,
                               reason="cancelled by the client")
        await self.server.send("response.done", response=dict(id="resp_" + rid, status="cancelled", output=[]))
        await self.send("sage.reply.done", reply_id=rid, utterance_id="u", text=text, last_seq=2,
                        reason=reason, cause=cause, source=dict(kind="model"))

    async def handed_over(self, answer=ANSWER):
        """The server dispatches the hand-over; the agent answers; Assist sends the inject."""
        injects = len(self.server.sent("sage.inject"))
        await self.send("response.function_call_arguments.done", name="ask_agent", call_id="c",
                        arguments=json.dumps({"request": "When is my appointment?"}),
                        sage=dict(origin="handover", utterance_id="u"))
        await until(lambda: self.proxy.posts)
        await self.proxy.agent_replies(answer)
        await until(lambda: len(self.server.sent("sage.inject")) > injects)
        return self.server.sent("sage.inject")[-1]

    async def admitted(self, inject, rid="r3", uid="u"):
        await self.send("sage.unit", input_seq=5, n=5, reply_id=rid, utterance_id=uid, action="speak",
                        text=inject["content"], admitted=[dict(kind="inject", id=inject["event_id"])])

    async def read(self, inject, rid="r3", uid="u", reason="completed", audio=True, transcript=True):
        """The reply that reads the inject: admitted, its audio, its transcript, its end."""
        await self.admitted(inject, rid, uid)
        text = inject["content"]
        await self.server.send("response.output_audio_transcript.delta", response_id="resp_" + rid, item_id=rid,
                               output_index=0, content_index=0, delta=text)
        if audio:
            await self.server.reply_audio(bytes(9600), response_id="resp_" + rid, item_id=rid)
        if transcript and reason == "completed":
            await self.server.send("response.output_audio_transcript.done", response_id="resp_" + rid, item_id=rid,
                                   output_index=0, content_index=0, transcript=text)
        await self.send("sage.reply.done", reply_id=rid, utterance_id=uid, text=text, last_seq=6, reason=reason,
                        source=dict(kind="inject", command_id=inject["event_id"]))


def finals(call, role="assistant"):
    return [e for e in call.of("live-transcript") if e["role"] == role and e["is_final"]]


def lines(call):
    """Every line the call stored (what the capture and the diagnostics log receive)."""
    stored = []
    original = call.session.sinks.line
    call.session.sinks.line = lambda line: (stored.append(line), original(line))
    return stored


async def test_an_answer_delivered_by_inject_is_spoken_once_with_its_cue_state_and_one_line(monkeypatch, caplog):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        stored = lines(call)
        p = Personal(server, proxy, call, seq)
        cancel = await p.speaking()
        assert cancel["target"] == "r1"
        with caplog.at_level(logging.INFO):
            await p.stopped()
            inject = await p.handed_over()
        assert inject["call_id"] == "c" and inject["content"] == ANSWER and "utterance_id" not in inject
        assert not [e for e in server.sent("conversation.item.create") if e["item"]["type"] == "function_call_output"]
        assert delegations(call) == ["started", "finished"]
        # The server files the inject's reply under its current utterance (here a later one).
        await p.admitted(inject, uid="u7")
        await until(lambda: "answering" in delegations(call))
        await p.read(inject, uid="u7")
        rows = await settled(proxy)
        assert [(r.get("spoken"), r.get("answer")) for r in rows] == [("yes", ANSWER)]
        assert "spoken_part" not in rows[0] and "truncated" not in rows[0]
        await barrier(server, call, seq)
        assert delegations(call) == ["started", "finished", "answering"]
        # The transcript: the stopped fragment as the voice's line marked cut, the answer
        # once, filed with the hand-over's utterance; nothing else.
        assert [(e["item_id"], e["text"], bool(e.get("interrupted")), e["live_ask"]["utterance_id"])
                for e in finals(call)] == [("r1", FRAGMENT, True, "u"), ("r3", ANSWER, False, "u")]
        assert [(s.item_id, s.text, s.interrupted) for s in stored if s.role == "assistant"] == [
            ("r1", FRAGMENT, True), ("r3", ANSWER, False)]
        await hang_up(call)
        await asyncio.sleep(.05)
        assert len(completions(proxy)) == 1  # settled once: nothing more at hang-up
    log = [r.getMessage() for r in caplog.records]
    assert any("sage.reply.done id=r1" in m and "silenced" in m for m in log)
    assert not any("interrupter=" in m and "id=r1" in m for m in log)
    assert any("answer for call c goes out as inject " + inject["event_id"] in m for m in log)


async def test_the_answer_cue_goes_into_the_call_audio_ahead_of_an_injected_answer(monkeypatch):
    """The installed iPhone build (no callCues): the bridge renders the answer cue ahead
    of the answer's first frame, exactly as for a result reply."""
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        await until(lambda: call.of("listening"))
        p = Personal(server, proxy, call, seq)
        await p.speaking(audio=False)
        await p.stopped()
        inject = await p.handed_over()
        await until(lambda: call.track.queued_frames() == 0)
        call.track._overlay.clear()  # noqa: SLF001
        call.track.on_live_frame = lambda *_: None        # frames fed with an item keep it in the queue
        await p.admitted(inject)
        cue = live_cues.pcm(live_cues.ANSWER, proto.SAMPLE_RATE, FRAME_BYTES)
        gap = live_cues.silence(live_cues.ANSWER_GAP_S, proto.SAMPLE_RATE, FRAME_BYTES)
        await until(lambda: call.track.queued_frames() == (len(cue) + len(gap)) // FRAME_BYTES)
        await server.reply_audio(bytes(9600), response_id="resp_r3", item_id="r3")
        await until(lambda: any(item == "r3" for item, _ in queued(call.track)))
        frames = queued(call.track)
        head = frames[:(len(cue) + len(gap)) // FRAME_BYTES]
        assert b"".join(pcm for _, pcm in head) == cue + gap
        assert [item for item, _ in frames[len(head):]] == ["r3"] * (9600 // FRAME_BYTES)


async def test_a_long_answer_by_inject_records_what_was_said_and_read_on_parts_are_not_counted_again(monkeypatch):
    """What Assist said of the answer (assist.result, keyed by call id) reaches the row as
    for a result. A part read on is an inject WITHOUT a call id: it rewrites the same row
    with the same mark and is never a second spoken answer."""
    sentences = [f"Item {i} is a meeting that moved to a later slot." for i in range(1, 9)]
    answer = " ".join(sentences)
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, spoken_words=20, long_spoken_words=20, long_parts=3) as call:
        p = Personal(server, proxy, call, seq)
        await p.speaking()
        await p.stopped()
        p.link.assist.turns["u"].text = "Read me the whole list."  # a read-aloud request: read on in parts
        first = await p.handed_over(answer)
        assert first["call_id"] == "c" and answer.startswith(first["content"]) and first["content"] != answer
        await p.read(first)
        await until(lambda: len(server.sent("sage.inject")) == 2)
        part = server.sent("sage.inject")[-1]
        assert "call_id" not in part
        await p.read(part, rid="r4")
        await until(lambda: len(server.sent("sage.inject")) == 3)
        await barrier(server, call, seq)
        rows = completions(proxy)
        assert rows and all(r.get("spoken") == "yes" and r.get("answer") == answer for r in rows)
        # Parts are recorded as they go to speech (assist.result), the last one included.
        parts = [e["content"] for e in server.sent("sage.inject")]
        assert rows[-1]["spoken_part"] == " ".join(parts) and rows[-1]["truncated"] is True
        assert delegations(call).count("answering") <= 1


async def test_an_inject_the_server_rejects_leaves_the_answer_not_spoken(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        p = Personal(server, proxy, call, seq)
        await p.speaking()
        await p.stopped()
        inject = await p.handed_over()
        await p.send("sage.command", id=inject["event_id"], status="rejected", reason="unknown_call")
        await p.send("sage.reply.done", reply_id="r5", utterance_id="u", text="Hm.", last_seq=7, reason="completed",
                     source=dict(kind="model"))
        await barrier(server, call, seq)
        assert completions(proxy) == [] and "answering" not in delegations(call)
        await hang_up(call)
        rows = await settled(proxy)
        assert [(r.get("spoken"), r.get("answer")) for r in rows] == [("no", ANSWER)]


async def test_an_inject_reply_cut_after_some_audio_is_cut(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        p = Personal(server, proxy, call, seq)
        await p.speaking()
        await p.stopped()
        inject = await p.handed_over()
        await p.read(inject, reason="interrupted")
        await barrier(server, call, seq)
        assert completions(proxy) == []
        await hang_up(call)
        assert [r.get("spoken") for r in await settled(proxy)] == ["cut"]


async def test_a_cancel_that_comes_back_not_queued_changes_nothing(monkeypatch):
    """The voice's reply had just ended by itself when Assist's cancel arrived: the
    server rejects the cancel (not_queued). The reply stays a complete line, and the
    answer still reaches the row through its inject."""
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        p = Personal(server, proxy, call, seq)
        cancel = await p.speaking(text="Sure.")
        await server.send("response.output_audio_transcript.done", response_id="resp_r1", item_id="r1",
                          output_index=0, content_index=0, transcript="Sure.")
        await p.send("sage.reply.done", reply_id="r1", utterance_id="u", text="Sure.", last_seq=2, reason="completed",
                     source=dict(kind="model"))
        await p.send("sage.command", id=cancel["event_id"], status="rejected", reason="not_queued")
        await barrier(server, call, seq)
        assert [(e["item_id"], bool(e.get("interrupted"))) for e in finals(call)] == [("r1", False)]
        assert call.of("live-interrupted") == [] and completions(proxy) == []
        inject = await p.handed_over()
        await p.read(inject)
        rows = await settled(proxy)
        assert [r.get("spoken") for r in rows] == ["yes"]
        assert delegations(call) == ["started", "finished", "answering"]


async def test_without_a_stopped_reply_the_answer_is_the_calls_result_as_before(monkeypatch):
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy, start={"callCues": "output"}) as call:
        p = Personal(server, proxy, call, seq)
        await p.send("sage.utterance", utterance_id="u", started_seq=1)
        await until(lambda: "u" in p.link.assist.turns)
        p.link.assist.turns["u"].personal = True
        await p.send("response.function_call_arguments.done", name="ask_agent", call_id="c",
                     arguments=json.dumps({"request": "When is my appointment?"}),
                     sage=dict(origin="handover", utterance_id="u"))
        await until(lambda: proxy.posts)
        await proxy.agent_replies(ANSWER)
        await until(lambda: [e for e in server.sent("conversation.item.create") if e["item"]["type"] == "function_call_output"])
        assert not server.sent("sage.inject") and not server.sent("sage.cancel")
        await p.send("sage.unit", input_seq=5, n=5, reply_id="r3", utterance_id="u", action="speak", text=ANSWER,
                     admitted=[dict(kind="result", id="c")])
        await until(lambda: "answering" in delegations(call))
        await p.send("sage.reply.done", reply_id="r3", utterance_id="u", text=ANSWER, last_seq=6, reason="completed",
                     source=dict(kind="result", call_id="c"))
        assert [r.get("spoken") for r in await settled(proxy)] == ["yes"]


async def test_a_silenced_reply_is_never_attributed_to_an_interrupting_utterance(monkeypatch, caplog):
    """Even if the server reports the stopped reply as interrupted (speech over it in the
    same second), Assist's own cancel ended it: no interrupter is watched or named."""
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        watched = []
        monkeypatch.setattr(call.session.link, "watch_interrupter", lambda *a: watched.append(a))
        p = Personal(server, proxy, call, seq)
        await p.speaking()
        await p.send("sage.unit", input_seq=3, n=3, reply_id="r1", utterance_id="u9", action="listen")
        with caplog.at_level(logging.INFO):
            await p.send("sage.reply.done", reply_id="r1", utterance_id="u", text=FRAGMENT, last_seq=3,
                         reason="interrupted", cause="barge_in", evidence={}, source=dict(kind="model"))
            await barrier(server, call, seq)
        assert watched == []
        assert not any("interrupter=u9" in r.getMessage() for r in caplog.records)
        assert [(e["item_id"], bool(e.get("interrupted"))) for e in finals(call)] == [("r1", True)]


async def test_a_barge_in_cut_reply_is_recorded_as_a_cut_line(monkeypatch):
    """Today's other cut: speech over a reply. The server sends no transcript done for a
    cut reply, so its words were left as an unfinished partial; now the call records them
    as the voice's line marked cut, like the stopped fragment."""
    server, proxy, seq = sage_server(monkeypatch, "client"), FakeProxy(), Seq()
    async with live_call(server, proxy) as call:
        stored = lines(call)
        await server.send("sage.unit", seq=seq(), input_seq=1, n=1, reply_id="r5", utterance_id="u0", action="speak",
                          text="The weather")
        await server.send("response.output_audio_transcript.delta", response_id="resp_r5", item_id="r5",
                          output_index=0, content_index=0, delta="The weather")
        await server.send("sage.reply.done", seq=seq(), reply_id="r5", utterance_id="u0", text="The weather",
                          last_seq=1, reason="interrupted", cause="barge_in", evidence={})
        await barrier(server, call, seq)
        assert [(e["text"], e.get("interrupted")) for e in finals(call)] == [("The weather", True)]
        assert [(s.text, s.interrupted) for s in stored] == [("The weather", True)]
