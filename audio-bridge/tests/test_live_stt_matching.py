"""Which Sage utterance a speech-to-text final belongs to (live_stt.Transcriber)."""
import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import live_protocol as proto
from live_stt import RATE, SttPort, Transcriber


class Tx(SimpleNamespace):
    pass


def make():
    got = []
    port = SttPort(lambda _: True, lambda *_: None, got.append)
    t = Transcriber(port, None, [])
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
    """During a web interruption, Sage opens the utterance after the first word."""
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
    """One final spans the agent's echo and the interruption. Sage opened the utterance at 6.3 s,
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
    t.port = SttPort(t.port.emit, LiveDump("fake").record, t.port.submit)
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


# ── Echo warm-up (cancelled-echo calls) ──────────────────────────────────
# Until the phone's canceller has heard ~4 s of reply, the server silences the
# mic during reply playback (and one second after) and marks those units
# evidence.warmup. Our own recogniser still hears the agent there; such lines
# are dropped by sage_assist's TranscriptMatcher half-overlap rule.

def warm_make(warmup=True):
    got = []
    t = Transcriber(SttPort(lambda _: True, lambda *_: None, got.append), None, [], warmup=warmup)
    return t, got


def unit(t, start_s, end_s, warmup=None):
    evidence = {} if warmup is None else {"warmup": warmup}
    t.unit({"type": proto.S_SAGE_UNIT, "input_seq": 1, "evidence": evidence,
            "client_samples": [round(start_s * RATE), round(end_s * RATE)]})


def leak_then_user(t):
    """Seconds 0-3 protected (reply playing + hangover), the user speaks at 3.1 s."""
    for s in range(3):
        unit(t, s, s + 1, warmup=True)
    unit(t, 3, 4, warmup=False)
    unit(t, 4, 5)
    utterance(t, "u4", 3.0, 4.0)


def test_warmup_line_is_dropped_and_logged_once(caplog):
    caplog.set_level("INFO")
    t, got = warm_make()
    leak_then_user(t)
    # Ends 0.1 s before the utterance: without the gate the nearest-within-1 s
    # rule attaches the agent's own words to the user's line.
    final(t, "Let me check the calendar.", 1.2, 2.9)
    final(t, "What about tomorrow?", 3.1, 3.9)
    assert texts(got) == {"u4": "What about tomorrow?"}
    unit(t, 5, 6)                                   # re-submits; nothing logged again
    assert caplog.text.count('dropped (warm-up): "Let me check the calendar."') == 1
    assert t.stats.warmup_dropped == 1 and "What about tomorrow" not in caplog.text


def test_without_the_gate_the_same_leak_is_attached():
    """Raw-echo calls and meetings: protected units (never sent there) change nothing."""
    t, got = warm_make(warmup=False)
    leak_then_user(t)
    final(t, "Let me check the calendar.", 1.2, 2.9)
    final(t, "What about tomorrow?", 3.1, 3.9)
    assert texts(got) == {"u4": "Let me check the calendar. What about tomorrow?"}
    assert t.stats.warmup_dropped == 0


def test_line_outside_warmup_behaves_as_before():
    """Same lines, gate on but nothing protected: identical to the old matcher."""
    for warmup in (False, True):
        t, got = warm_make(warmup)
        for s in range(5):
            unit(t, s, s + 1)
        utterance(t, "u1", 1.0, 3.0)
        final(t, "Who invented it?", 1.2, 2.2)
        final(t, "Got it.", 3.4, 3.9)                 # nearest-within-1 s still applies
        assert texts(got) == {"u1": "Who invented it? Got it."}


@pytest.mark.parametrize("start_s,end_s,dropped", [
    (2.0, 4.0, True),     # exactly half inside 2-3 s: the library drops it
    (2.0, 3.8, True),     # 1.0 of 1.8 s inside: mostly warm-up
    (2.2, 4.0, False),    # 0.8 of 1.8 s inside: mostly the user, kept whole
])
def test_straddling_line_follows_the_half_overlap_rule(start_s, end_s, dropped):
    t, got = warm_make()
    unit(t, 2, 3, warmup=True)
    unit(t, 3, 4, warmup=False)
    unit(t, 4, 5)
    utterance(t, "u3", 3.0, 4.0)
    final(t, "Paris. And Rome?", start_s, end_s)
    assert texts(got) == ({} if dropped else {"u3": "Paris. And Rome?"})


def test_line_waits_for_the_units_that_cover_it_while_warming():
    """The final can beat the unit that marks its seconds protected: judge it only then."""
    t, got = warm_make()
    unit(t, 0, 1, warmup=True)
    utterance(t, "u2", 1.0, 2.0)
    final(t, "Let me check.", 1.05, 1.9)            # unit [1, 2) not seen yet
    assert got == []
    unit(t, 1, 2, warmup=True)
    assert got == [] and t.stats.warmup_dropped == 1
    # The same order with an unprotected second: released, unchanged.
    t, got = warm_make()
    unit(t, 0, 1, warmup=True)
    utterance(t, "u2", 1.0, 2.0)
    final(t, "Stop.", 1.05, 1.9)
    assert got == []
    unit(t, 1, 2)
    assert texts(got) == {"u2": "Stop."}


def test_after_warmup_lines_are_not_held_and_a_reset_rearms():
    t, got = warm_make()
    unit(t, 0, 1, warmup=True)
    unit(t, 1, 2, warmup=False)                      # the server says warm-up is over
    utterance(t, "u3", 2.0, 3.0)
    final(t, "Hello there.", 2.1, 2.8)              # no unit for [2, 3) yet: sent at once
    assert texts(got) == {"u3": "Hello there."}
    t.rearm()                                        # route change: sage.input.reset
    utterance(t, "u5", 4.0, 5.0)
    final(t, "Is it raining?", 4.1, 4.8)
    assert texts(got) == {"u3": "Hello there."}      # held until its units arrive
    unit(t, 2, 3)
    unit(t, 3, 4)
    unit(t, 4, 5)
    assert texts(got) == {"u3": "Hello there.", "u5": "Is it raining?"}


@pytest.mark.asyncio
async def test_stt_reconnect_keeps_lines_on_the_sage_clock(monkeypatch):
    """A provider stream restart rebases at the client sample it resumed from
    (floor), which is the clock Sage's client_samples and the warm-up spans use.
    Interims never become lines."""
    import providers
    from config import ProviderSpec
    t, got = warm_make()
    streams, done = [], asyncio.Event()

    class Provider:
        async def stream(self, audio):
            streams.append(t.floor)
            async for _ in audio:
                if len(streams) == 1:
                    raise ConnectionError("provider dropped")
                # Provider clock restarts at zero: 0.5-1.5 s here is 2.5-3.5 s of call audio.
                yield Tx(text="Let me", is_final=False, start=.5, duration=.5, speech_span=None, words=[])
                yield Tx(text="Let me check that.", is_final=True, start=.5, duration=1.0,
                         speech_span=(.5, 1.5), words=[])
                yield Tx(text="And tomorrow?", is_final=True, start=3.1, duration=.7,
                         speech_span=(3.1, 3.8), words=[])
                done.set()
                await asyncio.Event().wait()

    monkeypatch.setattr(providers, "get_stt_provider", lambda spec: Provider())
    t.spec = ProviderSpec("deepgram", options={"sample_rate": RATE})
    t.task = asyncio.create_task(t.run())
    try:
        t.feed(bytes(2 * RATE))                       # 1 s, read by the first stream, which then fails
        await until_true(lambda: t.down)
        t.feed(bytes(2 * RATE))                       # 1 s lost while the stream is down
        await until_true(lambda: len(streams) == 2)
        assert streams == [0, 2 * RATE]               # resumed at call second 2
        for s in range(2, 4):
            unit(t, s, s + 1, warmup=True)            # 2-4 s protected
        unit(t, 4, 5, warmup=False)
        unit(t, 5, 6)
        utterance(t, "u5", 5.0, 6.0)
        t.feed(bytes(4 * 2 * RATE))
        await asyncio.wait_for(done.wait(), 2)
    finally:
        t.task.cancel()
        await asyncio.gather(t.task, return_exceptions=True)
    # "Let me check that." at provider 0.5-1.5 s = call 2.5-3.5 s: protected, dropped.
    # "And tomorrow?" at provider 3.1-3.8 s = call 5.1-5.8 s: the user's.
    assert texts(got) == {"u5": "And tomorrow?"} and t.stats.warmup_dropped == 1


async def until_true(cond, timeout=2):
    deadline = asyncio.get_running_loop().time() + timeout
    while not cond():
        assert asyncio.get_running_loop().time() < deadline
        await asyncio.sleep(.01)
