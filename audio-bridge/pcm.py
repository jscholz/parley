"""
Streaming sample-rate conversion for 16-bit mono little-endian PCM.

The bridge's outbound track and its STT feed are 16 kHz; OpenAI speech
returns 24 kHz and Realtime-compatible servers speak 24 kHz both ways.
libswresample (through PyAV, already a bridge dependency) does the
filtering, so a downsample is band-limited rather than decimated.

A converter is stateful: feed it one stream's chunks in order, then
``flush()``. Chunks may end mid-sample; the odd byte is carried.
"""

from __future__ import annotations

from typing import List, Optional


class PcmResampler:
    def __init__(self, src_rate: int, dst_rate: int) -> None:
        self.src_rate = int(src_rate)
        self.dst_rate = int(dst_rate)
        self._carry = b""
        self._resampler = None
        if self.src_rate != self.dst_rate:
            from av.audio.resampler import AudioResampler  # type: ignore

            self._resampler = AudioResampler(format="s16", layout="mono", rate=self.dst_rate)

    def convert(self, pcm: bytes) -> bytes:
        """Convert one chunk; returns whatever output is ready (may be empty)."""
        data = self._carry + (pcm or b"")
        whole = len(data) - (len(data) % 2)
        self._carry = data[whole:]
        data = data[:whole]
        if not data:
            return b""
        if self._resampler is None:
            return data
        import numpy as np  # type: ignore
        from av.audio.frame import AudioFrame  # type: ignore

        arr = np.frombuffer(data, dtype=np.int16).reshape(1, -1)
        frame = AudioFrame.from_ndarray(arr, format="s16", layout="mono")
        frame.sample_rate = self.src_rate
        return _frames_to_bytes(self._resampler.resample(frame))

    def flush(self) -> bytes:
        """Drain the filter's tail at end of stream."""
        self._carry = b""
        if self._resampler is None:
            return b""
        try:
            return _frames_to_bytes(self._resampler.resample(None))
        except Exception:  # an unused resampler has nothing to flush
            return b""


def _frames_to_bytes(frames: Optional[List]) -> bytes:
    out = bytearray()
    for f in frames or []:
        out.extend(f.to_ndarray().tobytes())
    return bytes(out)


def resample_pcm(pcm: bytes, src_rate: int, dst_rate: int) -> bytes:
    """One-shot conversion of a complete buffer."""
    r = PcmResampler(src_rate, dst_rate)
    return r.convert(pcm) + r.flush()


__all__ = ["PcmResampler", "resample_pcm"]
