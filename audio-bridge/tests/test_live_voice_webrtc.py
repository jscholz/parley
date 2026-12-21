"""Live voice end to end inside one process: a real aiortc client peer
offers ``mode: "live"`` to the bridge's own routes, the bridge connects
to the fake Realtime server, and audio crosses the WebRTC peer (Opus)
in both directions. No browser, no sound hardware, nothing leaves the
host."""

import asyncio
import fractions
import json
import os
import sys
import time

import aiohttp
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeRealtimeServer  # noqa: E402
from fakes import dominant_hz, rms, serve, tone  # noqa: E402

import signaling  # noqa: E402
from config import VoiceConfig  # noqa: E402

aiortc = pytest.importorskip("aiortc")


class _ToneTrack(aiortc.MediaStreamTrack):
    """A browser microphone: 48 kHz mono, 20 ms frames, in real time."""

    kind = "audio"

    def __init__(self, freq: float) -> None:
        super().__init__()
        self._pcm = tone(48000, 1.0, freq=freq)  # a whole number of cycles: loops cleanly
        self._i = 0
        self._pts = 0
        self._next = None

    async def recv(self):
        import numpy as np
        from av.audio.frame import AudioFrame

        now = time.monotonic()
        self._next = now if self._next is None else self._next + 0.02
        if self._next > now:
            await asyncio.sleep(self._next - now)
        start = (self._i * 1920) % len(self._pcm)
        self._i += 1
        chunk = np.frombuffer(self._pcm[start:start + 1920], dtype=np.int16).reshape(1, -1)
        frame = AudioFrame.from_ndarray(chunk.copy(), format="s16", layout="mono")
        frame.sample_rate = 48000
        frame.pts = self._pts
        frame.time_base = fractions.Fraction(1, 48000)
        self._pts += 960
        return frame


async def _until(predicate, timeout=15.0):
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not reached in time")
        await asyncio.sleep(0.02)


@pytest.mark.asyncio
async def test_live_call_over_a_real_webrtc_peer(monkeypatch):
    for name in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, name, getattr(signaling, name))
    server = FakeRealtimeServer()

    def bridge_routes(app):
        signaling.register_routes(app, voice_config=VoiceConfig.defaults(), proxy_url="http://127.0.0.1:9")
        app.on_startup.clear()

    async with serve(server.routes) as model_base, serve(bridge_routes) as bridge:
        monkeypatch.setenv("PARLEY_LIVE_URL", model_base + "/v1/realtime")
        monkeypatch.delenv("PARLEY_LIVE_API_KEY", raising=False)
        monkeypatch.delenv("PARLEY_LIVE_MODEL", raising=False)

        pc = aiortc.RTCPeerConnection()
        events, heard = [], bytearray()
        channel = pc.createDataChannel("events")
        channel.on("message", lambda raw: events.append(json.loads(raw)))
        pc.addTrack(_ToneTrack(440.0))

        @pc.on("track")
        def _on_track(remote):
            async def _listen():
                from av.audio.resampler import AudioResampler
                mono = AudioResampler(format="s16", layout="mono", rate=48000)
                try:
                    while True:
                        frame = await remote.recv()
                        for out in mono.resample(frame):
                            heard.extend(out.to_ndarray().tobytes())
                except Exception:
                    pass
            asyncio.ensure_future(_listen())

        peer_id = None
        async with aiohttp.ClientSession() as http:
            try:
                await pc.setLocalDescription(await pc.createOffer())
                offer = {"sdp": pc.localDescription.sdp, "type": "offer", "mode": "live", "chat_id": "chat-1"}
                async with http.post(f"{bridge}/v1/rtc/offer", json=offer) as resp:
                    answer = await resp.json()
                    assert resp.status == 200, answer
                assert answer["mode"] == "live"
                peer_id = answer["peer_id"]
                await pc.setRemoteDescription(aiortc.RTCSessionDescription(sdp=answer["sdp"], type=answer["type"]))

                # The data channel reports the session and gives the "your turn" cue.
                await _until(lambda: any(e.get("type") == "listening" for e in events))
                assert [e["state"] for e in events if e["type"] == "live-state"][-1] == "ready"
                assert server.connections[0]["query"] == {}      # no model configured: none sent
                assert "Authorization" not in server.connections[0]["headers"]

                # Mic → server: the tone arrives as 24 kHz PCM.
                await _until(lambda: len(server.audio) >= 24000 * 2 * 2)
                tail = bytes(server.audio)[-24000 * 2:]
                assert abs(dominant_hz(tail, 24000) - 440.0) <= 5.0
                assert rms(tail) > 2000

                # Server → speaker: the model's audio comes out of the peer's track.
                del heard[:]
                await server.say("Hello from the model.", tone(24000, 2.0, freq=660.0))
                await _until(lambda: rms(bytes(heard[-48000:])) > 2000)
                await asyncio.sleep(0.6)
                recent = bytes(heard[-48000:])                   # the last half second, at 48 kHz
                assert abs(dominant_hz(recent, 48000) - 660.0) <= 10.0

                # The user talks over it: the track goes quiet, the server is told.
                await server.send("input_audio_buffer.speech_started", item_id="item_u", audio_start_ms=1)
                await _until(lambda: server.sent("conversation.item.truncate"))
                await asyncio.sleep(1.0)                         # jitter buffer drains
                assert rms(bytes(heard[-9600:])) < 200           # the last 100 ms are silence
                assert any(e["type"] == "live-interrupted" for e in events)
            finally:
                if peer_id:
                    async with http.post(f"{bridge}/v1/rtc/close", json={"peer_id": peer_id}) as resp:
                        assert (await resp.json())["closed"] is True
                await pc.close()
        # Closing the peer ended the model session too.
        await _until(lambda: server.ws is None, timeout=5)


