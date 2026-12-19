"""Local stand-ins for speech services: an aiohttp app on an ephemeral
loopback port. Nothing in the suite talks to a real provider."""

from __future__ import annotations

import contextlib
import math
import struct
from typing import AsyncIterator, Callable, List

from aiohttp import web

SECRET = "sk-test-SECRET-do-not-log-1234567890"


@contextlib.asynccontextmanager
async def serve(routes: Callable[[web.Application], None]) -> AsyncIterator[str]:
    """Run an app built by *routes*; yields ``http://127.0.0.1:<port>``."""
    app = web.Application(client_max_size=64 * 1024 * 1024)
    routes(app)
    runner = web.AppRunner(app, shutdown_timeout=0.1)  # do not wait on open streams at teardown
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # noqa: SLF001
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        await runner.cleanup()


def tone(rate: int, seconds: float, freq: float = 440.0, amp: int = 10000) -> bytes:
    """A sine as 16-bit mono little-endian PCM."""
    n = int(rate * seconds)
    return b"".join(
        struct.pack("<h", int(amp * math.sin(2 * math.pi * freq * i / rate))) for i in range(n)
    )


def dominant_hz(pcm: bytes, rate: int) -> float:
    import numpy as np

    a = np.frombuffer(pcm, dtype=np.int16).astype(float)
    spectrum = np.abs(np.fft.rfft(a))
    return float(np.argmax(spectrum) * rate / len(a))


def rms(pcm: bytes) -> float:
    import numpy as np

    a = np.frombuffer(pcm, dtype=np.int16).astype(float)
    return float(np.sqrt(np.mean(a * a))) if len(a) else 0.0


async def text_iter(*pieces: str) -> AsyncIterator[str]:
    for p in pieces:
        yield p


async def pcm_frames(pcm: bytes, frame_bytes: int = 640) -> AsyncIterator[bytes]:
    for i in range(0, len(pcm), frame_bytes):
        yield pcm[i:i + frame_bytes]


async def collect(agen) -> List:
    return [item async for item in agen]


class Spec:
    """Minimal ProviderSpec for a provider under test."""

    api_key_env = None

    def __init__(self, provider: str, **options) -> None:
        self.provider = provider
        self.options = dict(options)

    def get_api_key(self):
        return None
