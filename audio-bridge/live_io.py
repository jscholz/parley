"""Client connections. Progress is measured at dequeue or completed socket write."""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Callable, Protocol

import live_protocol as proto

logger = logging.getLogger("live_voice")
FRAME_MS = 20
FRAME_BYTES = proto.SAMPLE_RATE * FRAME_MS // 1000 * 2
MAX_PLAYBACK_FRAMES = 5 * 60 * 1000 // FRAME_MS


class VoiceIO(Protocol):
    grouped_replies: bool
    continuous_pcm: bool

    @property
    def closed(self) -> bool: ...
    def touch(self) -> None: ...
    def send_event(self, msg: dict) -> bool: ...
    def play(self, pcm: bytes, *, item: str, response=None, continuation=False) -> None: ...
    def cut(self, *, response=None, item=None) -> None: ...
    def finish(self) -> None: ...
    def queued_frames(self) -> int: ...
    def tap(self, speaker: Callable | None) -> None: ...
    def progress(self, callback: Callable, wants_playback: bool) -> None: ...
    def hold(self, held: bool) -> None: ...  # send no reply audio while held
    async def close(self) -> None: ...


class RtcIO:
    grouped_replies = continuous_pcm = False
    ends_with_client = False  # the bridge ends an abandoned peer itself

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

    def cut(self, *, response=None, item=None):
        self.track.halt()
        self.track.halt_event.clear()

    def finish(self):
        pass

    def queued_frames(self):
        return self.track.queued_frames()


class MeetingSocketIO:
    grouped_replies = True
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

    def tap(self, speaker):
        self.speaker = speaker

    def progress(self, callback, wants_playback):
        self.sent_frame = callback
        self.wants_playback = wants_playback

    def hold(self, held):
        self.held = held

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
            self.controls.put_nowait(dict(type="live-interrupted", reply_id=i))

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
        if msg["type"] == "live-delegation":
            self.controls.put_nowait(msg)
        elif msg["type"] == "live-state" and msg["state"] in ("ready", "reconnecting", "failed", "ended"):
            if msg["state"] == "reconnecting":
                self.reply_items.clear()
            self.controls.put_nowait(msg)
        return True

    async def states(self):
        async with asyncio.timeout(14):
            while not self.ready.is_set():
                msg = await self.controls.get()
                if msg.get("state") == "ready":
                    await self.ws.send_json(dict(type="ready", speak_control=True))
                    self.ready.set()
                elif msg.get("state") in ("ended", "failed"):
                    raise ConnectionError()
        while True:
            msg = await self.controls.get()
            async with self.writer:
                await self.ws.send_json(msg)
            if msg["type"] == "live-state" and msg.get("state") in ("ended", "failed"):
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
                    await self.ws.send_json(dict(type="live-reply-end", reply_id=reply))
                    continue
                deadline = max(deadline, time.monotonic() - .001) + len(pcm) / 48000
                if reply != previous:
                    marker = dict(type="live-reply", reply_id=reply)
                    if self.wants_playback:
                        marker["playback_ack"] = True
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


def attach(peer, context) -> None:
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
    sinks = sinks_for(context)
    if sinks.agent:
        peer.parley_stream_task = asyncio.create_task(
            sinks.agent.run(), name=f"live-agent-stream-{peer.peer_id[:8]}",
        )
    session = VoiceSession(context, RtcIO(peer, track, stt_bridge._send_data_channel), sinks)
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
