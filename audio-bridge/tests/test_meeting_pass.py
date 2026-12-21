import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from meeting_pass import MeetingPass
from stt_bridge import _send_data_channel


def test_settled_ranges_exclude_assistant_and_preserve_newer_audio():
    async def run():
        sent = []
        peer = SimpleNamespace(extra={}, closed=False, meeting_task=None,
                               data_channel=SimpleNamespace(send=lambda s: sent.append(json.loads(s))))
        stt = SimpleNamespace(transcribe=AsyncMock(side_effect=["better", RuntimeError(), ""]))
        rolling = peer.extra["meeting_pass"] = MeetingPass(peer, 10, stt.transcribe, _send_data_channel)

        def say(role="user"):
            _send_data_channel(peer, dict(type="live-transcript", role=role, is_final=True, text="words"))

        rolling.append(b"a" * 100)
        say()
        say("assistant")
        rolling.append(b"b" * 100)
        say()
        rolling.append(b"c" * 180)
        say()
        assert peer.meeting_task is None
        rolling.append(b"c" * 20)
        await peer.meeting_task
        assert stt.transcribe.call_args.args[0][44:] == b"a" * 100 + b"b" * 100
        assert sent[-1] == dict(type="meeting-correction", first=0, stop=2, text="better")
        rolling.append(b"d" * 20)
        say()
        rolling.append(b"e" * 200)
        await peer.meeting_task
        assert stt.transcribe.call_args.args[0][44:] == b"c" * 200 + b"d" * 20
        say()
        rolling.append(b"f" * 200)
        await peer.meeting_task
        assert len([e for e in sent if e["type"] == "meeting-correction"]) == 1
        rolling.append(b"x" * 1300)
        assert not rolling.audio
        say()
        assert rolling.first == rolling.count
    asyncio.run(run())


def test_close_drops_pcm_and_cancels_inflight_batch():
    from peer import PeerSession

    async def run():
        peer = PeerSession(peer_id="meeting", mode="live", pc=SimpleNamespace(close=AsyncMock()))
        sent = []
        started = asyncio.Event()

        async def batch(audio, mime):
            started.set()
            await asyncio.Event().wait()

        rolling = peer.extra["meeting_pass"] = MeetingPass(peer, 10, batch, lambda _, e: sent.append(e))
        rolling.append(b"a" * 200)
        rolling.final()
        rolling.append(b"b" * 200)
        await asyncio.wait_for(started.wait(), 1)
        await peer.close()
        assert peer.meeting_task.cancelled()
        assert "meeting_pass" not in peer.extra
        assert not sent
    asyncio.run(run())


def test_capture_posts_even_without_channel_and_maps_window_speakers():
    from aiohttp import web
    from fakes import serve
    from meeting_lines import MeetingLines

    async def run():
        bodies = []

        async def receive(request):
            bodies.append(await request.json())
            return web.json_response({"ok": True})

        def routes(app):
            app.router.add_post("/api/parley/captures/cap_1_abcdef/lines", receive)

        async with serve(routes) as proxy:
            sink = MeetingLines(proxy, "cap_1_abcdef", "peer", 9000, 0)
            sink.now = iter([9000, 14000, 19000, 24000, 29000]).__next__
            peer = SimpleNamespace(extra={}, closed=False, meeting_task=None, data_channel=None)
            batch = AsyncMock(side_effect=[
                [{"speaker": n, "start": i * 5, "text": "fixed"} for i, n in enumerate(ids)]
                for ids in [(1, 0), (0, 1)]
            ])
            rolling = peer.extra["meeting_pass"] = MeetingPass(peer, 10, batch, None, sink)
            for window in range(2):
                for speaker in ("0", "1"):
                    rolling.append(b"a" * 100)
                    if peer.meeting_task:
                        await peer.meeting_task
                    for final in (False, True):
                        _send_data_channel(peer, dict(type="transcript", role="user",
                                                      is_final=final, speaker=speaker, text="raw"))
                if window:
                    rolling.append(b"b" * 200)
                if peer.meeting_task:
                    await peer.meeting_task
                if sink.worker:
                    await sink.worker
            assert len(bodies) == 6
            assert bodies[0]["lines"][0] == dict(text="raw", speaker=1, t_ms=9000, end_ms=14000)
            fixes = [b for b in bodies if b["replace"]]
            assert [(b["first"], b["stop"]) for b in fixes] == [(0, 2), (2, 4)]
            for fix in fixes:
                assert [l["speaker"] for l in fix["lines"]] == [1, 2]
                assert all(l["text"] == "fixed" for l in fix["lines"])

    asyncio.run(run())
