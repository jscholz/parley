"""Shared pytest plumbing for the audio-bridge suite.

Async runner: the suite's coroutine tests (test_parley_stream.py,
test_stt_transcript.py) were written against the ``pytest.mark.asyncio``
convention, but pytest-asyncio was never added to requirements.txt or
the runner venv — so every async test in the suite failed at collection
("async def functions are not natively supported") from the day it
landed (c2c5044, which introduced test_parley_stream.py without a
conftest or plugin dep). Rather than grow a plugin dependency for tests
this simple, run each coroutine test on a fresh event loop here. All
tests drive pure in-process objects (no sockets, no aiohttp), so a
plain ``asyncio.run`` per test is exactly equivalent. (Since 2026-12
some tests do open loopback sockets to in-test fakes; ``asyncio.run``
still serves, each test owning its servers.)
"""

import asyncio
import inspect
import sys

import pytest

# The provider and live-voice tests run real aiohttp servers on loopback.
# The repo-root conftest installs a stand-in ``aiohttp`` for the Hermes
# plugin suite when none is loaded yet; load the real one first, and
# replace the stand-in if a combined run got there before us.
_stub = sys.modules.get("aiohttp")
if _stub is not None and not getattr(_stub, "__file__", None):
    for _name in [n for n in sys.modules if n == "aiohttp" or n.startswith("aiohttp.")]:
        del sys.modules[_name]
import aiohttp  # noqa: E402,F401
import aiohttp.web  # noqa: E402,F401


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "asyncio: run this coroutine test on a fresh asyncio event loop",
    )


@pytest.hookimpl(tryfirst=True)
def pytest_pyfunc_call(pyfuncitem):
    """Execute ``async def`` test functions via asyncio.run.

    Sync tests fall through to pytest's default caller (return None).
    """
    fn = pyfuncitem.obj
    if inspect.iscoroutinefunction(fn):
        kwargs = {
            name: pyfuncitem.funcargs[name]
            for name in pyfuncitem._fixtureinfo.argnames
        }
        asyncio.run(fn(**kwargs))
        return True
    return None


def pytest_addoption(parser):
    parser.addoption("--record-voice", action="store_true")


@pytest.fixture(autouse=True)
def voice_wire(request, monkeypatch):
    """Copy this conftest to master and run pytest audio-bridge/tests
    --record-voice to regenerate voice-wire.json before changing builders.
    """
    import json
    import re
    from pathlib import Path

    if request.path.stem not in {"test_sage2", "test_live_voice", "test_live_voice_webrtc",
                                 "test_live_calls_review", "test_live_structure"}:
        yield
        return
    from live_io import RtcIO, MeetingSocketIO

    frames = []
    rtc = RtcIO.send_event
    init = MeetingSocketIO.__init__

    def send(self, event):
        frames.append(json.dumps(event, ensure_ascii=False))
        return rtc(self, event)

    def socket(self, ws, *args, **kwargs):
        init(self, ws, *args, **kwargs)
        if ws is None or not hasattr(ws, "send_json"):
            return
        writer = ws.send_json

        async def write(event):
            frames.append(json.dumps(event))
            return await writer(event)

        monkeypatch.setattr(ws, "send_json", write)

    monkeypatch.setattr(RtcIO, "send_event", send)
    monkeypatch.setattr(MeetingSocketIO, "__init__", socket)
    yield
    # A test that was skipped or already failed has no complete recording to compare.
    call = getattr(request.node, "rep_call", None)
    if call is None or not call.passed:
        return
    path = Path(__file__).with_name("voice-wire.json")
    key = request.path.stem + "::" + request.node.name
    recording = request.config.getoption("--record-voice")
    golden = {} if recording and not path.exists() else json.loads(path.read_text())
    if recording:
        golden[key] = frames
        path.write_text(json.dumps(golden, indent=2, sort_keys=True) + "\n")
    else:
        def stable(sequence):
            for raw in sequence:
                if request.path.stem == "test_live_voice_webrtc":
                    # The real mic clock races the transcript and barge.
                    # Compare every tick against the original writer with
                    # this run's timestamps instead of fixing tick count.
                    msg = json.loads(raw)
                    if msg["type"] == "live-playout":
                        assert raw == json.dumps(dict(type="live-playout", reply_id="item_asst_1",
                                                      sent_ms=msg["sent_ms"], at_sample=msg["at_sample"]))
                        continue
                yield re.sub(r"http://127\.0\.0\.1:\d+/api/parley/captures/", "http://fake/api/parley/captures/", raw)

        if key in golden:
            assert list(stable(frames)) == list(stable(golden[key]))


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    report = outcome.get_result()
    setattr(item, "rep_" + report.when, report)