@pytest.mark.asyncio
async def test_meeting_captions_skip_dispatch_and_dictation(monkeypatch):
    import stt_bridge
    from providers import Transcript

    class Captions:
        async def stream(self, pcm):
            async for chunk in pcm:
                if chunk:
                    yield Transcript(text="meeting words", is_final=True, speaker="1")

        async def aclose(self):
            pass

    monkeypatch.setattr(stt_bridge, "get_stt_provider", lambda spec: Captions())
    for name in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, name, getattr(signaling, name))

    posted = []

    async def lines(request):
        posted.append(await request.json())
        return aiohttp.web.json_response({"ok": True})

    def capture_routes(app):
        app.router.add_post("/api/parley/captures/cap_1_abcdef/lines", lines)

    def routes(app):
        signaling.register_routes(app, voice_config=VoiceConfig.defaults(), proxy_url=proxy)
        app.on_startup.clear()

    async with serve(capture_routes) as proxy, serve(routes) as bridge, aiohttp.ClientSession() as http:
        pc = aiortc.RTCPeerConnection(aiortc.RTCConfiguration(iceServers=[]))
        events = []
        pc.createDataChannel("events").on("message", lambda raw: events.append(json.loads(raw)))
        pc.addTransceiver(_ToneTrack(440.0), direction="sendonly")
        peer_id = None
        try:
            await pc.setLocalDescription(await pc.createOffer())
            offer = {"sdp": pc.localDescription.sdp, "type": "offer", "mode": "stream", "captions_only": True,
                     "meeting_pass": True, "capture_id": "cap_1_abcdef", "capture_offset_ms": 12000}
            async with http.post(f"{bridge}/v1/rtc/offer", json=offer) as resp:
                answer = await resp.json()
                assert resp.status == 200, answer
            peer_id = answer["peer_id"]
            await pc.setRemoteDescription(aiortc.RTCSessionDescription(sdp=answer["sdp"], type=answer["type"]))
            await _until(lambda: any(e.get("type") == "transcript" and e["text"] == "meeting words" for e in events))
            peer = await signaling.REGISTRY.get(peer_id)
            assert peer.extra["meeting_pass"].count > 0
            await _until(lambda: posted)
            assert posted[0]["peer"] == peer_id
            assert posted[0]["lines"][0]["speaker"] == 2
            assert posted[0]["lines"][0]["t_ms"] >= 12000
            assert "dictation_pcm" not in peer.extra
            assert not peer.extra.get("dispatch_listener_attached")
        finally:
            if peer_id:
                await http.post(f"{bridge}/v1/rtc/close", json={"peer_id": peer_id})
            await pc.close()
