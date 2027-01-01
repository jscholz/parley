"""Client connections. Progress is measured at dequeue or completed socket write."""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Callable, Protocol

import voice_protocol as vp
import live_protocol as proto

logger = logging.getLogger("live_voice")
FRAME_MS = 20
FRAME_BYTES = proto.SAMPLE_RATE * FRAME_MS // 1000 * 2
MAX_PLAYBACK_FRAMES = 5 * 60 * 1000 // FRAME_MS


@dataclass(frozen=True)
class PlayoutObservation:
    """Bench snapshot. Track sample clock or socket reply lookup and item lifetime."""
    samples: int | None = None
    reply_item: str | None = None
    in_flight: bool = False
    current: bool = False


@dataclass(frozen=True)
class ResponseEnd:
    finish: bool = False
    mute: bool = False
    discard_tail: bool = False
    stale: bool = False
    report_cancel: bool = False


class VoiceIO(Protocol):
    ends_with_client: bool
    pad_each_item: bool

    def observe(self, *, reply=None, item=None) -> PlayoutObservation: ...
    def report_playout(self, item, ms, sample) -> None: ...
    def accepts_report(self, item, current, previous) -> bool: ...
    def reply_ended(self, reply, cut, response, item) -> ResponseEnd: ...
    def response_ended(self, rid, status, active, response) -> ResponseEnd: ...
    def clear_playback(self, target, item, response, current) -> bool: ...
    def audio_response(self, rid, active) -> str | None: ...
    def continue_item(self, tail, item, response) -> bool: ...

    @property
    def closed(self) -> bool: ...
    def touch(self) -> None: ...
    def send_event(self, msg: vp.VoiceEvent) -> bool: ...
    def play(self, pcm: bytes, *, item: str, response=None, continuation=False) -> None: ...
    def cut(self, *, response=None, item=None) -> None: ...
    def finish(self) -> None: ...
    def queued_frames(self) -> int: ...
    def tap(self, speaker: Callable | None) -> None: ...
    def progress(self, callback: Callable, wants_playback: bool) -> None: ...
    def hold(self, held: bool) -> None: ...  # send no reply audio while held
    def cue(self, pcm: bytes, *, before_next: bool = False) -> bool: ...  # a call cue in the reply track
    async def close(self) -> None: ...


class RtcIO:
    pad_each_item = True
    ends_with_client = False  # the bridge ends an abandoned peer itself

    def observe(self, *, reply=None, item=None):
        return PlayoutObservation(samples=self.track.sample_position)

    def report_playout(self, item, ms, sample):
        # Every 200 ms and at queue drain, including short replies.
        if ms % 200 == 20 or not self.queued_frames():
            self.send_event(vp.playout(item, ms, sample))

    def accepts_report(self, item, current, previous):
        return item in (current, previous)

    def reply_ended(self, reply, cut, response, item):
        return ResponseEnd()

    def response_ended(self, rid, status, active, response):
        return ResponseEnd(report_cancel=bool(rid and status == proto.STATUS_CANCELLED
                                              and active in (rid, "active")))

    def clear_playback(self, target, item, response, current):
        self.cut()
        return True  # discard the entire tail

    def audio_response(self, rid, active):
        return None  # RTC frames follow items

    def continue_item(self, tail, item, response):
        return False

    def __init__(self, peer, track, send):
        self.peer, self.track, self.send = peer, track, send

    @property
    def closed(self):
        return self.peer.closed

    async def close(self):
        await self.peer.close()

    def touch(self):
        self.peer.touch()

    def send_event(self, msg):
        try:
            return bool(self.send(self.peer, msg))
        except Exception:
            return False

    def tap(self, speaker):
        if self.track is not None:
            self.track.on_frame = speaker

    def progress(self, callback, wants_playback):
        if self.track is not None:
            self.track.on_live_frame = callback if wants_playback else None

    def hold(self, held):
        pass  # an interrupted track is already silent

    def play(self, pcm, *, item, response=None, continuation=False):
        self.track.feed(pcm, item=item)

    def cue(self, pcm, *, before_next=False):
        """A call cue (live_cues.py) in the same track as the voice, so the
        phone's echo canceller has it as far-end audio. ``before_next``:
        queued as plain frames ahead of whatever audio is fed next (no
        item: it is not reply audio, so no playout marker counts it);
        otherwise mixed over what is going out now. True when sent."""
        if self.track is None:
            return False
        if before_next:
            size = self.track.frame_bytes
            for i in range(0, len(pcm), size):
                self.track.feed(pcm[i:i + size])
            return True
        overlay = getattr(self.track, "overlay", None)
        if overlay is None:
            return False
        overlay(pcm)
        return True

    def cut(self, *, response=None, item=None):
        self.track.halt()
        self.track.halt_event.clear()

    def finish(self):
        pass

    def queued_frames(self):
        return self.track.queued_frames()


