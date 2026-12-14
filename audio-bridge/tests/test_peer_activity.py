"""A call in progress must never be swept as idle.

peer.PeerRegistry tears down any peer whose `last_active` is older than
PEER_TTL_SECONDS (600 s), checking once a minute. Until this fix the
only thing that refreshed `last_active` was a POST /v1/rtc/ice — which
stops arriving a second or two after the call connects. So every call,
however busy, was closed about ten minutes in.

What must count as activity:

  * inbound mic frames (throttled, not one clock write per frame),
  * any well-formed data-channel message from the client,
  * outbound TTS.

And the sweep must still remove a peer that shows none of them.

Fakes only: no aiortc, no sockets, no PyAV (the resampler is stubbed).
"""

import asyncio
import json
import os
import sys
import time
import types

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import dispatch_listener
import peer as peer_mod
import stt_bridge
import tts_bridge


class _FakePC:
    def __init__(self):
        self.closed = False

    async def close(self):
        self.closed = True


def _peer(mode="talk"):
    return peer_mod.PeerSession(peer_id="activity-test-0001", mode=mode, pc=_FakePC())


def _age(p, seconds):
    """Pretend the peer was last active *seconds* ago."""
    p.last_active = time.time() - seconds


# ── The sweep itself ──────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_sweep_removes_a_peer_with_no_activity():
    reg = peer_mod.PeerRegistry()
    p = _peer()
    await reg.add(p)
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    await reg._sweep_once()
    assert p.closed and p.pc.closed, "a dead peer must still be swept"
    assert p.peer_id not in reg._peers


@pytest.mark.asyncio
async def test_sweep_keeps_a_peer_that_was_touched():
    reg = peer_mod.PeerRegistry()
    p = _peer()
    await reg.add(p)
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    p.touch()
    await reg._sweep_once()
    assert not p.closed
    assert p.peer_id in reg._peers


# ── Inbound mic frames ────────────────────────────────────────────────

class _FakeResampled:
    def to_ndarray(self):
        return self

    def tobytes(self):
        return bytes(640)


class _FakeResampler:
    def __init__(self, **_kw):
        pass

    def resample(self, _frame):
        return [_FakeResampled()]


def _stub_av(monkeypatch):
    """_pump_audio imports av.audio.resampler lazily; hand it a stub."""
    av = types.ModuleType("av")
    av_audio = types.ModuleType("av.audio")
    av_res = types.ModuleType("av.audio.resampler")
    av_res.AudioResampler = _FakeResampler
    av.audio = av_audio
    av_audio.resampler = av_res
    monkeypatch.setitem(sys.modules, "av", av)
    monkeypatch.setitem(sys.modules, "av.audio", av_audio)
    monkeypatch.setitem(sys.modules, "av.audio.resampler", av_res)


class _FakeInboundTrack:
    """Yields *n* frames, then ends the way aiortc does (an exception)."""

    def __init__(self, n):
        self.left = n

    async def recv(self):
        if self.left <= 0:
            raise RuntimeError("track ended")
        self.left -= 1
        await asyncio.sleep(0)
        return object()


async def _pump(p, frames):
    q = asyncio.Queue(maxsize=stt_bridge.MAX_PCM_QUEUE)
    await stt_bridge._pump_audio(_FakeInboundTrack(frames), q, p)


@pytest.mark.asyncio
async def test_mic_frames_keep_the_call_alive(monkeypatch):
    """THE regression: ten minutes of audio, and the peer still looked
    idle to the sweep."""
    _stub_av(monkeypatch)
    reg = peer_mod.PeerRegistry()
    p = _peer()
    await reg.add(p)
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)

    await _pump(p, 5)

    assert time.time() - p.last_active < 5, (
        "inbound mic audio did not refresh last_active — a live call is "
        "swept ten minutes after its last /ice request"
    )
    await reg._sweep_once()
    assert not p.closed, "the sweep closed a peer that is receiving audio"


@pytest.mark.asyncio
async def test_mic_frames_are_throttled_not_marked_per_frame(monkeypatch):
    _stub_av(monkeypatch)
    p = _peer()
    touches = []
    p.touch = lambda: touches.append(time.monotonic())

    await _pump(p, 40)  # far less than PEER_ACTIVITY_MARK_S of wall time

    assert len(touches) == 1, (
        f"{len(touches)} activity marks for 40 back-to-back frames — "
        "expected one per PEER_ACTIVITY_MARK_S window"
    )


@pytest.mark.asyncio
async def test_mic_frames_mark_again_once_the_throttle_window_passes(monkeypatch):
    _stub_av(monkeypatch)
    monkeypatch.setattr(stt_bridge, "PEER_ACTIVITY_MARK_S", 0.0)
    p = _peer()
    touches = []
    p.touch = lambda: touches.append(1)

    await _pump(p, 7)

    assert len(touches) == 7


# ── Data-channel messages ─────────────────────────────────────────────

def test_a_data_channel_message_counts_as_activity():
    p = _peer()
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    dispatch_listener._handle_inbound(p, json.dumps({"type": "barge-vad-query"}))
    assert time.time() - p.last_active < 5


def test_an_unknown_message_type_still_counts():
    """Forward compatibility: a newer client's message we do not
    understand is still proof somebody is there."""
    p = _peer()
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    dispatch_listener._handle_inbound(p, json.dumps({"type": "from-the-future"}))
    assert time.time() - p.last_active < 5


def test_garbage_on_the_data_channel_is_not_activity():
    p = _peer()
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    before = p.last_active
    dispatch_listener._handle_inbound(p, "not json")
    dispatch_listener._handle_inbound(p, json.dumps(["a", "list"]))
    assert p.last_active == before


# ── Outbound TTS ──────────────────────────────────────────────────────

class _FakeOutboundTrack:
    def __init__(self):
        self.halt_event = asyncio.Event()
        self.frames = []

    async def feed_async(self, pcm):
        self.frames.append(pcm)


class _OneChunkPerText:
    """TTS provider double: one 20 ms PCM chunk per text chunk."""

    async def synth(self, text_iter):
        async for _ in text_iter:
            yield bytes(tts_bridge.TTS_FRAME_BYTES)

    async def aclose(self):
        pass


@pytest.mark.asyncio
async def test_speaking_counts_as_activity(monkeypatch):
    monkeypatch.setattr(tts_bridge, "get_tts_provider", lambda _spec: _OneChunkPerText())
    p = _peer()
    _age(p, peer_mod.PEER_TTL_SECONDS + 1)
    track = _FakeOutboundTrack()
    q = asyncio.Queue()
    cfg = types.SimpleNamespace(tts=types.SimpleNamespace(options={}))
    task = asyncio.create_task(tts_bridge._run_tts(p, cfg, q, track))
    try:
        q.put_nowait("Hello there.")
        q.put_nowait(None)
        for _ in range(200):
            if track.frames:
                break
            await asyncio.sleep(0.005)
        assert track.frames, "the fake provider produced no audio"
        assert time.time() - p.last_active < 5, (
            "the bridge was speaking and the peer still looked idle"
        )
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
