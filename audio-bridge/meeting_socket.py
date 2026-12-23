"""Recorder-graph transport for a normal live meeting. Only the proxy admits invitations."""
import asyncio
import base64
import re
import time

from aiohttp import web

from live_sinks import sinks_for
from live_session import VoiceSession
from live_io import FRAME_BYTES, MeetingSocketIO
from live_context import LiveConfig, StartContext
from peer import make_peer_id


class MeetingSocket:
    """Validate and pump inbound controls and generation-tagged mic frames."""

    def __init__(self, ws):
        self.ws = ws
        self.io = MeetingSocketIO(ws, make_peer_id())
        self.mic = asyncio.Queue(25)
        self.last_image = 0

    async def microphone(self):
        while True:
            generation, pcm = await self.mic.get()
            if generation == self.session.audio_generation:
                await self.session.send_audio(pcm)
            else:
                self.io.drop("mic", "stale")

    async def receive(self):
        async for msg in self.ws:
            if not self.io.ready.is_set():
                raise ValueError()
            if msg.type == web.WSMsgType.BINARY and len(msg.data) == FRAME_BYTES:
                if self.session.audio_generation is not None and not self.mic.full():
                    self.mic.put_nowait((self.session.audio_generation, msg.data))
                else:
                    self.io.drop("mic", "full or offline")
                continue
            if msg.type != web.WSMsgType.TEXT:
                raise ValueError()
            event = msg.json()
            kind = event.get("type") if isinstance(event, dict) else None
            if kind == "meeting-mute" and isinstance(event.get("muted"), bool):
                await self.session.set_meeting_mute(event["muted"])
            elif kind == "live-playback":
                reply = event.get("reply_id")
                if type(reply) is int and reply in self.io.reply_items:
                    await self.session.playback(dict(event, reply_id=self.io.reply_items[reply]))
            elif kind == "agent-profile":
                await self.session.patch_profile(event)
            elif kind == "camera-off":
                self.session.on_camera_off()
            elif kind == "camera-frame" and isinstance(event.get("jpeg"), str):
                now = time.monotonic()
                if now - self.last_image >= 1:
                    jpeg = event["jpeg"]
                    if len(base64.b64decode(jpeg, validate=True)) > 262144:
                        raise ValueError()
                    self.last_image = now
                    self.session.on_frame_message(dict(id=int(now * 1000), part=0, parts=1, data=jpeg))
            else:
                raise ValueError()

    async def run(self, start, proxy, spec):
        self.io.continuous_pcm = start.get("continuous_pcm") is True
        chat = start["chat_id"]
        cfg = LiveConfig.from_env(meeting=start["meeting"], save="off")
        if not cfg.configured or not proxy:
            raise ConnectionError()
        context = StartContext.admit(cfg, self.io.peer_id, start, chat_id=chat, proxy_url=proxy,
                                     stt_spec=spec, muted=start["muted"])
        sinks = sinks_for(context)
        self.session = VoiceSession(context, self.io, sinks)
        tasks = [asyncio.create_task(coro) for coro in
                 (self.io.states(), self.io.playback(), self.receive(), self.microphone(), self.session.run(), sinks.agent.run())]
        try:
            done, _ = await asyncio.wait(tasks[:4], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            self.io.closed = True
            self.session.on_camera_off()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.io.cut()


async def handle(request, proxy, spec):
    ws = web.WebSocketResponse(max_msg_size=350001)
    await ws.prepare(request)
    try:
        msg = await ws.receive(timeout=14)
        if msg.type != web.WSMsgType.TEXT:
            raise ValueError()
        start = msg.json()
        if not (isinstance(start, dict) and start.get("type") == "start" and start.get("mode") == "live"
                and start.get("liveCallSave") == "off" and isinstance(start.get("muted"), bool)
                and all(isinstance(start.get(k), str) and start[k].strip() for k in ("meeting", "chat_id", "capture_id"))
                and re.fullmatch(r"cap_[0-9]+_[0-9a-f]{6}", start["capture_id"])):
            raise ValueError()
        await MeetingSocket(ws).run(start, proxy, spec)
    except (ValueError, ConnectionError, TimeoutError) as exc:
        if not ws.closed:
            protocol = isinstance(exc, ValueError)
            await ws.send_json(dict(type="error", code="protocol" if protocol else "upstream"))
            await ws.close(code=1002 if protocol else 1011)
    return ws
