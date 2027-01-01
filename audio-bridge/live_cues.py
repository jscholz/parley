"""Call cues rendered into the call's own audio. See docs/LIVE_VOICE.md, "Call cues".

A cue the phone plays through a second player (the iPhone app's
AVAudioPlayer) is outside the call's voice-processing playout, so the
phone's echo canceller has no reference for it. On 2027-01-01 a call's
microphone leaked at exactly the two cue moments, the answer's first words
at full level right after the answer cue, where the canceller had held
perfectly for the rest of the call. Rendered here and sent in
the same audio track as the agent's voice, a cue is far-end audio like the
voice itself, and the phone needs no second player and no session change.

The notes are the web client's (src/audio/shared/feedback.ts callCueNotes):
sine, linear fades at each end, about -24 dBFS peak. ``ready`` is the
``listening`` chime's two rising notes (440 -> 523 Hz), the cue the web has
always played when a call is ready to listen.

Who renders them is the client's choice, declared in its live offer as
``callCues``:

- ``stream``: the bridge renders ready, hand-over and answer; the client
  plays none of its own.
- ``output``: the client plays them on its own call output (the web's call
  Web Audio graph); the bridge renders none.
- absent (a client that predates the field: the iPhone build of 2026-12-25
  and older web pages): the bridge renders ready and answer, and does not
  send ``live-delegation answering``, the only thing that makes such a
  client sound its own answer cue. Its own hand-over cue rides on
  ``started``, which also drives its "working" state, so the bridge cannot
  switch that one off. ``PARLEY_LIVE_LEGACY_CUES=0`` restores the old
  behaviour (nothing rendered, ``answering`` sent).
"""
from __future__ import annotations

import array
import math
from functools import lru_cache
from typing import Dict, List, Tuple

STREAM = "stream"
OUTPUT = "output"
LEGACY = ""

READY, HANDOVER, ANSWER = "ready", "handover", "answer"

# Peak level: feedback.ts CALL_CUE_PEAK (about -24 dBFS, well under speech).
PEAK = 0.063
ATTACK_S = 0.012
RELEASE_S = 0.035
# Quiet after the answer cue before the answer's first word.
ANSWER_GAP_S = 0.06

_NOTES: Dict[str, List[Tuple[float, float, float]]] = {
    # (Hz, start s, length s)
    READY: [(440.0, 0.0, 0.07), (523.0, 0.08, 0.08)],
    HANDOVER: [(294.0, 0.0, 0.15)],
    ANSWER: [(494.0, 0.0, 0.09), (659.0, 0.09, 0.09)],
}


def mode(payload_value: object) -> str:
    """The client's declared ``callCues``; anything else is a legacy client."""
    return payload_value if payload_value in (STREAM, OUTPUT) else LEGACY


def notes(name: str) -> List[Tuple[float, float, float]]:
    return list(_NOTES[name])


@lru_cache(maxsize=16)
def pcm(name: str, rate: int, frame_bytes: int = 0) -> bytes:
    """16-bit mono little-endian PCM of one cue at ``rate``, padded with
    silence to whole frames when ``frame_bytes`` is given."""
    length = max(at + dur for _, at, dur in _NOTES[name])
    total = int(math.ceil(length * rate))
    samples = [0.0] * total
    for hz, at, dur in _NOTES[name]:
        first = int(round(at * rate))
        count = int(round(dur * rate))
        for i in range(count):
            if first + i >= total:
                break
            t = i / rate
            gain = PEAK * min(1.0, t / ATTACK_S, max(0.0, dur - t) / RELEASE_S)
            samples[first + i] += math.sin(2 * math.pi * hz * t) * gain
    out = bytearray()
    for value in samples:
        out += int(max(-32768, min(32767, round(value * 32767)))).to_bytes(2, "little", signed=True)
    if frame_bytes and len(out) % frame_bytes:
        out += bytes(frame_bytes - len(out) % frame_bytes)
    return bytes(out)


def silence(seconds: float, rate: int, frame_bytes: int) -> bytes:
    """Whole frames of silence covering at least ``seconds``."""
    n = int(math.ceil(seconds * rate)) * 2
    if frame_bytes:
        n = int(math.ceil(n / frame_bytes)) * frame_bytes
    return bytes(n)


def mix(frame: bytes, overlay: bytes) -> bytes:
    """``overlay`` added onto the start of ``frame`` (16-bit, saturating)."""
    if not overlay:
        return frame
    a = array.array("h", frame)
    b = array.array("h", overlay[:len(frame) - len(frame) % 2])
    for i in range(min(len(a), len(b))):
        a[i] = max(-32768, min(32767, a[i] + b[i]))
    return a.tobytes()