class MeetingSocketIO:
    pad_each_item = False
    ends_with_client = True  # lifetime follows the phone's socket

    def __init__(self, ws, peer_id, continuous_pcm=False):
        self.ws = ws
        self.peer_id = peer_id
        self.closed = False
        self.frames = asyncio.Queue()
        self.controls = asyncio.Queue()
        self.writer = asyncio.Lock()
        self.drops = {"speaker": 0, "mic": 0}
        self.continuous_pcm = continuous_pcm
        self.groups = {}
        self.item = None
        self.reply = 0
        self.reply_items = {}
        self.ready = asyncio.Event()
        self.wants_playback = False
        self.held = False
        self.sent_frame = lambda item, pcm: None
        self.speaker = None

    def observe(self, *, reply=None, item=None):
        return PlayoutObservation(reply_item=self.reply_items.get(reply),
                                  in_flight=any(name == item for _, name in self.groups.values()),
                                  current=item == self.item)

    def require_ready(self):
        if not self.ready.is_set():
            raise ValueError()

    def playback_report(self, event):
        reply = event.get("reply_id")
        if type(reply) is int and reply in self.reply_items:
            return dict(event, reply_id=self.reply_items[reply])

    def disconnected(self):
        self.closed = True

    def drop_mic(self, reason):
        self.drop("mic", reason)

    def report_playout(self, item, ms, sample):
        pass  # the socket writer sends reply markers

    def accepts_report(self, item, current, previous):
        return True  # already resolved by playback_report

    def reply_ended(self, reply, cut, response, item):
        if not cut:
            return ResponseEnd(finish=reply in (item, response))
        if reply == response:
            self.cut(response=reply)
        else:
            self.cut(item=reply)
        return ResponseEnd(mute=reply == response, discard_tail=reply in (item, response))

    def response_ended(self, rid, status, active, response):
        cancelled = status in ("cancelled", "canceled")
        if cancelled and rid:
            self.cut(response=rid)
        return ResponseEnd(mute=bool(cancelled and rid),
                           discard_tail=bool(cancelled and rid and rid == response),
                           finish=not cancelled and (not rid or not response or rid == response),
                           stale=bool(rid and active not in (None, rid, "active")))

    def clear_playback(self, target, item, response, current):
        if not target and not item:
            return False
        self.cut(response=target, item=item)
        return (not target or target == response) and (not item or item == current)

    def audio_response(self, rid, active):
        return rid or active or ""

    def continue_item(self, tail, item, response):
        if not self.continuous_pcm:
            return False
        self.play(bytes(tail), item=item, response=response, continuation=True)
        return True

    def tap(self, speaker):
        self.speaker = speaker

    def progress(self, callback, wants_playback):
        self.sent_frame = callback
        self.wants_playback = wants_playback

    def hold(self, held):
        self.held = held

    def cue(self, pcm, *, before_next=False):
        return False  # never in a meeting: the room would hear it

    async def close(self):
        await self.ws.close()

    def touch(self):
        pass  # lifetime follows the client socket

    def queued_frames(self):
        return self.frames.qsize()

    def drop(self, direction, reason):
        self.drops[direction] += 1
        logging.warning("meeting %s %s dropped=%d (%s)", self.peer_id, direction, self.drops[direction], reason)

    def cut(self, *, response=None, item=None):
        ids = {i for i, (rid, name) in self.groups.items()
               if (response is None or response == rid) and (item is None or item == name)}
        if not ids:
            return
        for _ in range(self.frames.qsize()):
            frame = self.frames.get_nowait()
            if frame[0] not in ids:
                self.frames.put_nowait(frame)
        if self.reply in ids:
            self.item = None
        for i in sorted(ids):
            del self.groups[i]
            self.controls.put_nowait(vp.interrupted(i))

    def finish(self):
        if self.item is not None and self.continuous_pcm:
            # Ordered behind the tail, even if the PCM queue is full.
            self.frames.put_nowait((self.reply, self.item, None))
        self.item = None

    def play(self, pcm, *, item, response=None, continuation=False):
        if self.frames.qsize() >= MAX_PLAYBACK_FRAMES:
            self.drop("speaker", "full")
            return
        if item != self.item:
            self.item = item
            self.reply += 1
            self.groups[self.reply] = (response, item)
        data = pcm if continuation else pcm.ljust(FRAME_BYTES, b"\0")
        self.frames.put_nowait((self.reply, item, data))

    def send_event(self, msg):
        if vp.kind(msg) == "live-delegation":
            self.controls.put_nowait(msg)
        elif vp.kind(msg) == "live-state" and msg["state"] in ("ready", "reconnecting", "failed", "ended"):
            if msg["state"] == "reconnecting":
                self.reply_items.clear()
            self.controls.put_nowait(msg)
        return True

    async def states(self):
        async with asyncio.timeout(14):
            while not self.ready.is_set():
                msg = await self.controls.get()
                if msg.get("state") == "ready":
                    await self.ws.send_json(vp.ready())
                    self.ready.set()
                elif msg.get("state") in ("ended", "failed"):
                    raise ConnectionError()
        while True:
            msg = await self.controls.get()
            async with self.writer:
                await self.ws.send_json(msg)
            if vp.kind(msg) == "live-state" and msg.get("state") in ("ended", "failed"):
                return

    async def playback(self):
        await self.ready.wait()
        previous = 0
        deadline = time.monotonic()
        while True:
            reply, item, pcm = await self.frames.get()
            async with self.writer:
                if reply not in self.groups:
                    continue
                if pcm is None:
                    await self.ws.send_json(vp.reply_end(reply))
                    continue
                deadline = max(deadline, time.monotonic() - .001) + len(pcm) / 48000
                if reply != previous:
                    marker = vp.reply(reply, self.wants_playback)
                    self.reply_items[reply] = item
                    await self.ws.send_json(marker)
                    previous = reply
                if reply not in self.groups or self.held:
                    continue
                await self.ws.send_bytes(reply.to_bytes(4, "big") + pcm)
                self.sent_frame(item, pcm)
                if self.speaker:
                    self.speaker(pcm)
            await asyncio.sleep(deadline - time.monotonic())

