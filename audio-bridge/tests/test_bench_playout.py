"""Check MeetingPlayout arithmetic without Sage or an audio device."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bench.playout import Playout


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
