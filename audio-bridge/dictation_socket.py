"""A take outlives its transport. Only contiguous, retained PCM is acknowledged."""
import asyncio
import json
from contextlib import suppress

from aiohttp import web, WSMsgType

import dictation_final
import stt_bridge
import voice_protocol as vp
from providers import CapabilityMissing, require_stt_capability, supported_keyterms
from providers.base import STT_LIVE


FINISH_SECONDS = 10
MAX_TAKES = 2
MAX_EVENT_BYTES = 1024 * 1024


class Take:
    mode = "stream"
    on_transcript = None
    socket = expiry = owner = sender = None
    seq = 0
    interim = ""
    event_bytes = 0
    overflow = False
    finishing = None

    def __init__(self, start, config):
        self.peer_id = start["take_id"]
        self.chat = start["chat_id"]
        require_stt_capability(config.stt.provider, STT_LIVE, "needed for live dictation")
        terms = [k for k in start["keyterms"] if isinstance(k, str) and 0 < len(k.encode()) <= 48][:32]
        self.extra = {"keyterms": supported_keyterms(config.stt.provider, terms, "dictation")}
        # The web places each word where the caret was when it was spoken, so
        # it asks for word times (on the take's clock — stt_bridge._run_stt).
        # The phone does not ask: its transcripts stay as they were.
        self.timed_words = start.get("words") is True
        self.final_words = []
        self.interim_words = []
        # Every phrase so far came with word times (a joined final's words
        # then cover all of its text; otherwise it goes without).
        self.all_timed = True
        # degraded: the live stream missed audio at some point (sticky — the
        # joined live finals are then incomplete). stt_down: the provider is
        # down right now (cleared by stt-up) — only then is waiting for queue
        # room pointless.
        self.degraded = False
        self.stt_down = False
        self.finals = []
        self.audio = asyncio.Queue(maxsize=500)
        self.events = asyncio.Queue(maxsize=4096)
        self.worker = stt_bridge.start_pcm_stream(self, config, self.audio)

    def event_sink(self, event):
        if vp.kind(event) == "stt-down":
            self.degraded = True
            self.stt_down = True
        elif vp.kind(event) == "stt-up":
            self.stt_down = False
        if self.overflow:
            return False
        encoded = vp.encode(event, "socket")
        self.event_bytes += len(json.dumps(encoded))
        # Count pending events and retained finals, not every interim ever seen.
        # Overflow switches the phone to its complete clip instead of evicting words.
        if self.events.full() or self.event_bytes > MAX_EVENT_BYTES:
            self.overflow = True
            self.degraded = True
            return False
        if vp.kind(event) == "transcript":
            self.interim = event["text"].strip()
            self.interim_words = event.get("words") or []
            if self.interim and event["is_final"] and not self.interim_words:
                self.all_timed = False
            if event["is_final"]:
                if self.interim:
                    self.finals.append(self.interim)
                    self.final_words.extend(self.interim_words)
                self.interim = ""
                self.interim_words = []
        self.events.put_nowait(encoded)
        return True

    async def accept(self, data):
        if len(data) != 644 or self.finishing:
            raise ValueError
        seq = int.from_bytes(data[:4], "big")
        if not 1 <= seq <= self.seq + 1:
            raise ValueError
        if seq > self.seq:
            pcm = data[4:]
            # Give a healthy stream time to drain a burst, but never queue
            # behind a dead provider. Cancellation during sleep commits nothing.
            for _ in range(25):
                if not self.audio.full() or self.worker.done() or self.stt_down or self.overflow:
                    break
                await asyncio.sleep(.01)
            # Commit queue, PCM and sequence together without another yield.
            if not self.worker.done():
                try:
                    self.audio.put_nowait(pcm)
                except asyncio.QueueFull:
                    self.degraded = True
                    self.worker.cancel()
            dictation_final.append(self, pcm)
            self.seq = seq
        return seq

    async def finish(self, two_pass):
        # One deadline per take, including a handoff during finalization.
        self.extra["dictation_finishing"] = True
        replies = []
        if two_pass:
            job = asyncio.create_task(dictation_final.finish(
                self, self.peer_id, lambda _, event: replies.append(event)))
        else:
            job = self.worker
            if self.degraded or job.done() or self.audio.full():
                job.cancel()
                return vp.dictation_result(self.peer_id, error="incomplete stream")
            self.audio.put_nowait(None)
        try:
            done, _ = await asyncio.wait([job], timeout=FINISH_SECONDS)
            if not done:
                return vp.dictation_result(self.peer_id, error="finish timeout")
            if job.cancelled() or job.exception():
                return vp.dictation_result(self.peer_id, error="transcription failed")
            if two_pass:
                return replies[0]
            if self.degraded or not self.audio.empty():
                return vp.dictation_result(self.peer_id, error="incomplete stream")
            text = " ".join(self.finals + [self.interim]).strip()
            words = self.final_words + self.interim_words
            if self.timed_words and self.all_timed and (not self.interim or self.interim_words) and words:
                return vp.dictation_result(self.peer_id, text=text, words=words)
            return vp.dictation_result(self.peer_id, text=text)
        finally:
            job.cancel()

    def stop(self):
        if self.expiry:
            self.expiry.cancel()
        if self.finishing:
            self.finishing.cancel()
        self.worker.cancel()


