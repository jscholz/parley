"""tools/realtime_probe.py against the fake Realtime server in auto mode:
a compliant server passes every check; a server that misbehaves gets the
matching FAIL lines and a non-zero exit status."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import wave

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..")))
sys.path.insert(0, os.path.abspath(os.path.join(HERE, "..", "tools")))

from fake_realtime import FakeRealtimeServer  # noqa: E402
from fakes import SECRET, serve, tone  # noqa: E402

import realtime_probe as probe  # noqa: E402


def _ws(base: str) -> str:
    return base.replace("http://", "ws://") + "/v1/realtime"


def _by_name(results):
    return {r.name: r for r in results}


@pytest.mark.asyncio
async def test_a_compliant_server_passes_every_check(tmp_path):
    wav = tmp_path / "speech16k.wav"
    with wave.open(str(wav), "wb") as w:   # 16 kHz input exercises the resampler
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(tone(16000, 0.6, freq=220))
    server = FakeRealtimeServer(auto=True)
    notes = []
    async with serve(server.routes) as base:
        results = await probe.run_probe(_ws(base), token=SECRET, wav=str(wav), timeout=3, pace=0, log=notes.append)
    got = _by_name(results)
    assert [r.name for r in results] == probe.CHECK_NAMES
    assert all(r.ok for r in results), [(r.name, r.detail) for r in results if not r.ok]
    assert "speech_stopped" in got["speech_started"].detail
    assert "conversation.item.added received" in got["image_item"].detail

    # What the server saw is what the bridge would send.
    assert server.connections[0]["headers"]["Authorization"] == f"Bearer {SECRET}"
    update = server.sent("session.update")[0]["session"]
    assert update["type"] == "realtime" and update["tools"][0]["name"] == "ask_agent"
    assert update["audio"]["input"]["format"] == {"type": "audio/pcm", "rate": 24000}
    # 0.6 s at 16 kHz arrives as 0.6 s at 24 kHz (+1.5 s silence).
    assert abs(len(server.audio) - int(24000 * 2 * 2.1)) <= 4800
    outputs = [e["item"] for e in server.sent("conversation.item.create") if e["item"]["type"] == "function_call_output"]
    assert json.loads(outputs[0]["output"]) == {"reply": probe.CANNED_REPLY}
    assert server.sent("conversation.item.truncate")[0]["content_index"] == 0
    assert server.sent("response.cancel")
    assert server.images()[0].startswith("data:image/jpeg;base64,/9j/")
    assert any(n.startswith("received: ") for n in notes)


@pytest.mark.asyncio
async def test_preview_event_names_pass_too():
    server = FakeRealtimeServer(auto=True, legacy=True)
    async with serve(server.routes) as base:
        results = await probe.run_probe(_ws(base), timeout=3, pace=0)
    assert all(r.ok for r in results), [(r.name, r.detail) for r in results if not r.ok]


@pytest.mark.asyncio
async def test_failures_are_reported_per_check():
    server = FakeRealtimeServer(auto=True, acknowledge=False, reject_images=True, call_tools=False)
    async with serve(server.routes) as base:
        got = _by_name(await probe.run_probe(_ws(base), timeout=0.5, pace=0))
    assert not got["session"].ok and "no session.updated" in got["session"].detail
    assert not got["function_call"].ok and got["function_call"].detail.startswith("model did not call ask_agent")
    assert not got["image_item"].ok and "input_image is not supported" in got["image_item"].detail
    # The rest of the conversation still worked.
    for name in ("speech_started", "output_audio", "response_done", "cancel_truncate"):
        assert got[name].ok, (name, got[name].detail)


@pytest.mark.asyncio
async def test_a_refused_key_fails_the_connection_and_every_check():
    server = FakeRealtimeServer(refuse=401)
    async with serve(server.routes) as base:
        results = await probe.run_probe(_ws(base), token="bad", timeout=1, pace=0)
    assert results[0].detail == "handshake refused: HTTP 401"
    assert not any(r.ok for r in results)
    assert all(r.detail.startswith("not run") for r in results[1:])


def _main_in_thread(argv):
    # main() runs its own event loop; the fake server needs this one.
    return asyncio.get_running_loop().run_in_executor(None, probe.main, argv)


@pytest.mark.asyncio
async def test_cli_exit_status_and_output(capsys):
    async with serve(FakeRealtimeServer(auto=True).routes) as base:
        code = await _main_in_thread(["--url", _ws(base), "--timeout", "1"])
    out = capsys.readouterr().out
    assert code == 0
    assert "PASS             session" in out
    assert "6/6 required checks passed, 3/3 optional" in out and "-> OK" in out

    async with serve(FakeRealtimeServer(auto=True, call_tools=False).routes) as base:
        code = await _main_in_thread(["--url", base + "/v1/realtime", "--timeout", "0.5", "--json"])
    report = json.loads(capsys.readouterr().out)
    assert code == 1 and report["ok"] is False
    fc = next(c for c in report["checks"] if c["name"] == "function_call")
    assert fc == {"name": "function_call", "ok": False, "required": True,
                  "detail": "model did not call ask_agent within 0.5 s"}


@pytest.mark.asyncio
async def test_an_optional_failure_does_not_fail_the_run():
    async with serve(FakeRealtimeServer(auto=True, reject_images=True).routes) as base:
        code = await _main_in_thread(["--url", _ws(base), "--timeout", "0.5"])
    assert code == 0


def test_cli_rejects_missing_url_and_bad_wav(tmp_path, capsys):
    with pytest.raises(SystemExit) as exc:
        probe.main([])
    assert exc.value.code == 2
    bad = tmp_path / "8bit.wav"
    with wave.open(str(bad), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(1)
        w.setframerate(16000)
        w.writeframes(b"\x80" * 160)
    assert probe.main(["--url", "ws://127.0.0.1:9/v1/realtime", "--wav", str(bad)]) == 2
    assert "need 16-bit PCM" in capsys.readouterr().err


def test_wav_is_resampled_to_24k_mono(tmp_path):
    path = tmp_path / "stereo.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(16000)
        mono = tone(16000, 0.5)
        w.writeframes(b"".join(mono[i:i + 2] * 2 for i in range(0, len(mono), 2)))
    pcm = probe.read_wav(str(path))
    assert len(pcm) == 24000 * 2 // 2
    from fakes import dominant_hz
    assert abs(dominant_hz(pcm, 24000) - 440) < 5
