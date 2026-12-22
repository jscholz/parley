"""
Recording of a live voice call (live_voice.py): the call is a capture.

A live call is kept like a meeting: its raw material goes into a capture
folder through the proxy's capture API (docs/CAPTURE_API.md), the same
lifecycle any capture client uses, with ``kind: "live-call"``:

    POST /api/parley/captures            {kind:"live-call", linked_chat, …}
    POST /api/parley/captures/{id}/activate
    POST /api/parley/captures/{id}/segments/{n}     30 s of call audio
    POST /api/parley/captures/{id}/frames?t_ms=…    one camera frame (JPEG)
    POST /api/parley/captures/{id}/lines            transcript lines
    POST /api/parley/captures/{id}/live-notes       reconnects, counters
    POST /api/parley/captures/{id}/stop

Why the bridge is the capture's client (and not the proxy, or the
browser): the bridge is the only place where BOTH directions of the call
exist as audio — the user's microphone as it reaches the model, and the
model's voice as it is actually played to the user (after interruptions
cut it). It also sees the model's transcript events and the camera
frames. The proxy stays the only owner of capture storage; the bridge
never writes into the captures directory itself.

Audio layout. One stereo track, 24 kHz, 16-bit, left = the user's
microphone (as sent to the model), right = the model's voice as played
(taken from the outbound WebRTC track, so a reply cut short by the user
is cut short in the recording too). Sealed every ``SEGMENT_S`` seconds
into a self-contained AAC ``.m4a`` (WAV when the encoder is missing),
which the existing playback stitcher concatenates like a meeting's
segments (it downmixes to mono for playback; the stereo segments stay on
disk for anything that wants the two voices apart).

Time alignment is by ARRIVAL: each channel is placed on one wall clock
that starts when the recording does. Both sources are real-time streams
(20 ms mic frames from the browser, 20 ms frames paced out to it), so a
channel that falls behind the clock by more than ``PAD_AFTER_S`` is
padded with silence (a mic dropout records as silence, not as a shift of
everything after it).

Bounded memory: audio is sealed and handed to an upload queue every
``SEGMENT_S``; the queue holds at most ``MAX_QUEUED_SEGMENTS`` segments
and ``MAX_QUEUED_FRAMES`` frames while the proxy is unreachable. A frame
that does not fit is dropped and counted (``frames_lost``); a segment
that does not fit is too (``segments_lost``) — both end up in the
capture's manifest so a hole is never silent.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import time
import wave
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

SAMPLE_RATE = 24000
CHANNELS = 2
SEGMENT_S = 30.0
TEXT_HEARTBEAT_S = 120.0
# A channel this far behind the wall clock is padded with silence.
PAD_AFTER_S = 1.0
# …up to this close to "now".
PAD_TO_BEHIND_S = 0.0
MAX_QUEUED_SEGMENTS = 40          # 20 minutes of audio
MAX_QUEUED_FRAMES = 180           # 3 minutes of 1 Hz video
UPLOAD_RETRY_BASE_S = 1.0
UPLOAD_RETRY_MAX_S = 15.0
UPLOAD_ATTEMPTS = 6
# The lifecycle calls (activate, the closing notes, stop): fewer tries,
# shorter waits — a capture left "pending" or "recording" by one proxy
# blip is worse than a few seconds' delay at hang-up (live #6).
LIFECYCLE_ATTEMPTS = 4
LIFECYCLE_RETRY_BASE_S = 0.5
AAC_BIT_RATE = 64000
CLIENT_NAME = "live-bridge"
HTTP_TIMEOUT_S = 30.0


# ── audio: two channels on one clock ──────────────────────────────────

class StereoAligner:
    """Places two mono PCM16 streams on one sample clock and hands out
    interleaved stereo. ``left`` = user, ``right`` = model."""

    def __init__(self, clock: Callable[[], float], rate: int = SAMPLE_RATE) -> None:
        self.clock = clock
        self.rate = rate
        self.t0 = clock()
        self._ch: List[bytearray] = [bytearray(), bytearray()]
        self._filled = [0, 0]          # samples written per channel since t0
        self.emitted = 0               # stereo samples handed out since t0

    def _wall(self) -> int:
        return int(round((self.clock() - self.t0) * self.rate))

    def _pad(self, ch: int, upto: int) -> None:
        gap = upto - self._filled[ch]
        if gap > 0:
            self._ch[ch].extend(bytes(gap * 2))
            self._filled[ch] += gap

    def feed(self, ch: int, pcm: bytes) -> None:
        if len(pcm) % 2:
            pcm = pcm[:-1]
        n = len(pcm) // 2
        if not n:
            return
        now = self._wall()
        start = now - n                 # these samples ended "now"
        if start - self._filled[ch] > int(PAD_AFTER_S * self.rate) // 4:
            # A real hole in this channel (more than a quarter of the pad
            # threshold): keep its audio where it belongs in time.
            self._pad(ch, start)
        self._ch[ch].extend(pcm)
        self._filled[ch] += n
        other = 1 - ch
        if now - self._filled[other] > int(PAD_AFTER_S * self.rate):
            self._pad(other, now - int(PAD_TO_BEHIND_S * self.rate))

    def flush_pending(self) -> None:
        """End of recording: bring both channels to the same length."""
        top = max(self._filled)
        self._pad(0, top)
        self._pad(1, top)

    def take(self, max_samples: Optional[int] = None) -> bytes:
        """Interleaved stereo for every sample both channels have."""
        avail = min(len(self._ch[0]), len(self._ch[1])) // 2
        if max_samples is not None:
            avail = min(avail, max_samples)
        if avail <= 0:
            return b""
        import numpy as np
        left = np.frombuffer(bytes(self._ch[0][:avail * 2]), dtype=np.int16)
        right = np.frombuffer(bytes(self._ch[1][:avail * 2]), dtype=np.int16)
        del self._ch[0][:avail * 2]
        del self._ch[1][:avail * 2]
        self.emitted += avail
        out = np.empty(avail * 2, dtype=np.int16)
        out[0::2] = left
        out[1::2] = right
        return out.tobytes()

    def buffered(self) -> int:
        return min(len(self._ch[0]), len(self._ch[1])) // 2


def encode_segment(stereo_pcm: bytes, rate: int = SAMPLE_RATE) -> Tuple[bytes, str]:
    """A self-contained file for one segment: AAC in MP4 (``audio/mp4``),
    or WAV (``audio/wav``) when PyAV cannot encode AAC."""
    try:
        import av  # type: ignore
        import numpy as np

        buf = io.BytesIO()
        container = av.open(buf, "w", format="mp4")
        stream = container.add_stream("aac", rate=rate)
        stream.layout = "stereo"
        stream.bit_rate = AAC_BIT_RATE
        arr = np.frombuffer(stereo_pcm, dtype=np.int16).reshape(1, -1)
        frame = av.AudioFrame.from_ndarray(arr, format="s16", layout="stereo")
        frame.sample_rate = rate
        for packet in stream.encode(frame):
            container.mux(packet)
        for packet in stream.encode(None):
            container.mux(packet)
        container.close()
        data = buf.getvalue()
        if data:
            return data, "audio/mp4"
    except Exception as e:  # pragma: no cover — depends on the PyAV build
        logger.warning("[live-rec] AAC encode failed (%s); storing WAV", type(e).__name__)
    return wav_bytes(stereo_pcm, rate), "audio/wav"


def wav_bytes(stereo_pcm: bytes, rate: int = SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(CHANNELS)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(stereo_pcm)
    return buf.getvalue()


# ── the capture client ────────────────────────────────────────────────

@dataclass
class _Upload:
    kind: str                          # segment | frame | lines | notes
    path: str
    body: Any                          # bytes or a JSON-able dict
    headers: Dict[str, str] = field(default_factory=dict)
    attempts: int = 0


def _outcome(status: int, code: Any = None) -> str:
    if 200 <= status < 300:
        return "ok"
    if status in (0, 401, 403, 408, 425, 429) or status >= 500 or (status == 409 and code == "sha_mismatch"):
        return "retry"
    return f"terminal: {code or status}"


class LiveRecorder:
    """One call's capture. Every method that the call's hot paths use
    (``feed_user``, ``feed_model``, ``add_frame``, ``add_line``) is
    synchronous and never waits on the network."""

    def __init__(
        self,
        proxy_url: str,
        chat_id: Optional[str],
        *,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], float] = time.time,
        encode: Callable[[bytes], Tuple[bytes, str]] = encode_segment,
        title: Optional[str] = None,
        text_only: bool = False,
    ) -> None:
        self.proxy_url = (proxy_url or "http://127.0.0.1:3001").rstrip("/")
        self.chat_id = chat_id or None
        self.clock = clock
        self.wall = wall
        self.encode = encode
        self.title = title
        self.text_only = text_only
        self.capture_id: Optional[str] = None
        self.started_wall_ms = int(wall() * 1000)
        self.audio = StereoAligner(clock)
        self._seq = 0
        self._segments: List[_Upload] = []
        self._frames: List[_Upload] = []
        self._other: List[_Upload] = []
        self._wake = asyncio.Event()
        self._task: Optional[asyncio.Task] = None
        self._closing = False
        # Set by close() only once the tail segment and the closing notes
        # are queued: the upload loop may finish only after that (a loop
        # that ended on _closing alone raced close() and dropped the last
        # segment — found against a real server, 2026-12-20).
        self._drained = False
        self._closed = asyncio.Event()
        self._ready = asyncio.Event()      # capture exists (or never will)
        self.failed = False                # lifecycle command failed
        self.on_open: Optional[Callable[[Optional[str]], None]] = None
        self.frames_kept = 0
        self.frames_lost = 0
        self.segments_lost = 0
        self.lines_sent = 0
        # Arrived before the recording began (no capture clock yet): not
        # kept, but counted, so the manifest says so (live #7).
        self.before_start = 0
        self._seal_tasks: set = set()

    # ── time ──────────────────────────────────────────────────────────

    def t_ms(self) -> int:
        """Milliseconds since the recording began (the capture clock)."""
        return max(0, int(round((self.clock() - self.audio.t0) * 1000)))

    def wall_ms(self, t_ms: int) -> int:
        return self.started_wall_ms + int(t_ms)

    # ── lifecycle ─────────────────────────────────────────────────────

    @property
    def begun(self) -> bool:
        """The recording began (begin() ran): its clock is the call's."""
        return self._task is not None

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="live-recorder")

    def begin(self) -> None:
        """The call is connected (its first microphone audio arrived):
        the recording starts now — its clock, and the capture. A call
        that never connects never makes a capture."""
        if self._task is not None:
            return
        self.audio = StereoAligner(self.clock)
        self.started_wall_ms = int(self.wall() * 1000)
        self.start()

    async def _run(self) -> None:
        try:
            await self._run_inner()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("[live-rec] %s recorder failed", self.capture_id)
        finally:
            self._ready.set()
            self._closed.set()

    async def _run_inner(self) -> None:
        import aiohttp  # type: ignore

        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=HTTP_TIMEOUT_S)) as http:
            self._http = http
            try:
                await self._open()
            finally:
                self._ready.set()
            while True:
                item = self._next()
                if item is None:
                    if self._drained:
                        break
                    self._wake.clear()
                    # A silent text call has no segment uploads to keep
                    # the proxy's ten-minute stale-capture sweep at bay.
                    if self.text_only and self.capture_id:
                        try:
                            await asyncio.wait_for(self._wake.wait(), timeout=TEXT_HEARTBEAT_S)
                        except asyncio.TimeoutError:
                            self.note(self._counters())
                    else:
                        await self._wake.wait()
                    continue
                if self.capture_id is None:
                    continue           # no capture: nothing can be kept
                outcome = await self._deliver(item)
                if outcome == "ok" and item.kind == "segment" and self.failed:
                    # A stored segment implies activation, even if its POST lost the ack.
                    self.failed = False
                    self._opened()
                if outcome != "ok":
                    item.attempts += 1
                    if outcome != "retry" or item.attempts >= UPLOAD_ATTEMPTS:
                        logger.warning("[live-rec] %s %s given up after %d attempts", self.capture_id, item.path, item.attempts)
                        if item.kind == "frame":
                            self.frames_lost += 1
                        elif item.kind == "segment":
                            self.segments_lost += 1
                        continue
                    self._requeue(item)
                    await asyncio.sleep(min(UPLOAD_RETRY_MAX_S, UPLOAD_RETRY_BASE_S * (2 ** (item.attempts - 1))))
            if self.capture_id is not None:
                await self._lifecycle("/live-notes", self._counters())
                status = await self._lifecycle("/stop", {})
                if _outcome(status) != "ok":
                    self.failed = True
                    return
                logger.info(
                    "[live-rec] %s closed: %d segments, %d frames kept, %d frames lost, %d segments lost, %d lines",
                    self.capture_id, self._seq, self.frames_kept, self.frames_lost, self.segments_lost, self.lines_sent,
                )

    def _counters(self) -> Dict[str, Any]:
        return {"counters": {
            "frames_lost_upload": self.frames_lost,
            "segments_lost_upload": self.segments_lost,
            "items_before_start": self.before_start,
        }}

    async def _lifecycle(self, suffix: str, body: Dict[str, Any]) -> int:
        """A lifecycle POST, with bounded retries for temporary failures (live #6)."""
        status = 0
        for attempt in range(LIFECYCLE_ATTEMPTS):
            status = await self._post_json(suffix, body)
            outcome = _outcome(status)
            if outcome != "retry":
                if outcome != "ok":
                    logger.warning("[live-rec] %s %s %s", self.capture_id, suffix, outcome)
                return status
            if attempt + 1 < LIFECYCLE_ATTEMPTS:
                await asyncio.sleep(LIFECYCLE_RETRY_BASE_S * (2 ** attempt))
        logger.warning("[live-rec] %s %s failed after %d attempts (last %s)",
                       self.capture_id, suffix, LIFECYCLE_ATTEMPTS, status)
        return status

    async def _open(self) -> None:
        from datetime import datetime

        title = self.title or f"Live call {datetime.fromtimestamp(self.started_wall_ms / 1000).strftime('%Y-%m-%d %H:%M')}"
        body = {
            "kind": "live-call", "title": title, "diarize": False, "auto_ingest": False,
            **({"text_only": True} if self.text_only else {}),
            **({"linked_chat": self.chat_id} if self.chat_id else {}),
        }
        for attempt in range(3):
            status, data = await self._request("POST", "/api/parley/captures", json_body=body)
            if status in (200, 201) and isinstance(data, dict) and isinstance(data.get("capture"), dict):
                self.capture_id = str(data["capture"].get("id") or "") or None
                break
            logger.warning("[live-rec] capture create answered %s (attempt %d)", status, attempt + 1)
            await asyncio.sleep(0.5 * (attempt + 1))
        if self.capture_id is None:
            self.failed = True
            logger.warning("[live-rec] call is NOT being recorded: the proxy did not create a capture")
            self._opened()
            return
        status = await self._lifecycle("/activate", {})
        if _outcome(status) != "ok":
            # Keep draining buffered media. A segment can activate a pending capture.
            self.failed = True
            self._opened()
            return
        logger.info("[live-rec] call recording as %s (activate %s, chat=%s)", self.capture_id, status, (self.chat_id or "-")[:24])
        self._opened()

    def _opened(self) -> None:
        if self.on_open is not None:
            try:
                self.on_open(None if self.failed else self.capture_id)
            except Exception:
                logger.debug("[live-rec] on_open failed", exc_info=True)

    async def close(self, reason: str = "call ended") -> None:
        """End of call (any kind): seal the tail, deliver everything, stop."""
        if self._closing:
            await self._closed.wait()
            return
        self._closing = True
        if self._task is None:
            # Never began (the call never connected): nothing to keep.
            self._ready.set()
            self._closed.set()
            return
        if not self.text_only:
            self.audio.flush_pending()
            self._seal(final=True)
        if self._seal_tasks:
            await asyncio.gather(*list(self._seal_tasks), return_exceptions=True)
        self.note({"ended": {"t_ms": self.t_ms(), "reason": reason}})
        self._drained = True
        self.start()
        self._wake.set()
        await self._closed.wait()

    # ── hot-path inputs (synchronous) ─────────────────────────────────

    def feed_user(self, pcm: bytes) -> None:
        if self.text_only or self._closing or self._task is None:
            return
        self.audio.feed(0, pcm)
        self._maybe_seal()

    def feed_model(self, pcm: bytes) -> None:
        if self.text_only or self._closing or self._task is None:
            return
        self.audio.feed(1, pcm)
        self._maybe_seal()

    def add_frame(self, jpeg: bytes, t_ms: Optional[int] = None) -> bool:
        """Keep one camera frame. False when it had to be dropped."""
        if self.text_only or self._closing or not jpeg:
            return False
        if self._task is None:
            self.before_start += 1
            return False
        t = self.t_ms() if t_ms is None else int(t_ms)
        if len(self._frames) >= MAX_QUEUED_FRAMES:
            self.frames_lost += 1
            return False
        self.frames_kept += 1
        self._frames.append(_Upload("frame", f"/frames?t_ms={t}", jpeg, {"content-type": "image/jpeg"}))
        self._wake.set()
        return True

    def add_line(self, *, role: str, item_id: str, text: str, t_ms: Optional[int] = None,
                 interrupted: bool = False, live_ask=None) -> None:
        if self._closing or not text.strip():
            return
        if self._task is None:
            self.before_start += 1
            return
        t = self.t_ms() if t_ms is None else int(t_ms)
        line = {"item_id": item_id or f"anon_{t}", "role": role, "text": text.strip(),
                "t_ms": t, "at": self.wall_ms(t), **({"live_ask": live_ask} if live_ask else {}), **({"interrupted": True} if interrupted else {})}
        self.lines_sent += 1
        self._other.append(_Upload("lines", "/lines", {"lines": [line]}))
        self._wake.set()

    def note(self, note: Dict[str, Any]) -> None:
        """Something the manifest should say about the call (a reconnect,
        the end, counters)."""
        if self._task is None and not self._closing:
            return                     # no capture will exist to say it in
        self._other.append(_Upload("notes", "/live-notes", note))
        self._wake.set()

    # ── sealing ───────────────────────────────────────────────────────

    def _maybe_seal(self) -> None:
        if self.audio.buffered() >= int(SEGMENT_S * SAMPLE_RATE):
            self._seal()

    def _seal(self, final: bool = False) -> None:
        start_sample = self.audio.emitted
        pcm = self.audio.take(None if final else int(SEGMENT_S * SAMPLE_RATE))
        if not pcm:
            return
        seq = self._seq
        self._seq += 1
        t0_ms = int(round(start_sample * 1000 / SAMPLE_RATE))
        task = asyncio.ensure_future(self._encode_and_queue(seq, t0_ms, pcm))
        self._seal_tasks.add(task)
        task.add_done_callback(self._seal_tasks.discard)

    async def _encode_and_queue(self, seq: int, t0_ms: int, pcm: bytes) -> None:
        loop = asyncio.get_running_loop()
        try:
            data, mime = await loop.run_in_executor(None, self.encode, pcm)
        except Exception as e:
            logger.warning("[live-rec] segment %d encode failed: %s", seq, e)
            data, mime = wav_bytes(pcm), "audio/wav"
        import hashlib
        if len(self._segments) >= MAX_QUEUED_SEGMENTS:
            self.segments_lost += 1
            logger.warning("[live-rec] segment %d dropped: upload queue full", seq)
            return
        self._segments.append(_Upload(
            "segment", f"/segments/{seq}", data,
            {"content-type": mime, "x-parley-t0-ms": str(t0_ms),
             "x-parley-sha256": hashlib.sha256(data).hexdigest()},
        ))
        self._wake.set()

    # ── delivery ──────────────────────────────────────────────────────

    def _next(self) -> Optional[_Upload]:
        # Segments first (the audio is the call), then text, then frames.
        for q in (self._segments, self._other, self._frames):
            if q:
                return q.pop(0)
        return None

    def _requeue(self, item: _Upload) -> None:
        q = {"segment": self._segments, "frame": self._frames}.get(item.kind, self._other)
        q.insert(0, item)

    async def _deliver(self, item: _Upload) -> str:
        path = f"/api/parley/captures/{self.capture_id}{item.path}"
        if isinstance(item.body, (bytes, bytearray)):
            status, response = await self._request("POST", path, data=bytes(item.body), headers=item.headers)
        else:
            status, response = await self._request("POST", path, json_body=item.body)
        code = response.get("code") if item.kind == "segment" and isinstance(response, dict) else None
        outcome = _outcome(status, code)
        if outcome.startswith("terminal"):
            logger.warning("[live-rec] %s %s refused (%s)", self.capture_id, item.path, outcome)
        return outcome

    async def _post_json(self, suffix: str, body: Dict[str, Any]) -> int:
        status, _ = await self._request("POST", f"/api/parley/captures/{self.capture_id}{suffix}", json_body=body)
        return status

    async def _request(self, method: str, path: str, *, json_body: Any = None, data: Optional[bytes] = None,
                       headers: Optional[Dict[str, str]] = None) -> Tuple[int, Any]:
        hdrs = {"x-parley-client": CLIENT_NAME, **(headers or {})}
        try:
            kwargs: Dict[str, Any] = {"headers": hdrs}
            if json_body is not None:
                kwargs["json"] = json_body
            if data is not None:
                kwargs["data"] = data
            async with self._http.request(method, self.proxy_url + path, **kwargs) as resp:
                text = await resp.text()
                try:
                    body = json.loads(text) if text else None
                except ValueError:
                    body = None
                return resp.status, body
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.debug("[live-rec] %s %s failed: %s", method, path, e)
            return 0, None


__all__ = [
    "LiveRecorder", "StereoAligner", "encode_segment", "wav_bytes",
    "SAMPLE_RATE", "SEGMENT_S",
]
