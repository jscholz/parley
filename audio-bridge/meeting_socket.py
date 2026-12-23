"""Recorder-graph transport for a normal live meeting. Only the proxy admits invitations."""
import asyncio
import base64
import logging
import re
import time

from aiohttp import web

from agent_turn import AgentTurns
from live_voice import FRAME_BYTES, LiveConfig, LiveSession, MAX_PLAYBACK_FRAMES
from live_assist import configure_profile, update_profile
from peer import make_peer_id


class MeetingSocket:
    """The peer, output track and control channel for one invitation."""

    def __init__(self, ws):
        self.ws = ws
        self.peer_id = make_peer_id()
        self.extra = {}
        self.closed = False
        self.halt_event = asyncio.Event()
        self.frames = asyncio.Queue()
        self.controls = asyncio.Queue()
        self.writer = asyncio.Lock()
        self.drops = {"speaker": 0, "mic": 0}
        self.continuous_pcm = False
        self.response = None
        self.groups = {}
        self.item = None
        self.reply = 0
        self.reply_items = {}
        self.ready = asyncio.Event()
        self.last_image = 0
        self.mic = asyncio.Queue(25)

    def touch(self):
        pass  # lifetime follows the client socket

    def queued_frames(self):
        return self.frames.qsize()

    def drop(self, direction, reason):
        self.drops[direction] += 1
        logging.warning("meeting %s %s dropped=%d (%s)", self.peer_id, direction, self.drops[direction], reason)

    def halt(self, *, response=None, item=None):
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

    def feed(self, pcm, *, item, continuation=False):
        if self.frames.qsize() >= MAX_PLAYBACK_FRAMES:
            self.drop("speaker", "full")
            return
        if item != self.item:
            self.item = item
            self.reply += 1
            self.groups[self.reply] = (self.response, item)
        data = pcm if continuation else pcm.ljust(FRAME_BYTES, b"\0")
        self.frames.put_nowait((self.reply, item, data))

    def control(self, peer, msg):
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
                    if self.session.wants_playback:
                        marker["playback_ack"] = True
                    self.reply_items[reply] = item
                    await self.ws.send_json(marker)
                    previous = reply
                if reply not in self.groups or self.session.meeting_muted:
                    continue
                await self.ws.send_bytes(reply.to_bytes(4, "big") + pcm)
                self.session.sent_frame(item, pcm, socket=True)
            await asyncio.sleep(deadline - time.monotonic())

    async def microphone(self):
        while True:
            generation, pcm = await self.mic.get()
            if self.session._ready and generation == self.session._generation:
                await self.session.send_audio(pcm)
            else:
                self.drop("mic", "stale")

    async def receive(self):
        async for msg in self.ws:
            if not self.ready.is_set():
                raise ValueError()
            if msg.type == web.WSMsgType.BINARY and len(msg.data) == FRAME_BYTES:
                if self.session._ready and not self.mic.full():
                    self.mic.put_nowait((self.session._generation, msg.data))
                else:
                    self.drop("mic", "full or offline")
                continue
            if msg.type != web.WSMsgType.TEXT:
                raise ValueError()
            event = msg.json()
            kind = event.get("type") if isinstance(event, dict) else None
            if kind == "meeting-mute" and isinstance(event.get("muted"), bool):
                await self.session.set_meeting_mute(event["muted"])
            elif kind == "live-playback":
                reply = event.get("reply_id")
                if type(reply) is int and reply in self.reply_items:
                    await self.session.playback(dict(event, reply_id=self.reply_items[reply]))
            elif kind == "agent-profile":
                await update_profile(self.session, event)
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
        self.continuous_pcm = start.get("continuous_pcm") is True
        chat, capture = start["chat_id"], start["capture_id"]
        cfg = LiveConfig.from_env(meeting=start["meeting"], save="off")
        if not cfg.configured or not proxy:
            raise ConnectionError()
        self.extra.update(echo_cancelled=start.get("echoCancelled") is True, chat_id=chat,
                          meeting_url=f"{proxy.rstrip('/')}/api/parley/captures/{capture}/transcript")
        configure_profile(self, start)
        agent = AgentTurns(proxy, chat)
        self.session = LiveSession(self, cfg, self, agent, self.control)
        self.session.stt_spec = spec
        self.session.meeting_muted = start["muted"]
        tasks = [asyncio.create_task(coro) for coro in
                 (self.states(), self.playback(), self.receive(), self.microphone(), self.session.run(), agent.run())]
        try:
            done, _ = await asyncio.wait(tasks[:4], return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            self.closed = True
            self.session.on_camera_off()
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.halt()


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
