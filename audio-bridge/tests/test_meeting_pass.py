import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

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