def control(msg):
    if msg.type != WSMsgType.TEXT:
        raise ValueError
    event = vp.decode(json.loads(msg.data), "socket")
    if not event:
        raise ValueError
    return event


def register(app, config):
    takes = {}

    async def discard(key):
        take = takes.pop(key, None)
        if take is None:
            return
        take.stop()
        await asyncio.wait([take.worker], timeout=1)

    def expire(key, take):
        if takes.get(key) is take and take.socket is None:
            takes.pop(key)
            take.stop()

    async def shutdown(_):
        for key in list(takes):
            await discard(key)

    async def handle(request):
        ws = web.WebSocketResponse(max_msg_size=65536, receive_timeout=20, timeout=1)
        await ws.prepare(request)
        take = sender = None
        terminal = False
        # This side closed the socket to make the client reconnect: keep the
        # take whatever close code the client echoes.
        dropped = False
        lock = asyncio.Lock()

        async def send(event, live=False):
            async with lock:
                if not ws.closed and not (live and terminal):
                    await asyncio.wait_for(ws.send_json(event), 5)

        async def forward():
            nonlocal dropped
            while not terminal and take.socket is ws:
                event = await take.events.get()
                if take.socket is not ws:
                    return
                try:
                    await send(event, live=True)
                except (ConnectionError, asyncio.TimeoutError):
                    # Live words can no longer reach this socket, though acks
                    # might: close it (abnormally — the take is kept), so the
                    # client reconnects instead of reading frozen words.
                    # The unsent event goes back to the head of the stream.
                    dropped = True
                    requeue(event)
                    with suppress(ConnectionError, asyncio.TimeoutError):
                        await asyncio.wait_for(ws.close(code=1011), 2)
                    return
                if not event.get("is_final"):
                    take.event_bytes -= len(json.dumps(event))

        def requeue(event):
            pending = [event]
            while not take.events.empty():
                pending.append(take.events.get_nowait())
            for e in pending:
                with suppress(asyncio.QueueFull):
                    take.events.put_nowait(e)

        async def reject(reason, code):
            nonlocal terminal
            terminal = True
            with suppress(ConnectionError, asyncio.TimeoutError):
                await send(vp.error(reason))
                await ws.close(code=code)

        try:
            first = await ws.receive()
            if ws.closed or first.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
                return ws
            start = control(first)
            key = start.get("take_id")
            resume = start.get("resume_from", 1)
            if (vp.kind(start) != "start" or start.get("sample_rate") != 16000
                    or not key or len(key) > 128 or resume < 1):
                raise ValueError
            take = takes.get(key)
            if take is None:
                if resume != 1:
                    raise ValueError
                if len(takes) >= MAX_TAKES:
                    await reject("busy", 1008)
                    return ws
                take = takes[key] = Take(start, config)
            if take.chat != start["chat_id"] or resume > take.seq + 1:
                raise ValueError
            if take.expiry:
                take.expiry.cancel()
            if take.socket is not None:
                if take.sender:
                    take.sender.cancel()
                take.owner.cancel()
            take.sender = None
            take.socket = ws
            take.owner = asyncio.current_task()
            await send(vp.ack(take.seq))
            take.sender = sender = asyncio.create_task(forward())
            async for msg in ws:
                if take.socket is not ws:
                    break
                # aiohttp can yield a transport error instead of ending iteration.
                if msg.type == WSMsgType.ERROR:
                    break
                if msg.type == WSMsgType.BINARY:
                    seq = await take.accept(msg.data)
                    if take.seq >= dictation_final.MAX_SECONDS * 50 or take.overflow:
                        await reject("take_limit", 1000)
                        break
                    if seq % 10 == 0:
                        await send(vp.ack(take.seq))
                    continue
                event = control(msg)
                if vp.kind(event) != "finish":
                    raise ValueError
                terminal = True
                await send(vp.ack(take.seq))
                if not take.finishing:
                    take.finishing = asyncio.create_task(take.finish(event.get("two_pass", True)))
                result = await asyncio.shield(take.finishing)
                await send(vp.encode(result, "socket"))
                break
        except CapabilityMissing:
            await reject("capability_missing", 1008)
        except ValueError:
            await reject("protocol", 1002)
        except (ConnectionError, asyncio.TimeoutError):
            pass
        finally:
            if sender:
                sender.cancel()
                with suppress(asyncio.CancelledError, ConnectionError, asyncio.TimeoutError):
                    await sender
            if take is not None and take.socket is ws and key in takes:
                take.socket = take.owner = take.sender = None
                if terminal or (ws.close_code == 1000 and not dropped):
                    await discard(key)
                else:
                    take.expiry = asyncio.get_running_loop().call_later(
                        60, expire, key, take)
            if not ws.closed:
                with suppress(ConnectionError, asyncio.TimeoutError):
                    await asyncio.wait_for(ws.close(), 2)
        return ws

    app.router.add_get("/v1/rtc/dictation", handle)
    app.on_shutdown.append(shutdown)
