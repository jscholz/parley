"""Which Sage utterance a speech-to-text final belongs to (live_stt.Transcriber)."""
import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import live_protocol as proto
from live_stt import RATE, Transcriber


class Tx(SimpleNamespace):
    pass


def make():
    got = []
    owner = SimpleNamespace(session=SimpleNamespace(_dc=lambda *_: None),
                            source=SimpleNamespace(submit=got.append))
    t = Transcriber(owner, None, [])
    return t, got


def utterance(t, uid, start_s, end_s=None):
    t.event({"type": proto.S_SAGE_UTTERANCE, "utterance_id": uid, "client_samples": [round(start_s * RATE), 0]})
    if end_s is not None:
        t.event({"type": proto.S_SAGE_UTTERANCE, "utterance_id": uid, "ended_seq": 1,
                 "client_samples": [round(end_s * RATE), 0]})


def final(t, text, start_s, end_s, words=None):
    t.final(Tx(text=text, start=start_s, duration=end_s - start_s, speech_span=(start_s, end_s), words=words))


def texts(got):
    return {tr.utterance_id: tr.text for tr in got}


def test_words_inside_one_utterance():
    t, got = make()
    utterance(t, "u1", 1.0, 4.0)
    final(t, "What is the capital of France?", 1.2, 3.4)
    assert texts(got) == {"u1": "What is the capital of France?"}


def test_utterance_that_started_late_still_gets_its_words():
    """An interruption: Sage opens the utterance a second after the first word (2026-12-23, web barge)."""
    t, got = make()
    utterance(t, "u1", 7.9, 9.0)
    final(t, "Tell me about ancient Rome.", 6.4, 8.7)      # midpoint 7.55 is before the utterance
    assert texts(got) == {"u1": "Tell me about ancient Rome."}


def test_sentence_split_into_two_fragments_goes_to_the_larger_overlap_once():
    """Spoken over a reply: Sage split one question into two short utterances and neither had the midpoint."""
    t, got = make()
    utterance(t, "u8", 8.28, 9.07)
    utterance(t, "u10", 10.07, 11.07)
    final(t, "And what is the capital of Italy?", 7.6, 10.0)
    assert texts(got) == {"u8": "And what is the capital of Italy?"}


def test_words_far_from_any_utterance_are_not_attached():
    t, got = make()
    utterance(t, "u1", 1.0, 3.0)
    final(t, "unrelated speech much later", 9.0, 11.0)
    assert got == []


def test_words_wait_for_an_open_utterance_instead_of_going_to_a_neighbour():
    t, got = make()
    utterance(t, "u1", 1.0, 3.0)
    utterance(t, "u2", 3.5)                      # still open
    t.offset = round(6.0 * RATE)
    final(t, "second question", 3.6, 5.5)
    assert got == []
    utterance_end = {"type": proto.S_SAGE_UTTERANCE, "utterance_id": "u2", "ended_seq": 2,
                     "client_samples": [round(6.0 * RATE), 0]}
    t.event(utterance_end)
    assert texts(got) == {"u2": "second question"}


def test_two_finals_for_one_utterance_join_in_order_and_revise():
    t, got = make()
    utterance(t, "u1", 1.0, 6.0)
    final(t, "world", 3.0, 3.5)
    final(t, "hello", 1.2, 1.8)
    assert got[-1].text == "hello world"


ECHO_THEN_USER = [("Start", 3.4, 3.7), ("by", 3.7, 3.9), ("measuring", 3.9, 4.5), ("the", 4.5, 4.7), ("flower.", 4.7, 5.2),
                  ("Tell", 5.4, 5.7), ("me", 5.7, 5.8), ("about", 5.8, 6.1), ("ancient", 6.1, 6.7), ("Rome.", 6.7, 7.6)]


def test_echo_words_well_before_the_utterance_opened_are_cut():
    """One final spans the agent's echo and the interruption (2026-12-23). Sage opened the utterance at 6.3 s,
    0.9 s after the user's first word; words that ended more than 1.5 s before that are not the user's."""
    t, got = make()
    utterance(t, "u1", 6.3, 9.0)
    final(t, "Start by measuring the flower. Tell me about ancient Rome.", 3.4, 7.6, ECHO_THEN_USER)
    assert texts(got) == {"u1": "flower. Tell me about ancient Rome."}


