"""Offline rate checks. From audio-bridge, run python -m bench.webrtc_tones."""
from fractions import Fraction

import av
import numpy as np
from aiortc.codecs.opus import OpusEncoder

from live_voice import make_mic_resampler, mic_frame_to_pcm


def tone(rate):
    return np.rint(10000*np.sin(2*np.pi*1000*np.arange(10*rate)/rate)).astype("<i2")


def frames(rate, channels):
    wave = np.repeat(tone(rate), channels)
    size = rate // 50
    for i in range(500):
        data = wave.reshape(500, -1)[i]
        frame = av.AudioFrame.from_ndarray(data[None, :], format="s16",
                                           layout="mono" if channels == 1 else "stereo")
        frame.pts, frame.sample_rate, frame.time_base = i*size, rate, Fraction(1, rate)
        yield frame


def check(label, wave, rate):
    freq = np.argmax(abs(np.fft.rfft(wave))) * rate / len(wave)
    print(label, len(wave), len(wave)/rate, freq)
    assert len(wave) == rate*10 and abs(freq-1000) < .1


def main():
    check("bench mic", tone(24000).repeat(2), 48000)
    check("bench speaker", np.concatenate([
        f.to_ndarray().reshape(480, -1).mean(axis=1).astype("<i2")
        for f in frames(48000, 2)]), 24000)
    mic = make_mic_resampler()
    chunks = [mic_frame_to_pcm(mic, f) for f in frames(48000, 2)]
    tail = mic_frame_to_pcm(mic, None)
    print("mic first, steady, flush", len(chunks[0])//2, len(chunks[-1])//2, len(tail)//2)
    check("bridge mic", np.frombuffer(b"".join(chunks)+tail, "<i2"), 24000)
    for rate in (24000, 48000):
        resampler = OpusEncoder().resampler
        out = [g for f in frames(rate, 1) for g in resampler.resample(f)]
        tail = resampler.resample(None)
        print("encoder input rate, frames, flush", rate, len(out), len(tail))
        check("aiortc", np.concatenate([g.to_ndarray().ravel()[::2] for g in out+tail]), 48000)


if __name__ == "__main__":
    main()
