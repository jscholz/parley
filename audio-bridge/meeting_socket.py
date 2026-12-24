"""Recorder-graph transport for a normal live meeting. Only the proxy admits invitations."""
import asyncio
import base64
import logging
import time
from weakref import WeakValueDictionary

from aiohttp import web

import voice_protocol as vp
from live_sinks import ClosingTasks, sinks_for
from live_session import VoiceSession
from live_io import FRAME_BYTES, MeetingSocketIO
from live_context import LiveConfig, StartContext
from peer import make_peer_id


logger = logging.getLogger("live_voice")


class MeetingSlot:
    """Serialize starts for one meeting, including a third arrival during teardown."""

    def __init__(self):
        self.lock = asyncio.Lock()
        self.owner = None


# Held strongly by active and waiting handlers only.
_slots = WeakValueDictionary()


class MeetingSocket:
    """Validate and pump inbound controls and generation-tagged mic frames."""

    def __init__(self, ws, app=None):
        self.app = app
        self.stop = asyncio.Event()
        self.released = asyncio.Event()
        self.ws = ws
        self.mic = asyncio.Queue(25)
        self.last_image = 0

    async def microphone(self):
        while True:
            generation, pcm = await self.mic.get()
            if generation == self.session.audio_generation:
                await self.session.send_audio(pcm)
            else:
                self.io.drop_mic("stale")

    async def receive(self):
        async for msg in self.ws:
            self.io.require_ready()
            if msg.type == web.WSMsgType.BINARY and len(msg.data) == FRAME_BYTES:
                if self.session.audio_generation is not None and not self.mic.full():
                    self.mic.put_nowait((self.session.audio_generation, msg.data))
                else:
                    self.io.drop_mic("full or offline")
                continue
            if msg.type != web.WSMsgType.TEXT:
                raise ValueError()
            event = vp.decode(msg.json(), "socket", "bridge")
            if event is None:
                continue  # invalid playback report
            kind = vp.kind(event)
            if kind == "meeting-mute":
                await self.session.set_meeting_mute(event["muted"])
            elif kind == "live-playback":
                if report := self.io.playback_report(event):
                    await self.session.playback(report)
            elif kind == "agent-profile":
                await self.session.patch_profile(event)
            elif kind == "camera-off":
                self.session.on_camera_off()
            elif kind == "camera-frame":
                now = time.monotonic()
                if now - self.last_image >= 1:
                    jpeg = event["jpeg"]
                    if len(base64.b64decode(jpeg, validate=True)) > 262144:
                        raise ValueError()
                    self.last_image = now
                    self.session.on_frame_message(vp.frame(int(now * 1000), 0, 1, jpeg))
            else:
                raise ValueError()

    async def run(self, start: vp.VoiceEvent, proxy, spec, *, closing=None):
        self.io = MeetingSocketIO(self.ws, make_peer_id(), continuous_pcm=start.get("continuous_pcm") is True)
        chat = start["chat_id"]
        cfg = LiveConfig.from_env(meeting=start["meeting"], save="off")
        if not cfg.configured or not proxy:
            raise ConnectionError()
        context = StartContext.admit(cfg, self.io.peer_id, start, chat_id=chat, proxy_url=proxy,
                                     stt_spec=spec, muted=start["muted"])
        key = (self.app, context.capture_id, chat)
        slot = _slots.setdefault(key, MeetingSlot())
        sinks = await self.claim(slot, context, closing)
        try:
            await self.pump(sinks)
        finally:
            if slot.owner is self:
                slot.owner = None
            self.released.set()

    async def claim(self, slot, context, closing):
        async with slot.lock:
            previous = slot.owner
            if previous:
                logger.info("[live] meeting replaced old_peer=%s new_peer=%s capture=%s",
                            previous.io.peer_id, self.io.peer_id, context.capture_id)
                previous.stop.set()
                try:
                    await asyncio.wait_for(previous.released.wait(), 2.0)
                except TimeoutError:
                    logger.warning("[live] meeting release timed out peer=%s", previous.io.peer_id)
            # Drain this meeting independently, keeping writes tracked at app shutdown.
            sinks = sinks_for(context, closing=ClosingTasks(parent=closing))
            self.session = VoiceSession(context, self.io, sinks)
            if previous:
                self.session.resume_meeting(previous.session)
            slot.owner = self
            return sinks

    async def pump(self, sinks):
        tasks = [asyncio.create_task(coro) for coro in
                 (self.io.states(), self.io.playback(), self.receive(), self.microphone(), self.stop.wait(),
                  self.session.run(), sinks.watch_agent())]
        try:
            done, _ = await asyncio.wait(tasks[:5], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            self.io.disconnected()
            self.session.on_camera_off()
            for task in tasks:
                task.cancel()
            if self.stop.is_set():
                # A dropped client may never acknowledge the close frame.
                tasks.append(asyncio.wait_for(self.ws.close(code=1000), 0.2))
            await asyncio.gather(*tasks, return_exceptions=True)
            await sinks.drain()
            self.io.cut()


async def handle(request, proxy, spec, *, closing=None):
    ws = web.WebSocketResponse(max_msg_size=350001)
    await ws.prepare(request)
    try:
        msg = await ws.receive(timeout=14)
        if msg.type != web.WSMsgType.TEXT:
            raise ValueError()
        start = vp.decode(msg.json(), "socket", "bridge")
        if start is None or vp.kind(start) != "start":
            raise ValueError()
        await MeetingSocket(ws, getattr(request, "app", None)).run(start, proxy, spec, closing=closing)
    except (ValueError, ConnectionError, TimeoutError) as exc:
        if not ws.closed:
            protocol = isinstance(exc, ValueError)
            await ws.send_json(vp.error("protocol" if protocol else "upstream"))
            await ws.close(code=1002 if protocol else 1011)
    return ws
