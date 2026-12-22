"""Check MeetingPlayout arithmetic without Sage or an audio device."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bench.playout import BrowserProgress, Playout, Speaker


def packet(rid, n=480):
    return rid.to_bytes(4, "big") + b"\x01\x00" * n


def test_timeout_and_finish():
    fifo = Playout()
    fifo.begin(1)
    fifo.append(packet(1))
    assert not list(fifo.pull(3800))
    assert len(list(fifo.pull(80))[0][1]) == 40
    fifo.cut()
    fifo.append(packet(1))
    assert fifo.drops == 1
    fifo.begin(2)
    fifo.append(packet(2, 17))
    fifo.finish(2)
    assert len(list(fifo.pull(480))[0][1]) == 17


def test_prefill_and_scoped_cut():
    fifo = Playout()
    fifo.begin(1)
    for _ in range(4):
        fifo.append(packet(1))
    assert not list(fifo.pull(480))
    fifo.append(packet(1))
    assert len(list(fifo.pull(480))[0][1]) == 480
    fifo.begin(2)
    fifo.append(packet(2))
    fifo.cut(1)
    assert [i for i, _ in fifo.pull(480)] == [2]


def test_capacity_preserves_partial_head():
    fifo = Playout()
    fifo.begin(1)
    fifo.append(packet(1))
    fifo.begin(2)
    for _ in range(499):
        fifo.append(packet(2))
    list(fifo.pull(20))
    fifo.append(packet(2))
    assert fifo.drops == 1
    assert fifo.queued == {1: 460, 2: 499 * 480}
    assert [i for i, _ in fifo.pull(480)] == [1, 2]


def test_speaker_delays_from_delivery_and_measures_from_send():
    speaker = Speaker(80)
    speaker.mark(960, "first", 1.0)
    speaker.receive(0, b"silence", 1.01)
    speaker.receive(960, b"decoded", 1.1)
    assert speaker.pull(1.08) is None
    assert speaker.pull(1.10) == (None, b"silence")
    assert speaker.pull(1.179) is None
    assert speaker.pending["first"] == 1
    assert speaker.pull(1.19) == ("first", b"decoded")
    assert speaker.pending["first"] == 0
    assert speaker.delays["first"] == pytest.approx([190])


def test_speaker_drains_one_packet_per_tick_across_replies():
    speaker = Speaker(0)
    for pts, rid in enumerate(("one", "two")):
        speaker.mark(pts, rid, 0)
        speaker.receive(pts, rid.encode(), .1)
    assert speaker.pull(.1) == ("one", b"one")
    assert speaker.pending["two"] == 1
    assert speaker.pull(.12) == ("two", b"two")
    assert speaker.pull(.14) is None
    assert speaker.delays == {"one": [100], "two": [120]}


@pytest.mark.parametrize("delay", [-1, float("inf"), float("nan")])
def test_speaker_invalid_delay(delay):
    with pytest.raises(ValueError):
        Speaker(delay)


def test_browser_progress_estimate_and_drain():
    clock = BrowserProgress()
    clock.mark(dict(reply_id="a", sent_ms=20, at_sample=4000), 1)
    assert clock.progress(1) == (None, .04)
    clock.mark(dict(reply_id="a", sent_ms=220, at_sample=8800), 1.2)
    report, retry = clock.progress(1.2)
    assert report == dict(type="live-playback", reply_id="a", played_ms=200, queued_ms=20, at_sample=8800)
    assert retry == .04
    report, retry = clock.progress(1.24, drained=True)
    assert report["played_ms"] == 220 and report["at_sample"] == 9760
    assert retry is None
    assert clock.progress(1.25) == (None, None)


def test_browser_interruption_and_new_reply():
    clock = BrowserProgress()
    clock.mark(dict(reply_id="a", sent_ms=20, at_sample=0), 1)
    report, retry = clock.progress(1.01, interrupted=True)
    assert (report["played_ms"], report["queued_ms"], retry) == (10, 0, None)
    clock.mark(dict(reply_id="b", sent_ms=20, at_sample=24000), 2)
    assert clock.progress(2) == (None, .04)