def make_mic_resampler():
    """Browser mic frames (48 kHz, usually stereo) → 24 kHz mono int16."""
    from av.audio.resampler import AudioResampler  # type: ignore

    return AudioResampler(format="s16", layout="mono", rate=proto.SAMPLE_RATE)


def mic_frame_to_pcm(resampler, frame) -> bytes:
    out = bytearray()
    for resampled in resampler.resample(frame):
        out.extend(resampled.to_ndarray().tobytes())
    return bytes(out)


async def _pump_mic(track, session, peer) -> None:
    """Forward the inbound mic track to the live session, continuously."""
    resampler = make_mic_resampler()
    last_touch = 0.0
    try:
        while True:
            frame = await track.recv()
            now = time.monotonic()
            if now - last_touch >= 5.0:
                last_touch = now
                peer.touch()
            session.announce_if_needed()
            pcm = mic_frame_to_pcm(resampler, frame)
            if pcm:
                await session.send_audio(pcm)
    except asyncio.CancelledError:
        raise
    except Exception as e:  # MediaStreamError when the remote half-closes
        logger.debug("[live] peer %s mic pump exit: %s", peer.peer_id, e)


def attach(peer, context, *, closing=None) -> None:
    """Wire a ``live`` peer: outbound track, mic forwarder, session,
    and the agent watcher. Call before the offer is answered so the SDP
    advertises the outbound track."""
    from live_sinks import sinks_for
    from live_session import VoiceSession
    import stt_bridge
    from tts_bridge import PCMTrack

    track = PCMTrack(sample_rate=proto.SAMPLE_RATE, max_frames=MAX_PLAYBACK_FRAMES)
    peer.pc.addTrack(track)

    chat_id = context.chat_id
    sinks = sinks_for(context, closing=closing)
    if sinks.can_ask:
        peer.parley_stream_task = asyncio.create_task(
            sinks.watch_agent(), name=f"live-agent-stream-{peer.peer_id[:8]}",
        )
    session = VoiceSession(context, RtcIO(peer, track, stt_bridge.send_data_channel), sinks)
    peer.live_session = session
    peer.live_task = asyncio.create_task(session.run(), name=f"live-session-{peer.peer_id[:8]}")

    @peer.pc.on("track")
    async def _on_track(remote):
        if remote.kind != "audio" or peer.stt_task is not None:
            return
        peer.stt_task = asyncio.create_task(
            _pump_mic(remote, session, peer), name=f"live-mic-{peer.peer_id[:8]}",
        )

    logger.info(
        "[live] peer %s live voice attached (server=%s, chat=%s)",
        peer.peer_id, context.config.host(), str(chat_id)[:12] if chat_id else "<none: cannot delegate>",
    )
