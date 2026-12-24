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
        if socket:
            marker = next(msg for msg in controls if msg["type"] == "live-reply")
            state = io.observe(reply=marker["reply_id"], item="heard")
            assert state.reply_item == "heard" and state.in_flight and not state.current
            assert io.playback_report(marker)["reply_id"] == "heard"
            assert io.playback_report(dict(reply_id=True)) is None
        else:
            assert io.observe().samples == len(pcm) // 2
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
        # 2026-12-24: on a text-only call the agent was asked what the camera
        # showed and never got the picture. A frame may ride a hand-over on
        # every call that can hand over, whether or not media is kept.
        if sinks.recorder:
            sinks.recorder.add_frame = lambda jpeg, t_ms: True
        assert sinks.frame(b"jpeg", 0) == handover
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


def boundary_errors(source, module):
    """Follow constructors, annotations, member paths and local aliases."""
    import ast

    tree = ast.parse(source)
    roles = dict(VoiceSession="session", LiveSession="session", VoiceIO="io", RtcIO="io",
                 MeetingSocketIO="io", Sinks="sinks", sinks_for="sinks", BridgeLink="link",
                 live="session", live_session="session")
    owners = dict(io="live_io", sinks="live_sinks", link="live_assist", session="live_session")
    roles.update({key: key for key in owners})
    forbidden = {
        "io": {"grouped_replies", "continuous_pcm", "ready", "reply_items", "drop",
               "track", "groups", "item"},
        "link": {"assist", "stt", "calls", "incoming"},
        "sinks": {"dump", "agent", "closing"},
    }

    class Check(ast.NodeVisitor):
        def __init__(self):
            self.names = roles.copy()
            self.errors = []

        def role(self, expr):
            if isinstance(expr, ast.Call):
                expr = expr.func
            if isinstance(expr, ast.Subscript):
                return self.role(expr.slice)
            if isinstance(expr, ast.BinOp) and isinstance(expr.op, ast.BitOr):
                return self.role(expr.left) or self.role(expr.right)
            if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                return roles.get(expr.value)
            if isinstance(expr, ast.Name):
                return self.names.get(expr.id)
            if isinstance(expr, ast.Attribute):
                return roles.get(expr.attr)

        def visit_ImportFrom(self, node):
            for name in node.names:
                if name.name in roles:
                    self.names[name.asname or name.name] = roles[name.name]

        def visit_FunctionDef(self, node):
            outer = self.names
            self.names = outer.copy()
            for arg in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
                if kind := self.role(arg.annotation):
                    self.names[arg.arg] = kind
            self.generic_visit(node)
            self.names = outer

        visit_AsyncFunctionDef = visit_FunctionDef

        def visit_Assign(self, node):
            kind = self.role(node.value) or self.role(getattr(node, "annotation", None))
            for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                if kind and isinstance(target, ast.Name):
                    self.names[target.id] = kind
            self.generic_visit(node)

        visit_AnnAssign = visit_NamedExpr = visit_Assign

        def visit_Call(self, node):
            if (isinstance(node.func, ast.Name) and node.func.id in {"getattr", "setattr", "hasattr"}
                    and len(node.args) >= 2 and isinstance(node.args[1], ast.Constant)):
                self.check_access(node.args[0], node.args[1].value, node.lineno)
            self.generic_visit(node)

        def visit_Attribute(self, node):
            self.check_access(node.value, node.attr, node.lineno, isinstance(node.ctx, ast.Store))
            self.generic_visit(node)

        def check_access(self, value, attr, line, writing=False):
            kind = self.role(value)
            if isinstance(value, ast.Name) and value.id == "stt_bridge" and attr == "_send_data_channel":
                self.errors.append(f"{module}:{line} stt_bridge.{attr}")
            if kind and module != owners[kind] and (
                attr.startswith("_") or attr in forbidden.get(kind, ())
                or kind == "io" and attr == "closed" and (writing or module == "meeting_socket")
            ):
                self.errors.append(f"{module}:{line} {kind}.{attr}")

    check = Check()
    check.visit(tree)
    return check.errors


def test_session_boundaries():
    root = Path(__file__).resolve().parents[1]
    errors = [error for path in root.rglob("*.py") if "tests" not in path.relative_to(root).parts
              for error in boundary_errors(path.read_text(), path.stem)]
    assert not errors, "\n" + "\n".join(sorted(errors))


def test_boundary_aliases():
    source = """
def check(client: VoiceSession, port: BridgeLink | None):
    getattr(port, "stt")
    other = client
    output = other.sinks
    output._close()
    other.io._send()
    other.link._feed()
    other._reset()
"""
    assert len(boundary_errors(source, "consumer")) == 5
    assert len(boundary_errors(source, "live_session")) == 4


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


