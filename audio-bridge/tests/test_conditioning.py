import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))

from conditioning import conditioning_pcm
from live_context import LiveConfig
from live_io import FRAME_BYTES, RtcIO
from tts_bridge import PCMTrack


def test_settings():
    cfg = LiveConfig.from_env({})
    assert (cfg.condition_ms, cfg.condition_dbfs) == (3000, -45)
    cfg = LiveConfig.from_env(dict(PARLEY_LIVE_CONDITION_MS="0", PARLEY_LIVE_CONDITION_DBFS="-70"))
    assert (cfg.condition_ms, cfg.condition_dbfs) == (0, -60)
    assert LiveConfig.from_env(dict(PARLEY_LIVE_CONDITION_DBFS="-20")).condition_dbfs == -30


@pytest.mark.parametrize("rate", [16000, 24000, 48000])
def test_speech_noise(rate):
    pcm = conditioning_pcm(3000, -45, rate)
    assert pcm == conditioning_pcm(3000, -45, rate, seed=42)
    x = np.frombuffer(pcm, "<i2").astype(float)
    assert len(x) == rate * 3 and x[0] == x[-1] == 0
    assert np.max(abs(x)) < 32767
    assert 20 * np.log10(np.std(x) / 32768) == pytest.approx(-45, abs=.5)
    power = abs(np.fft.rfft(x))**2
    bands = [10*np.log10(np.mean(power[3*f:6*f])) for f in (125, 250, 500, 1000, 2000, 4000)]
    assert bands[0] == pytest.approx(bands[1], abs=1)
    assert np.diff(bands[2:]) == pytest.approx([-6]*3, abs=1)
    # The PWA checks RMS over 2048 samples at the AudioContext rate.
    w = round(rate * 2048 / 48000)
    assert np.max(np.convolve(x*x, np.ones(w)/w, "valid")) < (.006 * 32768)**2


async def test_conditioning_bypasses_taps_and_survives_cut():
    track = PCMTrack(sample_rate=24000, max_frames=10)
    io = RtcIO(None, track, None)
    recorded, progress = [], []
    io.tap(recorded.append)
    io.progress(lambda item, pcm: progress.append((item, pcm)), True)
    noise = conditioning_pcm(55, -45, 24000)
    io.condition(noise)
    assert io.queued_frames() == 0
    reply = np.resize(np.array([1000, -32768, 32767], "<i2"), FRAME_BYTES//2).tobytes()
    frames = [(await track.recv()).to_ndarray()]
    for _ in range(2):
        io.play(reply, item="a")
    frames.append((await track.recv()).to_ndarray())
    io.cut()
    frames.append((await track.recv()).to_ndarray())
    assert recorded == [bytes(FRAME_BYTES), reply, bytes(FRAME_BYTES)]
    assert progress == [("a", reply)]
    expected = np.frombuffer(b"".join(recorded), "<i2").astype(int)
    expected[:len(noise)//2] += np.frombuffer(noise, "<i2")
    np.testing.assert_array_equal(np.ravel(frames), expected.clip(-32768, 32767))
