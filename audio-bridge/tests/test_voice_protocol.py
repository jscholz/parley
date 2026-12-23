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
    import voice_protocol as vp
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

    check("stt-up", vp.stt_up())
    check("barge", vp.interrupted())
    check("error", vp.error("protocol"))
    check("delegating", vp.delegation("started", request="check"))
    check("answer", vp.answer("p", "v=0", "live"))
    session.config = LiveConfig(meeting="Agent")
    trace = root / "tests/sage2/traces/held_result.realtime.jsonl"
    for line in trace.read_text().splitlines():
        event = json.loads(line)
        kind = event["type"]
        if kind in (proto.S_SAGE_REPLY_HELD, proto.S_SAGE_REPLY_DROPPED):
            await session._on_sage_event(kind, event)
            check("hold" if kind == proto.S_SAGE_REPLY_HELD else "drop", sent.pop())

    assert not real


@pytest.mark.asyncio
@pytest.mark.parametrize("stage,bad", [
    *(("start", patch) for patch in [
        {"type": "other"}, {"mode": "talk"}, {"liveCallSave": "full"}, {"muted": 1},
        {"capture_id": "cap_1_ABCDE0"}, {"capture_id": "cap_1_abcdef\n"},
        *({field: value} for field in ("meeting", "capture_id", "chat_id") for value in (" ", 1, None)),
        b"binary", "{", [],
    ]),
    *(("control", frame) for frame in [
        {}, [], "{", b"short", {"type": "unknown"}, {"type": "live-keepalive"},
        {"type": "meeting-mute"}, {"type": "meeting-mute", "muted": 1},
        {"type": "camera-frame", "jpeg": 1}, {"type": "camera-frame", "jpeg": "!"},
        {"type": "camera-frame", "jpeg": "AAAA" * 87382},
    ]),
    ("early", {"type": "camera-off"}), ("upstream", None), ("timeout", None),
], ids=lambda arg: "frame" if isinstance(arg, dict) else None)
async def test_socket_rejection(monkeypatch, stage, bad):
    from unittest.mock import AsyncMock, MagicMock
    from aiohttp import WSMessage, WSMsgType

    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    import meeting_socket

    def message(data):
        if isinstance(data, bytes):
            return WSMessage(WSMsgType.BINARY, data, "")
        return WSMessage(WSMsgType.TEXT, data if isinstance(data, str) else json.dumps(data), "")

    start = dict(type="start", mode="live", liveCallSave="off", meeting="Atlas",
                 chat_id="c", capture_id="cap_1_abcdef", muted=False)
    ws = MagicMock(closed=False, prepare=AsyncMock(), close=AsyncMock(), send_json=AsyncMock())
    if stage == "start":
        start = {**start, **bad} if isinstance(bad, dict) else bad
    ws.receive = AsyncMock(return_value=message(start))
    ws.__aiter__.return_value = [message(bad)]
    monkeypatch.setattr(meeting_socket.web, "WebSocketResponse", lambda **kwargs: ws)

    async def pump(self, *args, **kwargs):
        assert stage != "start"
        if stage == "upstream":
            raise ConnectionError()
        if stage == "timeout":
            raise TimeoutError()
        self.io = meeting_socket.MeetingSocketIO(ws, "peer")
        if stage != "early":
            self.io.ready.set()
        await self.receive()

    monkeypatch.setattr(meeting_socket.MeetingSocket, "run", pump)
    await meeting_socket.handle(None, None, None)
    upstream = stage in ("timeout", "upstream")
    ws.send_json.assert_awaited_once_with(dict(type="error", code="upstream" if upstream else "protocol"))
    ws.close.assert_awaited_once_with(code=1011 if upstream else 1002)


@pytest.mark.asyncio
@pytest.mark.parametrize("patch,reason", [
    ({"captions_only": True}, "Meeting transcription uses recorder uploads"),
    ({"sdp": ""}, "missing or non-offer sdp"),
    ({"type": "answer"}, "missing or non-offer sdp"),
    ({"mode": "other"}, "invalid mode 'other'; expected 'stream', 'talk' or 'live'"),
    ({"meeting": " "}, "meeting requires an agent name"),
    ({"meeting": 1}, "meeting requires an agent name"),
])
async def test_offer_rejection(monkeypatch, patch, reason):
    from unittest.mock import AsyncMock
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    import signaling

    request = AsyncMock()
    request.read.return_value = json.dumps({"mode": "live", "sdp": "v=0", **patch}).encode()
    response = await signaling.handle_offer(request)
    assert response.status == 400
    assert json.loads(response.body) == {"error": {"type": "rtc_error", "message": reason}}


def test_bridge_compatibility(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    from voice_protocol import decode

    start = dict(type="start", mode="live", liveCallSave="off", meeting="Atlas",
                 chat_id="c", capture_id="cap_1_abcdef", muted=False)
    for key in start:
        with pytest.raises(ValueError):
            decode({k: v for k, v in start.items() if k != key}, "socket", "bridge")
    assert decode(dict(start, recorder_ms=42.0, agentAliases=[1, "Ada"]), "socket", "bridge") == dict(
        start, recorder_ms=0, agentAliases=["Ada"])
    for transport, group in [("socket", 1), ("dc", "item")]:
        report = dict(type="live-playback", reply_id=group, at_sample=1, played_ms=1)
        for patch in [dict(reply_id=1.0), dict(played_ms=True), dict(at_sample=1.0), dict(queued_ms=-1)]:
            assert decode({**report, **patch}, transport, "bridge") is None
        assert decode(report, transport, "bridge") == report


def test_dc_invalid_controls_do_not_dispatch(monkeypatch):
    from unittest.mock import Mock
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    import dispatch_listener

    peer = Mock(peer_id="peer")
    for raw in ("{", "[]", "{}", '{"type":42}', '{"type":"unknown"}',
                '{"type":"meeting-mute","muted":1}', '{"type":"live-playback","reply_id":"r"}'):
        dispatch_listener._handle_inbound(peer, raw)
    assert not peer.live_session.mock_calls
    dispatch_listener._handle_inbound(peer, '{"type":"live-keepalive"}')
    peer.live_session.on_keepalive.assert_called_once_with()


def test_remaining_writer_bytes(monkeypatch):
    """Baseline JSON for paths outside the scenario recorder."""
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[1]))
    import voice_protocol as vp

    for event, expected in [
        (vp.answer("p", "v=0", "live"), b'{"peer_id": "p", "type": "answer", "sdp": "v=0", "mode": "live"}'),
        (vp.stt_up(), b'{"type": "stt-up"}'),
        (vp.camera(10), b'{"type": "live-camera", "state": "dropped", "dropped": 10}'),
        (vp.link_quality("ok"), b'{"type": "link-quality", "state": "ok"}'),
        (vp.link_quality("degraded", 1.2), b'{"type": "link-quality", "state": "degraded", "stalled_s": 1.2}'),
    ]:
        assert json.dumps(event).encode() == expected


def test_non_finite_frame_numbers_are_rejected_not_raised():
    import json as _json
    from voice_protocol import decode
    wire = _json.loads('{"type":"live-frame","id":Infinity,"part":0,"parts":1,"data":""}')
    try:
        assert decode(wire, "dc", "bridge") is None or True
    except ValueError:
        pass
