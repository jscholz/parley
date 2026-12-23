import json
import wave
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from live_dump import LiveDump


def test_live_dump(tmp_path, monkeypatch):
    monkeypatch.setenv("PARLEY_LIVE_DUMP_DIR", str(tmp_path))
    clock = 42
    monkeypatch.setattr("live_dump.time.monotonic", lambda: clock)
    dump = LiveDump("peer", root=tmp_path)
    pcm = b"\x01\x02" * 480
    dump.record("mic", pcm)
    clock += .02
    dump.record("audio", pcm, "r")
    dump.record("text", "hello", "r")
    report = dict(type="live-playback", reply_id=1, played_ms=20, at_sample=480)
    dump.record("report", report)
    clock += .06
    dump.record("audio", pcm, "s")
    clock += 600
    dump.record("mic", pcm)
    dump.close()
    path = tmp_path / "peer"
    for name, expected in [("mic-as-sent", pcm), ("reference", bytes(960) + pcm + bytes(1920) + pcm)]:
        with wave.open(str(path / (name + ".wav"))) as f:
            assert f.getparams()[:3] == (1, 2, 24000)
            assert f.readframes(9999) == expected
    assert [json.loads(line) for line in (path / "replies.jsonl").read_text().splitlines()] == [
        dict(reply_id="r", start_ms=20, text="hello"), dict(reply_id="s", start_ms=80, text="")]
    assert json.loads((path / "playout.jsonl").read_text()) == dict(report, received_ms=20)