@pytest.mark.asyncio
@pytest.mark.parametrize("attached", [False, True])
async def test_meeting_document_metadata_requires_agent(monkeypatch, attached):
    import live_sinks
    from unittest.mock import AsyncMock

    post = AsyncMock()
    monkeypatch.setattr(live_sinks, "post_meeting_reply", post)
    cfg = LiveConfig.from_env({}, meeting="test", save="off")
    context = StartContext.admit(cfg, "peer", {"capture_id": "cap_1_abcdef"},
                                 proxy_url="/proxy", chat_id="chat" if attached else None)
    agent = SimpleNamespace(append_spoken=AsyncMock())
    sinks = sinks_for(context, live_sinks.SinkDeps(lambda *_: agent))
    meta = {"kind": "line"}
    sinks.line(live_sinks.SpokenLine("assistant", "item", "hello", False, 0, "", meta))
    await sinks.drain()
    post.assert_awaited_once()
    entry = post.await_args.args[2]
    assert entry["item_id"] == "peer:item"
    if attached:
        assert entry["live_ask"] == agent.append_spoken.await_args.args[0]["live_ask"] == meta
    else:
        assert "live_ask" not in entry
        agent.append_spoken.assert_not_awaited()


@pytest.mark.asyncio
async def test_drain_includes_followup_writes_and_isolates_apps():
    from live_sinks import ClosingTasks

    closing, other = ClosingTasks(), ClosingTasks()
    pending = asyncio.get_running_loop().create_future()
    other.background(pending)
    writes = []

    async def close():
        closing.background(_record(writes, "final"))

    closing.background(close())
    try:
        async with asyncio.timeout(1):
            await closing.drain()
        assert writes == ["final"]
        assert not pending.done()
    finally:
        pending.cancel()
        await other.drain()


def test_client_codec_boundary():
    import ast
    import voice_protocol

    root = Path(__file__).resolve().parents[1]
    errors = []
    for path in [*root.glob("live_*.py"), *(root / name for name in
                 ("stt_bridge.py", "dispatch_listener.py", "meeting_socket.py", "signaling.py"))]:
        tree = ast.parse(path.read_text())
        for node in ast.walk(tree):
            values = []
            if isinstance(node, ast.Dict):
                values = [v for k, v in zip(node.keys, node.values) if getattr(k, "value", None) == "type"]
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "dict":
                values = [kw.value for kw in node.keywords if kw.arg == "type"]
            if any(isinstance(v, ast.Constant) and isinstance(v.value, str)
                   and voice_protocol._fields(v.value, "dc") for v in values):
                errors.append(f"{path.name}:{node.lineno} builder")

            # Provider events and SSE chunks also carry a type. Check client
            # ingress modules and the client message variables elsewhere.
            if isinstance(node, ast.Subscript):
                obj, key = node.value, node.slice
            elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                  and node.func.attr == "get" and node.args):
                obj, key = node.func.value, node.args[0]
            else:
                continue
            if isinstance(key, ast.Constant) and key.value == "type" and (
                path.stem in {"meeting_socket", "dispatch_listener", "signaling", "live_io"}
                or isinstance(obj, ast.Name) and obj.id in {"msg", "payload", "report", "start", "frame"}
            ):
                errors.append(f"{path.name}:{node.lineno} type read")
    assert not errors, errors


def test_client_echo_claim_can_be_distrusted():
    # 2026-12-24: an iPhone on speaker declared its echo cancelled, the voice
    # server trusted it, and the agent kept interrupting itself on its own voice.
    for value, trusted in (("", True), ("1", True), ("0", False), ("off", False)):
        cfg = LiveConfig.from_env({"PARLEY_LIVE_TRUST_CLIENT_ECHO": value})
        ctx = StartContext.admit(cfg, "p", {"echoCancelled": True})
        assert ctx.echo_cancelled is trusted


def test_decision_callback_ignores_other_notified_events():
    # 2026-12-24: in shadow mode every comparison reached this callback and raised KeyError('decision').
    import live_assist
    link = live_assist.BridgeLink.__new__(live_assist.BridgeLink)
    link.requests = {}
    link.decision({"type": "assist.audit_shadow", "utterance_id": "u1", "separate": "tool", "merged": "leave"})
    link.decision({"type": "assist.decision", "utterance_id": "u2", "decision": "delegate", "reason": "supervisor", "query": "q"})
    assert link.requests == {"u2": "q"}


def test_unit_diagnostics_flag_late_seconds_and_unprompted_replies(caplog):
    import logging
    from live_session import VoiceSession
    session = VoiceSession.__new__(VoiceSession)
    session.context = SimpleNamespace(peer_id="p")
    session._owed, session._noted_reply = False, None
    with caplog.at_level(logging.INFO, logger="live_voice"):
        session._note_unit(dict(seq=1, compute=0.4, waited=0.1, action="speak", reply_id="item_1", evidence={}))
        session._note_unit(dict(seq=2, compute=0.8, waited=0.3, action="listen", user_speaking=True))
        session._note_unit(dict(seq=3, compute=0.2, action="speak", reply_id="item_2", evidence={}))
    text = caplog.text
    assert "reply item_1 began: prompted=False" in text
    assert "unit 2 late" in text
    assert "reply item_2 began: prompted=True" in text


def test_spoken_answer_is_short_and_detail_stays_on_screen():
    from live_text import MAX_SPOKEN_RESULT_CHARS, spoken
    answer = "Your next meeting is the stand-up at noon.\n\nDETAIL:\n- recurring entry\n- calendar: work"
    assert spoken(answer) == "Your next meeting is the stand-up at noon."
    long = "First sentence here. " * 40
    out = spoken(long)
    assert len(out) <= MAX_SPOKEN_RESULT_CHARS and out.endswith("…") and out.rstrip("…").endswith(".")
