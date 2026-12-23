"""Which Sage utterance a speech-to-text final belongs to (live_stt.Transcriber)."""
import sys
from pathlib import Path
from types import SimpleNamespace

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
