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
import numpy as np
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fake_realtime import FakeRealtimeServer  # noqa: E402
from fakes import dominant_hz, rms, serve, tone  # noqa: E402

import voice_protocol as vp  # noqa: E402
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


async def _early_reply(server, heard, scenario, channel=None):
    await _until(lambda: len(heard) >= 96000)
    await server.say("Early reply", tone(24000, 3, freq=660, amp=3000))
    await _until(lambda: rms(heard[-9600:]) > 1000)
    if scenario == "route-mix":
        # First measure the clean reply, then switch while it is playing.
        await _until(lambda: len(heard) >= 2000 * 96)
        channel.send(json.dumps(vp.encode(dict(type="live-audio-route", output="speaker"), "dc")))
    if scenario == "cut":
        await server.send("input_audio_buffer.speech_started", item_id="item_u", audio_start_ms=1)
        await _until(lambda: len(heard) >= 3200 * 96)
        assert 100 < rms(heard[2000*96:2800*96]) < 200
        assert rms(heard[-9600:]) < 20
    else:
        await _until(lambda: len(heard) >= 3600 * 96)
        # Outside the tone bin only the mixed portion has broadband energy.
        def residual(ms):
            block = heard[ms*96:(ms+400)*96]
            assert 1300 < rms(block) < 2400
            spectrum = np.fft.rfft(np.frombuffer(block, "<i2") * np.hanning(len(block)//2))
            spectrum[260:269] = 0
            return np.std(np.fft.irfft(spectrum))
        if scenario == "route-mix":
            assert residual(3100) > 3 * residual(1400)
        else:
            assert residual(1800) > 3 * residual(3100)


@pytest.mark.asyncio
@pytest.mark.parametrize("scenario", ["delayed", "mix", "cut", "route", "route-mix"])
async def test_live_call_over_a_real_webrtc_peer(monkeypatch, scenario):
    for name in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, name, getattr(signaling, name))
    server = FakeRealtimeServer(sage=True, created_delay=1 if scenario == "delayed" else 0)
    server.SAGE_CAPABILITIES = ["echo_cancel", "playback_ack"]

    def bridge_routes(app):
        signaling.register_routes(app, voice_config=VoiceConfig.defaults(), proxy_url="http://127.0.0.1:9")
        app.on_startup.clear()

    async with serve(server.routes) as model_base, serve(bridge_routes) as bridge:
        monkeypatch.setenv("PARLEY_LIVE_URL", model_base + "/v1/realtime")
        monkeypatch.delenv("PARLEY_LIVE_API_KEY", raising=False)
        monkeypatch.delenv("PARLEY_LIVE_MODEL", raising=False)

        pc = aiortc.RTCPeerConnection(aiortc.RTCConfiguration(iceServers=[]))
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
                offer = {"sdp": pc.localDescription.sdp, "type": "offer", "mode": "live", "echoCancelled": True, "chat_id": "chat-1"}
                async with http.post(f"{bridge}/v1/rtc/offer", json=offer) as resp:
                    answer = await resp.json()
                    assert resp.status == 200, answer
                assert answer["mode"] == "live"
                peer_id = answer["peer_id"]
                await pc.setRemoteDescription(aiortc.RTCSessionDescription(sdp=answer["sdp"], type=answer["type"]))

                if scenario == "delayed":
                    await _until(lambda: len(heard) >= 48000)
                    assert not server.sent("session.update")
                    assert rms(heard[19200:48000]) > 100

                # The data channel reports the session and gives the "your turn" cue.
                await _until(lambda: any(e.get("type") == "listening" for e in events))
                assert [e["state"] for e in events if e["type"] == "live-state"][-1] == "ready"
                assert server.connections[0]["query"] == {}      # no model configured: none sent
                assert "Authorization" not in server.connections[0]["headers"]

                assert server.sent("session.update")[0]["session"]["sage"]["input"]["echo"] == "cancelled"

                if scenario in ("route", "route-mix"):
                    await _until(lambda: len(heard) >= 3200 * 96)
                    assert rms(heard[-9600:]) < 20
                    heard.clear()
                    channel.send(json.dumps(vp.encode(dict(type="live-audio-route", output="headphones"), "dc")))
                    if scenario == "route-mix":
                        await _early_reply(server, heard, scenario, channel)
                        return
                    channel.send(json.dumps(vp.encode(dict(type="live-audio-route", output="speaker"), "dc")))
                    # Allow for queued silence in the jitter buffer and the 150 ms fades.
                    await _until(lambda: len(heard) >= 3500 * 96)
                    blocks = [rms(heard[i:i+9600]) for i in range(0, 3500 * 96, 9600)]
                    assert 27 <= sum(level > 80 for level in blocks) <= 31
                    assert max(blocks) < 200 and blocks[-1] < 20
                    assert not any(e["type"] in ("live-reply", "live-playout", "live-transcript") for e in events)
                    assert not server.sent("sage.playback")
                    return

                if scenario == "delayed":
                    await _until(lambda: len(heard) >= 3200 * 96)
                    samples = np.frombuffer(bytes(heard), "<i2").astype(float) / 32768
                    power = np.cumsum(samples**2)
                    levels = np.sqrt((power[2048:] - power[:-2048]) / 2048)
                    # aiortc converts mono to stereo with -3 dB per channel.
                    dbfs = 20 * np.log10(np.median(levels) * np.sqrt(2))
                    assert dbfs == pytest.approx(-45, abs=1)
                    assert levels.max() < .006
                    assert np.min(levels[9600:134400]) > .003
                    assert levels[-1] < .001
                    assert not any(e["type"] in ("live-reply", "live-playout", "live-transcript") for e in events)
                    assert not server.sent("sage.playback")
                else:
                    await _early_reply(server, heard, scenario)
                    return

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

                marker = next(e for e in events if e["type"] == "live-playout")
                assert marker["sent_ms"] == 20
                channel.send(json.dumps(dict(type="live-playback", reply_id=marker["reply_id"],
                                             played_ms=500, at_sample=60000, queued_ms=100)))
                await _until(lambda: server.sent("sage.playback"))
                assert server.sent("sage.playback") == [dict(type="sage.playback", reply_id="item_asst_1",
                                                            played_ms=500, at_sample=60000, queued_ms=100)]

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
