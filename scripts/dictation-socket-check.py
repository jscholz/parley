#!/usr/bin/env python3
"""Usage: dictation-socket-check.py speech.wav ws://localhost:PORT/v1/rtc/dictation"""
import argparse
import asyncio
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit
import uuid
import wave

import aiohttp

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "audio-bridge"))
import voice_protocol as vp


async def check(path, url):
    with wave.open(path, "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Expected mono 16 kHz signed 16-bit PCM WAV")
        async with aiohttp.ClientSession() as session, session.ws_connect(url) as ws:
            start = time.monotonic()
            await ws.send_json(vp.dictation_start("sandbox", str(uuid.uuid4()), []))
            if await ws.receive_json() != vp.ack(0):
                raise RuntimeError("Start refused")

            async def events():
                async for msg in ws:
                    event = vp.decode(msg.json(), "socket")
                    if not event or vp.kind(event) == "ack":
                        continue
                    print(f"{time.monotonic() - start:7.3f}s", event, flush=True)
                    if vp.kind(event) == "error":
                        raise RuntimeError(event.get("code"))
                    if vp.kind(event) == "dictation-final":
                        return
                raise RuntimeError("Disconnected before final")

            reader = asyncio.create_task(events())
            seq = 0
            while pcm := wav.readframes(320):
                seq += 1
                if seq > 250:
                    await asyncio.sleep(.02)
                await ws.send_bytes(seq.to_bytes(4, "big") + pcm.ljust(640, b"\0"))
            await ws.send_json(vp.finish())
            await asyncio.wait_for(reader, 15)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wav")
    parser.add_argument("url")
    args = parser.parse_args()
    endpoint = urlsplit(args.url)
    if endpoint.hostname not in ("localhost", "127.0.0.1", "::1") or endpoint.port in (None, 3001):
        parser.error("Supply a local sandbox bridge URL with its port")
    asyncio.run(check(args.wav, args.url))
