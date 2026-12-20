"""
Camera frames from the client to the bridge, over the call's data
channel (the client half is src/audio/realtime/liveCamera.ts).

Why the data channel and not a WebRTC video track: the model wants one
still JPEG a second, and so does the recording. A video track would send
30 frames a second over the link, make the bridge decode VP8/H.264 and
re-encode JPEG (CPU, and a second lossy pass), and its frame rate and
resolution are the browser's to adapt. The client already has the frame
as a JPEG; sending that is one copy and costs ~100 KB/s.

The data channel's message size is limited (aiortc advertises 64 KiB;
browsers differ), so a frame travels in pieces, each a JSON text message
on the existing channel:

    {"type": "live-frame", "id": 17, "part": 0, "parts": 6, "data": "<base64 piece>"}

``data`` pieces concatenate to the base64 of the JPEG. ``id`` grows by
one per frame. Only the newest frame is assembled: a piece of an older
frame than the one in progress is dropped, and a newer frame abandons an
unfinished one (counted, never queued).
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass, field
from typing import Dict, Optional

MESSAGE_TYPE = "live-frame"
MAX_PARTS = 128
MAX_FRAME_B64 = 2 * 1024 * 1024        # a 768 px JPEG is ~100 KB; this is a guard
JPEG_MAGIC = b"\xff\xd8"


@dataclass
class Frame:
    id: int
    b64: str
    jpeg: bytes


@dataclass
class FrameAssembler:
    current_id: Optional[int] = None
    parts: Dict[int, str] = field(default_factory=dict)
    expected: int = 0
    size: int = 0
    completed: int = 0
    abandoned: int = 0
    rejected: int = 0
    last_id: int = -1
    newest: int = -1                     # highest id seen
    cutoff: int = -1                     # pieces of frames up to this id are ignored (camera turned off)

    def feed(self, msg: Dict[str, object]) -> Optional[Frame]:
        """One data-channel message; the finished frame when this piece
        completed it, else None."""
        try:
            fid = int(msg.get("id"))            # type: ignore[arg-type]
            part = int(msg.get("part"))         # type: ignore[arg-type]
            parts = int(msg.get("parts"))       # type: ignore[arg-type]
        except (TypeError, ValueError):
            self.rejected += 1
            return None
        data = msg.get("data")
        if not isinstance(data, str) or not (0 < parts <= MAX_PARTS) or not (0 <= part < parts):
            self.rejected += 1
            return None
        if fid <= self.cutoff:
            return None                          # taken before the camera was turned off
        if fid < self.newest or (fid <= self.last_id and fid != self.current_id):
            return None                          # an old frame's straggler
        self.newest = fid
        if self.current_id != fid:
            if self.current_id is not None and self.parts:
                self.abandoned += 1
            self.current_id, self.parts, self.expected, self.size = fid, {}, parts, 0
        if parts != self.expected:
            self.rejected += 1
            return None
        if part not in self.parts:
            self.size += len(data)
            if self.size > MAX_FRAME_B64:
                self.rejected += 1
                self._reset(fid)
                return None
            self.parts[part] = data
        if len(self.parts) < self.expected:
            return None
        b64 = "".join(self.parts[i] for i in range(self.expected))
        self._reset(fid)
        try:
            jpeg = base64.b64decode(b64, validate=True)
        except (binascii.Error, ValueError):
            self.rejected += 1
            return None
        if not jpeg.startswith(JPEG_MAGIC):
            self.rejected += 1
            return None
        self.completed += 1
        return Frame(fid, b64, jpeg)

    def forget(self) -> None:
        """The camera was turned off: drop the frame in progress, and every
        piece of a frame the client took before now that is still on its
        way (frame ids only grow, so the newest id seen is the line)."""
        if self.current_id is not None and self.parts:
            self.abandoned += 1
        self.cutoff = max(self.cutoff, self.newest)
        self.current_id, self.parts, self.expected, self.size = None, {}, 0, 0

    def _reset(self, fid: int) -> None:
        self.last_id = max(self.last_id, fid)
        self.current_id, self.parts, self.expected, self.size = None, {}, 0, 0


# ── Frames that ride an ask_agent request ─────────────────────────────
#
# When the speech model hands a request to the agent, the agent should see
# what the camera saw when it was asked — not a raw video feed (the agent's
# context gets no frames otherwise). The rule, in ONE place:
#
#   the newest frame, plus the most recent earlier ones, all taken within
#   REQUEST_FRAME_WINDOW_MS before the request — at most REQUEST_FRAMES_MAX.
#
# A camera that was turned off a minute ago contributes nothing (its newest
# frame is older than the window). Frames go oldest first, so the agent
# reads them in the order they happened.
REQUEST_FRAMES_MAX = 3
REQUEST_FRAME_WINDOW_MS = 10_000
RECENT_FRAMES_KEPT = 12


def select_request_frames(frames, now_ms: int, *, window_ms: int = REQUEST_FRAME_WINDOW_MS,
                          max_frames: int = REQUEST_FRAMES_MAX) -> list:
    """``frames``: ``(t_ms, jpeg)`` pairs in any order. Returns at most
    ``max_frames`` of them, oldest first, all within ``window_ms`` before
    ``now_ms`` (a frame stamped after ``now_ms`` counts as now)."""
    recent = sorted((f for f in frames if now_ms - f[0] <= window_ms), key=lambda f: f[0])
    return recent[-max_frames:] if max_frames > 0 else []


def split_frame(fid: int, jpeg: bytes, piece: int = 16000) -> list:
    """The client's side, for tests and the probe: one frame → messages."""
    b64 = base64.b64encode(jpeg).decode("ascii")
    chunks = [b64[i:i + piece] for i in range(0, len(b64), piece)] or [""]
    return [{"type": MESSAGE_TYPE, "id": fid, "part": i, "parts": len(chunks), "data": c} for i, c in enumerate(chunks)]


__all__ = [
    "Frame", "FrameAssembler", "MESSAGE_TYPE", "REQUEST_FRAMES_MAX", "REQUEST_FRAME_WINDOW_MS",
    "RECENT_FRAMES_KEPT", "select_request_frames", "split_frame",
]
