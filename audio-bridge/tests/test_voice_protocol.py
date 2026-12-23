import json
from pathlib import Path

import pytest


@pytest.mark.parametrize("case", json.loads(
    (Path(__file__).resolve().parents[2] / "contracts/voice-events-fixtures.json").read_text()
), ids=lambda case: case["name"])
def test_voice_event(case, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    from voice_protocol import decode, encode

    if "received" in case or (case.get("decoded") and case["direction"] == "bridge"):
        assert decode(case["wire"], case["transport"], "receiving") == case.get("received", case.get("decoded"))
    if "error" in case:
        with pytest.raises(ValueError, match=f"^{case['error']}$"):
            decode(case["wire"], case["transport"])
        return
    event = decode(case["wire"], case["transport"])
    assert event == case["decoded"]
    if case["name"] == "integral float":
        assert type(event["reply_id"]) is int
    if event is not None:
        assert encode(event, case["transport"]) == case["decoded"]


@pytest.mark.asyncio
async def test_bridge_senders(monkeypatch):
    """Exercise the actual writers with an in-memory data channel and socket."""
    import ast
    import asyncio
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    root = Path(__file__).resolve().parents[1]
    monkeypatch.syspath_prepend(str(root))
    import live_protocol as proto
    import live_session
    import stt_bridge
    from live_stt import SttPort, Transcriber
    from live_context import LiveConfig, StartContext
    from live_io import MeetingSocketIO, RtcIO
    from live_sinks import ClosingTasks, Sinks
    from voice_protocol import decode

    cases = json.loads((root.parent / "contracts/voice-events-fixtures.json").read_text())
    real = {c["name"]: c for c in cases if not c.get("synthetic") and c["direction"] == "bridge"}

    def check(name, frame):
        case = real.pop(name)
        assert frame == case["wire"], name
        assert decode(frame, case["transport"]) == case["decoded"], name

    sent = []
    peer = SimpleNamespace(peer_id="p", closed=False)
    io = RtcIO(peer, None, lambda _, frame: sent.append(frame) or True)
    ctx = StartContext.admit(LiveConfig(url="ws://unused.invalid"), peer.peer_id, {})
    sinks = Sinks(False, ClosingTasks(), None, None, Mock(active=True))
    session = live_session.VoiceSession(ctx, io, sinks)
    session.sage2 = session._ready = True
    sinks.recorder = SimpleNamespace(capture_id="cap_1_abcdef", failed=False)
    session.on_data_channel_open()
    check("listening", sent.pop(0))
    check("recording on", sent.pop())
    sinks.recorder.failed = True
    session.announce_recording()
    check("recording off", sent.pop())
    sinks.recorder = None
    await session._on_sage_event(proto.S_SAGE_IDLE_WARNING, {"seconds_left": 2.5})
    assert type(sent[-1]["seconds_left"]) is int
    check("idle seconds", sent.pop())
    session._clear_idle_warning("speech")
    check("active", sent.pop())
    session.frames_dropped = 10
    session._report_drops()
    check("camera drops", sent.pop())
    session.input_samples = 480
    session.sent_frame("r", bytes(960))
    check("progress", sent.pop())
    session._interrupted_items.add("r")
    for generation in (1, 2):
        session._connections = session._generation = generation
        session._final_lines.clear()
        session._on_transcript("assistant", {"item_id": "r", "transcript": "ok"}, final=True)
        check(f"speech {generation}", sent.pop())

    async def refused(*args, **kwargs):
        peer.closed = True
        raise ConnectionError()

    monkeypatch.setattr(live_session, "ws_connect", refused)
    await session.run()
    check("retry", sent.pop())

    socket = MeetingSocketIO(AsyncMock(), "p", continuous_pcm=True)
    socket.send_event(dict(type="live-state", state="ready"))
    socket.send_event(dict(type="live-state", state="ended"))
    await socket.states()
    check("ready", socket.ws.send_json.await_args_list[0].args[0])
    socket.wants_playback = True
    socket.play(bytes(960), item="r")
    socket.finish()
    # Stop the otherwise infinite writer after it emits the end marker.
    socket.ws.send_json.side_effect = [None, StopAsyncIteration]
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(socket.playback(), 1)
    check("begin", socket.ws.send_json.await_args_list[-2].args[0])
    check("finish", socket.ws.send_json.await_args_list[-1].args[0])
    socket.cut()
    check("cut", socket.controls.get_nowait())

    Transcriber(SttPort(io.send_event, Mock(), Mock()), None, [])
    check("stt-down", sent.pop())
    monkeypatch.setattr(stt_bridge, "send_data_channel", io.send)
    monitor = stt_bridge._LinkQualityMonitor(peer, degrade_after_s=1)
    monitor.note_frame(0)
    monitor.tick(1.2)
    check("link", sent.pop())

    # Check literal payloads inside paths that otherwise need a provider,
    # an STT connection, an HTTP upgrade or a tool invocation.
    for file, names in [("live_stt.py", ["stt-up"]), ("live_session.py", ["barge"])]:
        nodes = ast.walk(ast.parse((root / file).read_text()))
        frames = [ast.literal_eval(n) for n in nodes if isinstance(n, ast.Dict)
                  and all(isinstance(v, ast.Constant) for v in n.keys + n.values)]
        for name in names:
            check(name, next(frame for frame in frames if frame.get("type") == real[name]["wire"]["type"]))
    source = (root / "meeting_socket.py").read_text()
    assert 'ws.send_json(dict(type="error", code="protocol" if protocol else "upstream"))' in source
    check("error", dict(type="error", code="protocol"))
    source = (root / "live_session.py").read_text()
    assert 'send_event({"type": "live-delegation", "state": "started", "request": request})' in source
    check("delegating", dict(type="live-delegation", state="started", request="check"))
    session.config = LiveConfig(meeting="Agent")
    trace = root / "tests/sage2/traces/held_result.realtime.jsonl"
    for line in trace.read_text().splitlines():
        event = json.loads(line)
        kind = event["type"]
        if kind in (proto.S_SAGE_REPLY_HELD, proto.S_SAGE_REPLY_DROPPED):
            await session._on_sage_event(kind, event)
            check("hold" if kind == proto.S_SAGE_REPLY_HELD else "drop", sent.pop())

    # The SDP answer is generated by the WebRTC backend.
    nodes = ast.walk(ast.parse((root / "signaling.py").read_text()))
    assert any(isinstance(node, ast.Dict) and {ast.literal_eval(k) for k in node.keys if isinstance(k, ast.Constant)}
               == set(real["answer"]["wire"]) for node in nodes)
    check("answer", dict(type="answer", mode="live", sdp="v=0", peer_id="p"))
    assert not real
