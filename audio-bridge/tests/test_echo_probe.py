import sys
from pathlib import Path

import aiohttp
import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import echo_probe as probe
from fakes import serve


def signal():
    t = np.arange(32000) / 16000
    return np.pad(.3 * np.sin(2*np.pi * (270*t + 60*t*t)), 16000)


def test_delay_noise_and_convergence():
    x = signal()
    y = np.pad(x, (19200, 0)) + np.random.default_rng(42).normal(0, .001, len(x)+19200)
    row = probe.analyse(x, y, 16000, 19200, "D")
    assert row["delay_ms"] == 1200
    assert row["noise"] == pytest.approx(-60, abs=.2)
    assert row["overall"]["coherence"] > .99
    y[43200:] -= .9 * x[24000:]
    row = probe.analyse(x, y, 16000, 19200, "D")
    assert row["first"]["level"] == pytest.approx(-13.47, abs=.1)
    assert row["steady"]["above_noise"] == pytest.approx(26.53, abs=.2)


@pytest.mark.asyncio
async def test_probe_peer(tmp_path, monkeypatch):
    rtc = pytest.importorskip("aiortc")
    from av import AudioFrame
    import signaling
    from config import VoiceConfig

    monkeypatch.setattr(probe, "ROOT", tmp_path)
    for key in ("_VOICE_CONFIG", "_API_SERVER_REF", "_PROXY_URL", "_BACKEND"):
        monkeypatch.setattr(signaling, key, getattr(signaling, key))

    def routes(app):
        signaling.register_routes(app, voice_config=VoiceConfig.defaults())
        app.on_startup.clear()

    class Echo(rtc.MediaStreamTrack):
        kind = "audio"

        def __init__(self):
            super().__init__()
            self.speaker = bytearray()

        async def recv(self):
            frame = await self.remote.recv()
            # Keep decoded stereo throughout to avoid a second mono→stereo gain change.
            samples = frame.to_ndarray()
            self.speaker.extend(samples[0, ::6].tobytes())  # 48→16 kHz, band-limited chirp
            echo = AudioFrame.from_ndarray(samples // 4, format="s16", layout="stereo")
            echo.sample_rate, echo.time_base, echo.pts = frame.sample_rate, frame.time_base, frame.pts
            return echo

    pc = rtc.RTCPeerConnection(rtc.RTCConfiguration(iceServers=[]))
    mic = Echo()
    pc.on("track", lambda track: setattr(mic, "remote", track))
    pc.addTrack(mic)
    data = (signal()*32768).astype("<i2").tobytes()
    run = "a"*32
    try:
        async with serve(routes) as base, aiohttp.ClientSession() as http:
            path = base + "/v1/rtc/probe/" + run + "/"
            assert (await http.post(path+"reference", data=data)).status == 200
            await pc.setLocalDescription(await pc.createOffer())
            offer = dict(type="offer", mode="probe", echoCancelled=True, sdp=pc.localDescription.sdp, run_id=run, variant="A")
            answer = await (await http.post(base+"/v1/rtc/offer", json=offer)).json()
            await pc.setRemoteDescription(rtc.RTCSessionDescription(sdp=answer["sdp"], type="answer"))
            import asyncio
            for _ in range(100):
                rows_a = await (await http.post(path+"results")).json()
                if "A" in rows_a:
                    break
                await asyncio.sleep(.1)
            assert rows_a["A"]["lag_source"] == "A"
            import wave
            with wave.open(str(tmp_path/run/"A.wav")) as recording:
                assert recording.getnframes() >= len(data)//2 + 27200 + 24000
            device = dict(variant="A", mode="voiceChat", volume=.75)
            assert (await http.post(path+"results", json=device)).status == 200
            baseline = np.pad(signal() / np.sqrt(2), (0, 24000))
            baseline[:16000] = pilot()
            rows = await (await http.post(path+"D", data=pcm(baseline))).json()
            assert rows["A"]["device"] == device
            for segment in ("overall", "first", "steady"):
                assert rows["A"][segment]["erle"] == pytest.approx(12.04, abs=2)
            assert (tmp_path/run/"A.wav").exists()
    finally:
        await pc.close()


@pytest.mark.asyncio
async def test_storage_and_admission(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from aiohttp import web

    monkeypatch.setattr(probe, "ROOT", tmp_path)
    data = (signal()*32768).astype("<i2").tobytes()

    async def post(run, variant, body=data):
        async def chunks(size):
            yield body
        return await probe.upload(SimpleNamespace(match_info=dict(run=run, variant=variant),
                                                  content=SimpleNamespace(iter_chunked=chunks)))

    with pytest.raises(web.HTTPBadRequest):
        await post("..", "reference")
    with pytest.raises(web.HTTPRequestEntityTooLarge):
        await post("b"*32, "reference", bytes(probe.MAX_BYTES + 1))
    for i in range(11):
        run = f"{i:032x}"
        await post(run, "reference")
    assert len(list(tmp_path.iterdir())) == 10
    assert not (tmp_path / ("0"*32)).exists()
    with pytest.raises(web.HTTPConflict):
        await post(run, "reference")
    with pytest.raises(web.HTTPBadRequest):
        await post(run, "A")
    with pytest.raises(web.HTTPBadRequest):
        await post(run, "C", data[:-1])
    capture = np.pad(signal(), (0, 24000))
    capture[:16000] = pilot()
    await post(run, "C", pcm(capture))
    await post(run, "D", pcm(np.pad(capture, (0, 12000))))
    rows = probe.table(tmp_path / run)
    assert rows["C"]["overall"]["erle"] == 0


def pcm(x):
    return (x * 32767).astype("<i2").tobytes()


def pilot(rtc=False):
    start, length = (8000, 3200) if rtc else (4800, 2400)
    x = np.zeros(27200 if rtc else 16000)
    x[start:start+length] = .1 * np.sin(np.arange(length) * np.pi / 8)
    return x


@pytest.mark.parametrize("rtc", [True, False])
def test_burst_confidence(rtc):
    noise = np.random.default_rng(1).normal(0, .002, 60000)
    assert probe.onset(noise, rtc) is None
    assert probe.onset(noise + .05*np.sin(np.arange(len(noise))*np.pi/8), rtc) is None
    for lag in ([19200, 24000] if rtc else [-1600, 24000]):
        y = noise.copy()
        burst = pilot(rtc)
        y[max(0,lag):lag+len(burst)] += burst[max(0,-lag):]
        assert probe.onset(y, rtc) == pytest.approx(lag, abs=80)
        assert probe.onset(noise + .03*(y-noise), rtc) is None


@pytest.mark.asyncio
async def test_shared_alignment(tmp_path):
    ref = signal()
    raw = np.pad(ref, (4800, 19200))
    raw[4800:20800] = pilot()
    quiet = np.random.default_rng(4).normal(0, .001, len(raw))
    from aiohttp import web
    with pytest.raises(web.HTTPUnprocessableEntity, match="pilot"):
        await probe.save(tmp_path, "D", pcm(ref), pcm(quiet))
    await probe.save(tmp_path, "D", pcm(ref), pcm(raw+quiet))
    for key in "CE":
        rows = await probe.save(tmp_path, key, pcm(ref), pcm(quiet))
        assert rows[key]["lag_source"] == "D"
        assert rows[key]["delay_ms"] == pytest.approx(300, abs=5)
        assert rows[key]["first"]["above_noise"] == pytest.approx(0, abs=.3)
    assert rows["D"]["noise"] == pytest.approx(-60, abs=.3)
    prefix = np.zeros(27200)
    rows = await probe.save(tmp_path, "A", pcm(ref), pcm(np.r_[prefix, quiet]))
    assert rows["A"]["lag_source"] == "alignment estimated"
    rows = await probe.save(tmp_path, "B", pcm(ref), pcm(np.r_[np.zeros(4800), pilot(True), ref, np.zeros(19200)]))
    for key in "AB":
        assert rows[key]["lag_source"] == "B"
        assert rows[key]["delay_ms"] == pytest.approx(300, abs=5)


def test_estimated_alignment_noise_excludes_late_speech():
    ref = signal()
    echo = np.pad(ref, (24000, 0))
    row = probe.analyse(ref, echo, 16000, 4000, "alignment estimated")
    assert row["noise"] == -120


@pytest.mark.parametrize("key,starts,total", [
    ("F", [0, 7, 14], 17), ("G", [0, 29], 33), ("I", [0], 9),
    ("J", [0, 2.1, 4.2, 6.3, 8.4, 10.5], 16.5),
    ("H", [4], 13), ("H2", [3], 12)])
def test_sequences(key, starts, total):
    rate = probe.RATE
    data, spans = probe.sequence(pcm(signal()), key)
    x = np.frombuffer(data, "<i2") / 32768
    assert len(x) == (total + 2)*rate
    assert [a/rate for a, _ in spans] == starts
    if starts[0]:
        prefix = x[rate:starts[0]*rate]
        assert 10*np.log10(np.mean(prefix**2)) == pytest.approx(-45 if key == "H" else -25, abs=.01)
    cursor = starts[0]*rate
    for a, b in spans:
        assert not x[rate+cursor:rate+a].any()
        assert x[rate+a:rate+b].any()
        cursor = b


@pytest.mark.asyncio
async def test_passages(tmp_path):
    ref = pcm(signal())
    data, spans = probe.sequence(ref, "F")
    x = np.frombuffer(data, "<i2") / 32768
    mic = x.copy()
    mic[20000:28000] = 0  # brief dip followed by renewed leak
    mic[32000:16000+spans[2][0]] *= .001  # 60 dB below reference
    y = np.r_[np.zeros(4800), pilot(True), mic, np.zeros(19200)]
    row = (await probe.save(tmp_path, "F", ref, pcm(y)))["F"]
    assert row["lag_source"] == "F"
    assert row["delay_ms"] == pytest.approx(300, abs=5)
    assert len(row["profile_dbfs"]) == 68
    assert row["profile_dbfs"][12] == -120
    first, second, last = row["passages"]
    assert first["converge_s"] == 1
    assert first["leak_dbfs"] == pytest.approx(-16.48, abs=.1)
    assert second["converge_s"] == 0 and second["leak_dbfs"] is None
    assert last["converge_s"] is None
    assert last["leak_dbfs"] == pytest.approx(-13.47, abs=.1)


@pytest.mark.asyncio
async def test_failure_before_measurement(tmp_path, monkeypatch):
    from aiohttp import web
    monkeypatch.setattr(probe, "ROOT", tmp_path)

    def routes(app):
        app.router.add_post("/{run}/{variant}", probe.upload)

    async with serve(routes) as base, aiohttp.ClientSession() as http:
        path = base + "/" + "a"*32 + "/"
        await http.post(path+"reference", data=pcm(signal()))
        failure = dict(variant="D", ok=False, step="engine", error="OSStatus -1")
        assert (await http.post(path+"results", json=failure)).status == 200
        assert (await http.post(path+"results", json=dict(variant="X", ok=False))).status == 400
        await http.post(path+"C", data=pcm(np.pad(signal(), (0, 24000))))
        assert (await (await http.post(path+"results")).json())["D"]["device"] == failure