def test_a_late_utterance_start_keeps_the_users_first_words():
    t, got = make()
    utterance(t, "u1", 6.8, 9.0)                 # opened 1.4 s after "Tell"
    final(t, "Tell me about ancient Rome.", 5.4, 7.6, ECHO_THEN_USER[5:])
    assert texts(got) == {"u1": "Tell me about ancient Rome."}


def test_finals_without_word_times_are_left_whole():
    t, got = make()
    utterance(t, "u1", 6.3, 9.0)
    final(t, "Start by measuring the flower. Tell me about ancient Rome.", 3.4, 7.6)
    assert texts(got) == {"u1": "Start by measuring the flower. Tell me about ancient Rome."}


def cleaned_input():
    t, got = make()
    t.task = object()  # inspect the queue without running a provider
    t.source = "cleaned"
    return t, got


def deliver(t, start, pcm, **fields):
    import base64
    t.cleaned(dict(client_samples=[start, start + len(pcm)//2],
                   audio=base64.b64encode(pcm).decode(), **fields))


def test_cleaned_variable_frames_and_word_clock():
    t, got = cleaned_input()
    for _ in range(3):
        t.feed(bytes(960))
    assert t.queue.empty() and t.offset == 0 and t.appended == 1440
    for start, size in [(0, 240), (240, 720), (960, 480)]:
        pcm = b"ab" * size
        deliver(t, start, pcm)
        assert t.queue.get_nowait() == pcm
        assert t.offset == start + size
    utterance(t, "first", 0, .01)
    utterance(t, "second", .01, .06)
    final(t, "Stop", 0, .06, [("Stop", .02, .05)])
    assert texts(got) == {"second": "Stop"}


def test_cleaned_discontinuities(caplog):
    t, _ = cleaned_input()
    t.feed(bytes(40))
    t.cleaned(dict(client_samples=[0, 3], gap=True))
    deliver(t, 5, b"aabb", aec=False)
    deliver(t, 5, b"aabb")
    deliver(t, 6, b"bbcc", aec=False)
    assert [t.queue.get_nowait() for _ in range(4)] == [bytes(6), bytes(4), b"aabb", b"cc"]
    assert t.queue.empty() and t.offset == 8
    assert (t.stats.gaps, t.stats.gap_samples, t.stats.overlaps, t.stats.aec_false) == (2, 5, 2, 2)
    assert caplog.text.count("cleaned audio gap") == 1 and "padding 3 samples" in caplog.text
    assert caplog.text.count("cleaned audio overlap") == caplog.text.count("aec:false") == 1


@pytest.mark.asyncio
async def test_sustained_lag_rebases_provider(monkeypatch, caplog):
    import live_stt
    t, got = cleaned_input()
    monkeypatch.setattr(live_stt, "time", SimpleNamespace(monotonic=lambda: now))
    import providers
    from config import ProviderSpec
    from live_dump import LiveDump

    received = []
    ready = asyncio.Event()

    class Provider:
        async def stream(self, audio):
            async for chunk in audio:
                received.append(chunk)
                if len(received) == 2:
                    yield Tx(text="Stop", is_final=True, start=0, duration=.03,
                             speech_span=(0, .03), words=[("Stop", 0, .03)])
                    ready.set()

    monkeypatch.setattr(providers, "get_stt_provider", lambda spec: Provider())
    monkeypatch.delenv("PARLEY_LIVE_DUMP_DIR", raising=False)
    t.owner.session.dump = LiveDump("fake")
    t.spec = ProviderSpec("deepgram", options={"sample_rate": RATE})
    t.task = asyncio.create_task(t.run())
    await asyncio.sleep(0)
    now = 0
    t.feed(bytes(RATE))
    assert t.lag_since is None
    t.feed(bytes(960))
    now = .199
    t.feed(bytes(960))
    assert t.queue.empty()
    now = .2
    start = t.appended
    t.feed(b"ab" * 480)
    assert t.floor == start and t.stats.fallback and t.source == "raw"
    deliver(t, 0, b"xx")
    t.feed(b"cd" * 480)
    assert t.offset == t.appended == start + 960
    assert caplog.text.count("cleaned audio lagging") == 1
    utterance(t, "old", 0, .5)
    utterance(t, "new", start/RATE, t.offset/RATE)
    try:
        await asyncio.wait_for(ready.wait(), 1)
    finally:
        t.task.cancel()
        await asyncio.gather(t.task, return_exceptions=True)
    assert received == [b"ab" * 480, b"cd" * 480] and t.queue.empty()
    assert texts(got) == {"new": "Stop"}


def test_cleaned_recovery_breaks_lag_streak(monkeypatch):
    import live_stt
    t, _ = cleaned_input()
    monkeypatch.setattr(live_stt, "time", SimpleNamespace(monotonic=lambda: now))
    now = 0
    t.feed(bytes(RATE + 480))
    deliver(t, 0, bytes(480))
    now = .3
    t.feed(bytes(480))
    assert t.source == "cleaned" and t.lag_since == now


def test_the_start_of_the_answer_is_not_appended_to_the_question():
    """The reply to an utterance began; its echo, transcribed just after the question, stays out of it."""
    t, got = make()
    utterance(t, "u1", 5.0, 7.0)
    final(t, "No, that's not what I asked.", 5.1, 6.8,
          [("No,", 5.1, 5.3), ("that's", 5.3, 5.6), ("not", 5.6, 5.8), ("what", 5.8, 6.0), ("I", 6.0, 6.1), ("asked.", 6.1, 6.8)])
    t.answered("u1", round(7.2 * RATE))
    final(t, "Got it.", 7.4, 7.9, [("Got", 7.4, 7.6), ("it.", 7.6, 7.9)])
    assert got[-1].text == "No, that's not what I asked."


def test_one_final_spanning_question_and_answer_keeps_only_the_question():
    t, got = make()
    utterance(t, "u1", 5.0, 7.0)
    t.answered("u1", round(7.0 * RATE))
    final(t, "Who invented it? The telephone was", 5.2, 8.4,
          [("Who", 5.2, 5.4), ("invented", 5.4, 5.9), ("it?", 5.9, 6.2), ("The", 7.3, 7.4), ("telephone", 7.4, 7.9), ("was", 7.9, 8.4)])
    assert texts(got) == {"u1": "Who invented it?"}


def test_an_answer_time_arriving_late_revises_the_line():
    t, got = make()
    utterance(t, "u1", 5.0, 7.0)
    final(t, "Who invented it?", 5.2, 6.2, [("Who", 5.2, 5.4), ("invented", 5.4, 5.9), ("it?", 5.9, 6.2)])
    final(t, "Got it.", 7.4, 7.9, [("Got", 7.4, 7.6), ("it.", 7.6, 7.9)])
    assert got[-1].text == "Who invented it? Got it."        # attached as the nearest utterance, as before
    t.answered("u1", round(7.2 * RATE))
    assert got[-1].text == "Who invented it?"


def test_a_reply_already_playing_when_the_utterance_began_is_not_its_answer():
    """An interruption: the reply being talked over started BEFORE the utterance, so it must not cut it."""
    t, got = make()
    utterance(t, "u1", 7.0, 12.0)
    t.answered("u1", round(4.4 * RATE))             # the interrupted reply, named alongside u1 by a unit
    final(t, "Actually, tell me about the Roman Empire instead.", 7.4, 11.1,
          [("Actually,", 7.4, 7.9), ("tell", 8.0, 8.2), ("me", 8.2, 8.3), ("about", 8.3, 8.6), ("the", 8.6, 8.7),
           ("Roman", 8.7, 9.1), ("Empire", 9.1, 9.6), ("instead.", 10.4, 11.1)])
    assert texts(got) == {"u1": "Actually, tell me about the Roman Empire instead."}
    t.answered("u1", round(12.2 * RATE))            # the real answer still registers afterwards
    final(t, "The Roman Empire", 12.5, 13.4, [("The", 12.5, 12.6), ("Roman", 12.6, 13.0), ("Empire", 13.0, 13.4)])
    assert got[-1].text == "Actually, tell me about the Roman Empire instead."
