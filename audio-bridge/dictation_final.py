"""Two-pass live dictation (2026-12-17): memo-quality text for what was dictated live.

Live dictation (`stream` peers) shows words as they are spoken, but Deepgram's
streaming endpoint punctuates at pauses, so a thought broken by a pause comes
out as two sentences. A recording transcribed in one pass (memo mode, meetings)
punctuates from the whole utterance instead. So the bridge also keeps the
dictation's audio, and when the client stops it sends

    {"type": "dictation-finish", "id": "<client id>"}

and gets back, on the same data channel,

    {"type": "dictation-final", "id": "<client id>", "text": "..."}   (or "error")

— the whole dictation transcribed in one batch call, which the client swaps in
for the live text it dictated. `{"type": "dictation-reset"}` clears the buffer
(a client that keeps one peer across dictations sends it at each start).

The audio is the same 16 kHz mono int16 PCM the streaming path receives; it is
kept for at most MAX_SECONDS (oldest dropped) and released on finish.
"""
from __future__ import annotations

import logging
import struct
import voice_protocol as vp
from typing import Optional

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16_000
MAX_SECONDS = 15 * 60
_MAX_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS
_KEY = "dictation_pcm"


def append(peer, pcm: bytes) -> None:
    """Keep a frame of a stream peer's audio (no-op for calls)."""
    if getattr(peer, "mode", None) != "stream" or not pcm:
        return
    buf = peer.extra.get(_KEY)
    if buf is None:
        buf = peer.extra[_KEY] = bytearray()
    buf.extend(pcm)
    if len(buf) > _MAX_BYTES:
        del buf[: len(buf) - _MAX_BYTES]


def reset(peer) -> None:
    peer.extra[_KEY] = bytearray()


def take(peer) -> bytearray:
    """The audio kept so far, released."""
    buf = peer.extra.get(_KEY) or bytearray()
    peer.extra[_KEY] = bytearray()
    return buf


def wav(pcm: bytes, rate: int = SAMPLE_RATE) -> bytes:
    """16-bit mono PCM wrapped in a WAV header."""
    header = b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVE"
    header += b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
    header += b"data" + struct.pack("<I", len(pcm))
    return header + pcm


async def finish(peer, request_id: Optional[str], send) -> None:
    """Transcribe the kept audio in one pass and send it back as `dictation-final`."""
    pcm = take(peer)
    duration = len(pcm) / (SAMPLE_RATE * 2)
    stt = peer.extra.get("stt_provider")
    reply = vp.dictation_result(request_id)
    if not pcm:
        reply["text"] = ""
    elif stt is None or not hasattr(stt, "transcribe"):
        reply["error"] = "no batch transcriber"
    else:
        try:
            audio = wav(pcm)
            pcm.clear()
            # A take that asked for word times gets them here too, on the
            # same clock: this audio starts at the take's first frame.
            if getattr(peer, "timed_words", False) and hasattr(stt, "transcribe_timed"):
                text, words = await stt.transcribe_timed(audio, "audio/wav")
                reply["text"] = text or ""
                timed = vp.take_words(words, 0.0)
                if timed:
                    reply["words"] = timed
            else:
                reply["text"] = (await stt.transcribe(audio, "audio/wav")) or ""
        except Exception as e:  # network, provider
            logger.warning("[dictation-final] peer %s transcribe failed: %s", getattr(peer, "peer_id", "?"), e)
            reply["error"] = str(e) or "transcription failed"
    logger.info(
        "[dictation-final] peer %s %.1f s of audio -> %s",
        getattr(peer, "peer_id", "?"), duration,
        f"{len(reply.get('text') or '')} chars" if "text" in reply else f"error: {reply['error']}",
    )
    send(peer, reply)
