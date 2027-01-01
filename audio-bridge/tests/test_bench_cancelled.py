"""The cancelled-echo bench route's pure parts, without Sage or sage_bench."""
import copy
import logging
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import voice_protocol as vp
from bench.cancelled import (CANCELLED, DEVICE_DELAY_S, ROUTE_DEBOUNCE_S, AudioRoute, DropLog, prepare, scripted,
                             summarize, webrtc_options)

CASE = dict(settings=dict(speak="always", input=dict(echo="cancelled")),
            acoustics=dict(mode="decorrelated", converge_s=3, gain=1, jitter_ms=100),
            expect=dict(replies_min=1))


def test_route_selection():
    assert webrtc_options("webrtc-call") == ("call", False)
    assert webrtc_options("webrtc-meeting") == ("meeting", False)
    assert webrtc_options(CANCELLED) == ("call", True)
    with pytest.raises(ValueError):
        webrtc_options("socket")


def test_other_routes_keep_raw_echo_and_measured_path():
    for route in ("socket", "webrtc-call", "webrtc-meeting"):
        case = prepare(copy.deepcopy(CASE), route, "/ir.npy")
        assert case["settings"]["input"]["echo"] == "raw"
        assert case["acoustics"] == dict(mode="measured", path="/ir.npy", delay=0, gain=1, converge_s=3, jitter_ms=100)
    case = prepare(dict(copy.deepcopy(CASE), expect=dict(handover_spoken_within_s=9)), "webrtc-call")
    assert case["expect"]["handover_spoken_within_s"] == 2.5
    assert case["acoustics"]["mode"] == "decorrelated"


def test_cancelled_route_keeps_scenario_acoustics():
    case = prepare(copy.deepcopy(CASE), CANCELLED, "/ir.npy")
    assert case["settings"]["input"]["echo"] == "cancelled"
    assert case["acoustics"]["mode"] == "decorrelated"
    assert case["acoustics"]["delay"] == DEVICE_DELAY_S == 0.35
    raw = copy.deepcopy(CASE)
    raw["settings"]["input"]["echo"] = "raw"
    raw["acoustics"]["delay"] = 0.16
    case = prepare(raw, CANCELLED)
    assert case["settings"]["input"]["echo"] == "cancelled"
    assert case["acoustics"]["delay"] == 0.16


def test_calls_count_the_greeting_and_the_script_can_start_after_it():
    script = dict(copy.deepcopy(CASE), seconds=24, restart_at=9,
                  lines=[dict(at=1, text="a"), dict(after_start=5, text="b"), dict(after_reply=1, reply=2, text="c")],
                  inject=dict(at=3, query="q", content="c"))
    # By default a call opens with a tone, not a reply: replies count as scripted.
    case = prepare(copy.deepcopy(script), CANCELLED)
    assert [l.get("reply") for l in case["lines"]] == [None, None, 2]
    case = prepare(copy.deepcopy(script), CANCELLED, greeting=True)
    assert [l.get("at") for l in case["lines"]] == [1, None, None]
    assert [l.get("reply") for l in case["lines"]] == [None, 2, 3]   # the greeting is reply 1
    assert case["inject"]["at"] == 3 and case["seconds"] == 24 and case["restart_at"] == 9
    case = prepare(copy.deepcopy(script), "webrtc-call", offset_s=4, greeting=True)
    assert [l.get("at") for l in case["lines"]] == [5, None, None]
    assert [l.get("reply") for l in case["lines"]] == [None, 2, 3]
    assert case["inject"]["at"] == 7 and case["seconds"] == 28 and case["restart_at"] == 13
    for route in ("socket", "webrtc-meeting"):                       # meetings are never greeted
        case = prepare(copy.deepcopy(script), route, offset_s=4)
        assert [l.get("reply") for l in case["lines"]] == [None, None, 2]
        assert case["lines"][0]["at"] == 5


def test_route_reports_first_then_debounced_changes():
    route = AudioRoute()
    first = route.first()
    assert first == dict(type="live-audio-route", output="speaker")
    assert route.change() == (ROUTE_DEBOUNCE_S, dict(type="live-audio-route", output="receiver"))
    assert route.change()[1]["output"] == "speaker"
    assert ROUTE_DEBOUNCE_S == 0.3  # CallAudioRoute.debounceNS
    # The bridge admits the report on the data channel as the phone's.
    assert vp.decode(first, "dc", policy="bridge") == first
    with pytest.raises(ValueError):
        AudioRoute(("speaker", "speaker"))


def test_drop_log_keeps_texts_and_forwards(caplog):
    kept = []
    log = DropLog(kept.append)
    with caplog.at_level(logging.INFO):
        log.info('[live] speech-to-text line dropped (warm-up): "%s"', "Start by measuring")
        log.info("[live] something else %s", 1)
    assert kept == ["Start by measuring"]
    assert log.warning is logging.warning
    assert "something else 1" in caplog.text


def test_scripted_lines():
    lines = ["Tell me about ancient Rome."]
    assert scripted("tell me about ancient rome", lines)
    assert scripted("Tell me about Rome", lines)
    assert not scripted("Mix them together in a large bowl.", lines)
    assert not scripted("", lines)


def unit(t, warmup=None, aec=False):
    ev = dict(aec=aec)
    if warmup is not None:
        ev.update(warmup=warmup, warmup_played_ms=1000)
    return dict(type="sage.unit", t=t, client_samples=[0, 24000], evidence=ev)


def test_summary_and_failures():
    trace = [dict(type="live-audio-route", output="speaker", t=-0.1), unit(1), unit(2, True), unit(3, False),
             dict(type="submitted", t=4.0, text="Mix them together", utterance_id="utt_1"),
             dict(type="sage.input.reset", t=5.0, reason="audio-route"), unit(6, True),
             dict(type="submitted", t=7.0, text="Tell me about ancient Rome.", utterance_id="utt_2")]
    s = summarize(trace, [dict(text="Tell me about ancient Rome.")], [dict(time=6.5, reason="x", false=True)],
                  echo="cancelled", warmup_dropped=1, dropped=[dict(t=3, text="Start by")], restarts=1)
    assert s["units"] == dict(warmup_true=2, warmup_false=1, warmup_absent=1, aec_true=0, aec_false=4)
    assert [u["text"] for u in s["leaked_lines"]] == ["Mix them together"]
    assert s["resets"] == [dict(t=5.0, reason="audio-route")]
    assert s["units_after_reset"][0]["warmup_true"] == 1
    assert s["false_cuts"] == 1
    assert s["failures"] == ["1 user lines from leaked reply audio"]
    s = summarize([unit(1, aec=True)], [], [], echo="raw", warmup_dropped=0, dropped=[], restarts=1)
    assert len(s["failures"]) == 4
