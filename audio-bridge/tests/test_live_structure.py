"""Contracts shared by the two client connections."""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from live_context import LiveConfig, StartContext
from live_sinks import sinks_for
from live_io import FRAME_BYTES, MeetingSocketIO, RtcIO
from tts_bridge import PCMTrack


@pytest.mark.asyncio
@pytest.mark.parametrize("socket", [False, True])
async def test_connection_contract(socket):
    controls, audio, progress, tasks = [], [], [], []

    async def send_json(msg):
        controls.append(msg)

    async def send_bytes(data):
        audio.append(data[4:])

    if socket:
        io = MeetingSocketIO(SimpleNamespace(send_json=send_json, send_bytes=send_bytes), "test")
        tasks = [asyncio.create_task(coro) for coro in (io.states(), io.playback())]
    else:
        track = PCMTrack(sample_rate=24000, max_frames=10)
        track.on_frame = audio.append
        io = RtcIO(None, track, lambda _, msg: controls.append(msg) or True)

    try:
        io.progress(lambda item, data: progress.append((item, data)), True)
        assert io.send_event(dict(type="live-state", state="ready"))
        event = dict(type="live-delegation", state="started")
        assert io.send_event(event)
        io.play(bytes(FRAME_BYTES), item="cut")
        assert io.queued_frames() == 1
        io.cut()
        assert io.queued_frames() == 0
        pcm = b"x" * FRAME_BYTES
        io.play(pcm, item="heard")
        io.finish()
        assert progress == []
        if socket:
            async with asyncio.timeout(1):
                while not progress or event not in controls:
                    await asyncio.sleep(.001)
        else:
            await track.recv()
        assert event in controls
        assert progress == [("heard", pcm)]
        assert audio == [pcm]
        assert io.queued_frames() == 0
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.parametrize("save, meeting, capture, media, diagnostics, handover", [
    ("off", None, None, False, False, False),
    ("text", None, "text", False, False, True),
    ("full", None, "full", True, True, True),
    ("off", "Atlas", None, False, True, True),
])
def test_outputs(tmp_path, save, meeting, capture, media, diagnostics, handover):
    cfg = LiveConfig.from_env({"PARLEY_LIVE_DUMP_DIR": str(tmp_path)}, save=save, meeting=meeting)
    context = StartContext.admit(cfg, "test", {"capture_id": "cap_1_abcdef"},
                                 chat_id="chat", proxy_url="http://localhost")
    sinks = sinks_for(context)
    try:
        assert sinks.handover_allowed == handover
        assert bool(sinks.agent) == handover
        assert bool(sinks.lines) == handover
        assert bool(sinks.meeting) == bool(meeting)
        assert bool(sinks.recorder) == bool(capture)
        if sinks.recorder:
            assert sinks.recorder.text_only == (capture == "text")
        assert sinks.keep_audio == media
        assert sinks.keep_frames == (media or bool(meeting))
        assert sinks.dump.active == diagnostics
        assert bool(list(tmp_path.iterdir())) == diagnostics
    finally:
        sinks.dump.close()


POLICY = Path(__file__).resolve().parents[2] / "contracts" / "policy-fixtures.json"


@pytest.mark.parametrize("case", json.loads(POLICY.read_text()), ids=lambda case: case["description"])
def test_admitted_call_policy(case):
    cfg = LiveConfig.from_env({}, save=case["retention"])
    sinks = sinks_for(StartContext.admit(cfg, "test", {}, chat_id="chat"))
    assert sinks.handover_allowed == case["handoverAllowed"] == bool(sinks.agent)
    actual = "off" if not sinks.recorder else "text" if sinks.recorder.text_only else "full"
    assert actual == case["retention"]
    assert sinks.keep_frames == sinks.keep_audio == (actual == "full")


def test_session_boundaries():
    import ast
    root = Path(__file__).resolve().parents[1]
    for path in [*root.glob("*.py"), *root.glob("bench/*.py")]:
        if path.name == "live_session.py":
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if not isinstance(node, ast.Attribute) or not node.attr.startswith("_"):
                continue
            target = node.value
            name = getattr(target, "id", getattr(target, "attr", None))
            assert name not in {"session", "live", "live_session", "LiveSession", "VoiceSession"}, (
                path.name, node.lineno, node.attr
            )


def test_live_environment_is_read_only_at_admission():
    root = Path(__file__).resolve().parents[1]
    for path in [*root.glob("live_*.py"), root / "meeting_socket.py"]:
        if path.name != "live_context.py":
            assert "os.getenv" not in path.read_text(), path.name
            assert "os.environ" not in path.read_text(), path.name


@pytest.mark.asyncio
async def test_queued_profile_patches_compose_without_changing_admission(monkeypatch):
    import dispatch_listener
    from live_session import VoiceSession

    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "client")
    cfg = LiveConfig.from_env(save="off")
    context = StartContext.admit(cfg, "test", {"agentLabel": "Atlas"})
    monkeypatch.setenv("PARLEY_LIVE_ASSISTS", "server")
    peer = SimpleNamespace(peer_id="test")
    session = VoiceSession(context, RtcIO(peer, None, lambda *_: True), sinks_for(context))
    peer.live_session = session
    for patch in [dict(agentAliases=["Al"]), dict(agentAbout="Calendar")]:
        dispatch_listener._handle_inbound(peer, json.dumps(dict(type="agent-profile", **patch)))
    await asyncio.sleep(0)
    assert session.identity.aliases == ("Al",)
    assert session.identity.about == "Calendar"
    assert context.identity.aliases == () and context.identity.about == ""
    assert session.client
    assert not session.sinks.handover_allowed


@pytest.mark.asyncio
async def test_socket_sends_no_reply_audio_while_held():
    sent = []
    ws = SimpleNamespace(send_json=lambda msg: asyncio.sleep(0), send_bytes=lambda data: _record(sent, data))
    io = MeetingSocketIO(ws, "peer")
    io.ready.set()
    io.hold(True)
    io.play(b"\1" * FRAME_BYTES, item="a")
    task = asyncio.create_task(io.playback())
    await asyncio.sleep(.08)
    assert sent == []
    io.hold(False)
    io.play(b"\2" * FRAME_BYTES, item="a")
    await asyncio.sleep(.08)
    task.cancel()
    assert len(sent) == 1


async def _record(sent, data):
    sent.append(data)


def test_only_the_bridge_owned_connection_is_ended_by_the_bridge():
    assert MeetingSocketIO.ends_with_client and not RtcIO.ends_with_client
