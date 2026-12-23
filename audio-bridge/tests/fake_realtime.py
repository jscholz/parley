"""A Realtime-compatible server for tests: it speaks the protocol exactly
as docs/LIVE_VOICE.md states it (current names by default, the preview
generation's with ``legacy=True``) and records everything the bridge
sends, camera frames (``input_image`` items) included. Also a stand-in
for the Parley proxy's two routes that delegation uses, and for the
capture API a live call is recorded through (FakeCaptures)."""

from __future__ import annotations

import asyncio
import base64
import json
import math
import struct
from typing import Any, Dict, List, Optional

from aiohttp import web


class FakeRealtimeServer:
    trace = None
    SAGE_CAPABILITIES = ["speak_control", "context_seed", "frames_clear", "idle_warning"]

    def __init__(self, *, legacy: bool = False, refuse: Optional[int] = None, acknowledge: bool = True,
                 auto: bool = False, reject_images: bool = False, call_tools: bool = True,
                 sage: bool = False, created_delay: float = 0.0) -> None:
        # sage=True: advertise Sage's extensions (session.sage) and answer
        # sage.frames.clear like it (docs/LIVE_VOICE.md, live_protocol.py).
        self.sage = sage
        self.created_delay = created_delay
        # Every client event in order, audio included, as (connection, type).
        self.order: List[Any] = []
        self.legacy = legacy
        self.refuse = refuse
        self.acknowledge = acknowledge
        # auto=True: answer on its own like a minimal real server (see
        # _auto_*); off, the test scripts every server event itself.
        self.auto = auto
        self.reject_images = reject_images   # auto: answer input_image items with an error
        self.call_tools = call_tools         # auto: call ask_agent when a user item asks for it
        self._speaking = False
        self._silence_bytes = 0
        self._turns = 0
        self._last_item: Dict[str, Any] = {}
        self.connections: List[Dict[str, Any]] = []   # {headers, query}
        self.events: List[Dict[str, Any]] = []        # every client event, all connections
        self.audio = bytearray()                      # decoded input_audio_buffer.append payloads
        self.ws: Optional[web.WebSocketResponse] = None
        self._n = 0

    def routes(self, app: web.Application) -> None:
        app.router.add_get("/v1/realtime", self._handle)

    def _name(self, current: str) -> str:
        if not self.legacy:
            return current
        return {
            "response.output_audio.delta": "response.audio.delta",
            "response.output_audio.done": "response.audio.done",
            "response.output_audio_transcript.delta": "response.audio_transcript.delta",
            "response.output_audio_transcript.done": "response.audio_transcript.done",
            "conversation.item.added": "conversation.item.created",
        }.get(current, current)

    async def _handle(self, request: web.Request):
        self.connections.append({"headers": dict(request.headers), "query": dict(request.query)})
        if self.refuse:
            return web.Response(status=self.refuse, text="refused")
        ws = web.WebSocketResponse()
        await ws.prepare(request)
        self.ws = ws
        conn = len(self.connections)
        if self.created_delay:
            await asyncio.sleep(self.created_delay)
        if self.trace:
            await ws.send_json(self.trace[0])
        else:
            await self.send("session.created", session=self._session({"id": f"sess_{conn}", "object": "realtime.session", "type": "realtime"}))
        async for msg in ws:
            event = json.loads(msg.data)
            kind = event.get("type")
            self.order.append((conn, "audio" if kind == "input_audio_buffer.append" else event))
            if kind == "input_audio_buffer.append":
                pcm = base64.b64decode(event["audio"])
                self.audio.extend(pcm)
                if self.auto:
                    await self._auto_vad(pcm)
                continue
            self.events.append(event)
            if self.auto and kind in ("conversation.item.create", "response.create"):
                await self._auto_event(event)
                continue
            if kind == "session.update" and self.acknowledge:
                if self.trace:
                    await ws.send_json(self.trace[1])
                else:
                    await self.send("session.updated", session=self._session(dict(event["session"])))
            elif kind == "sage.frames.clear" and self.sage:
                await self.send("sage.frames.cleared", dropped=len(self.images()))
            elif kind == "response.cancel":
                await self.send("response.done", response={
                    "id": event.get("response_id") or "resp_active", "status": "cancelled",
                    "status_details": {"type": "cancelled", "reason": "client_cancelled"}, "output": [],
                })
            elif kind == "conversation.item.truncate":
                await self.send("conversation.item.truncated", item_id=event["item_id"],
                                content_index=event["content_index"], audio_end_ms=event["audio_end_ms"])
        if self.ws is ws:
            self.ws = None
        return ws

    def _session(self, session: Dict[str, Any]) -> Dict[str, Any]:
        if self.sage:
            session["sage"] = {**session.get("sage", {}), "capabilities": list(self.SAGE_CAPABILITIES), "max_session_seconds": 14400,
                               "idle_seconds": 600, "speak": "always", "names": []}
        return session

    def on_connection(self, connection: int) -> List[Any]:
        """Client events of one connection (1-based), in order: the event
        dict, or the string "audio" for an input_audio_buffer.append."""
        return [e for conn, e in self.order if conn == connection]

    @staticmethod
    def text_items(events: List[Any]) -> List[Dict[str, Any]]:
        """The text message items (user input_text / assistant text) among ``events``."""
        out: List[Dict[str, Any]] = []
        for e in events:
            if not isinstance(e, dict) or e.get("type") != "conversation.item.create":
                continue
            item = e.get("item") or {}
            if item.get("type") == "message" and any(p.get("type") in ("input_text", "text") for p in item.get("content") or []):
                out.append(item)
        return out

    async def hold_reply(self):
        await self.send("sage.reply_held", item_id="held", text="", in_reply_to="room")

    async def end_session(self, reason: str = "idle") -> None:
        """Sage closing a call on purpose: sage.session_ending, then close."""
        await self.send("sage.session_ending", reason=reason)
        ws = self.ws
        if ws is not None:
            await ws.close()

    async def send(self, kind: str, **fields: Any) -> None:
        self._n += 1
        await self.ws.send_json({"type": self._name(kind), "event_id": f"event_{self._n}", **fields})

    def sent(self, kind: str) -> List[Dict[str, Any]]:
        return [e for e in self.events if e.get("type") == kind]

    def images(self) -> List[str]:
        """The image_url of every input_image the bridge sent, in order."""
        out: List[str] = []
        for e in self.sent("conversation.item.create"):
            item = e.get("item") or {}
            if item.get("type") != "message" or item.get("role") != "user":
                continue
            for part in item.get("content") or []:
                if part.get("type") == "input_image":
                    out.append(part.get("image_url") or "")
        return out

    # ── auto mode: a minimal server that answers on its own ───────────

    _VOICED_RMS = 300.0
    _SILENCE_TO_END = 24000 * 2 // 2   # 0.5 s of 24 kHz PCM16, in bytes

    async def _auto_vad(self, pcm: bytes) -> None:
        n = len(pcm) // 2
        level = (sum(v * v for v in struct.unpack(f"<{n}h", pcm[:n * 2])) / n) ** 0.5 if n else 0.0
        if level >= self._VOICED_RMS:
            self._silence_bytes = 0
            if not self._speaking:
                self._speaking = True
                self._turns += 1
                await self.send("input_audio_buffer.speech_started", item_id=f"item_user_{self._turns}", audio_start_ms=0)
            return
        if not self._speaking:
            return
        self._silence_bytes += len(pcm)
        if self._silence_bytes < self._SILENCE_TO_END:
            return
        self._speaking = False
        item_id = f"item_user_{self._turns}"
        await self.send("input_audio_buffer.speech_stopped", item_id=item_id, audio_end_ms=1000)
        await self.send("input_audio_buffer.committed", item_id=item_id, previous_item_id=None)
        await self.send("conversation.item.input_audio_transcription.completed", item_id=item_id,
                        content_index=0, transcript="hello from the probe", usage={})
        self._last_item = {"type": "message", "role": "user", "content": [{"type": "input_audio"}]}
        await self._auto_reply(f"You said hello. Turn {self._turns}.")

    async def _auto_reply(self, transcript: str) -> None:
        self._n_resp = getattr(self, "_n_resp", 0) + 1
        rid, iid = f"resp_auto_{self._n_resp}", f"item_asst_{self._n_resp}"
        await self.start_reply(rid, iid)
        await self.reply_audio(_beep(0.3), rid, iid)
        await self.finish_reply(transcript, rid, iid)

    async def _auto_event(self, event: Dict[str, Any]) -> None:
        if event["type"] == "conversation.item.create":
            item = event.get("item") or {}
            parts = item.get("content") or []
            if self.reject_images and any(p.get("type") == "input_image" for p in parts):
                await self.send("error", error={"type": "invalid_request_error", "code": "unsupported_content",
                                                "message": "input_image is not supported", "param": None,
                                                "event_id": event.get("event_id")})
                return
            self._last_item = item
            await self.send("conversation.item.added", item={"id": f"item_c_{len(self.events)}", **item})
            return
        last = self._last_item
        text = " ".join(str(p.get("text") or "") for p in (last.get("content") or []))
        if last.get("type") == "function_call_output":
            await self._auto_reply("Your agent says: " + json.loads(last.get("output") or "{}").get("reply", ""))
        elif self.call_tools and "ask_agent" in text:
            self._n_resp = getattr(self, "_n_resp", 0) + 1
            await self.call_function("ask_agent", {"request": text}, call_id=f"call_{self._n_resp}",
                                     response_id=f"resp_auto_{self._n_resp}")
        else:
            await self._auto_reply("Sure.")

    # ── scripted server behaviour ─────────────────────────────────────

    async def user_speaks(self, transcript: str, item_id: str = "item_user_1") -> None:
        await self.send("input_audio_buffer.speech_started", item_id=item_id, audio_start_ms=100)
        await self.send("input_audio_buffer.speech_stopped", item_id=item_id, audio_end_ms=900)
        await self.send("input_audio_buffer.committed", item_id=item_id, previous_item_id=None)
        half = len(transcript) // 2
        for delta in (transcript[:half], transcript[half:]):
            await self.send("conversation.item.input_audio_transcription.delta", item_id=item_id, content_index=0, delta=delta)
        await self.send("conversation.item.input_audio_transcription.completed", item_id=item_id, content_index=0, transcript=transcript, usage={})

    async def start_reply(self, response_id: str = "resp_1", item_id: str = "item_asst_1") -> None:
        await self.send("response.created", response={"id": response_id, "status": "in_progress", "output": []})
        await self.send("conversation.item.added", item={"id": item_id, "type": "message", "role": "assistant", "status": "in_progress"})

    async def reply_audio(self, pcm: bytes, response_id: str = "resp_1", item_id: str = "item_asst_1", chunk: int = 4001) -> None:
        for i in range(0, len(pcm), chunk):
            await self.send("response.output_audio.delta", response_id=response_id, item_id=item_id,
                            output_index=0, content_index=0, delta=base64.b64encode(pcm[i:i + chunk]).decode("ascii"))

    async def finish_reply(self, transcript: str, response_id: str = "resp_1", item_id: str = "item_asst_1") -> None:
        await self.send("response.output_audio_transcript.delta", response_id=response_id, item_id=item_id, output_index=0, content_index=0, delta=transcript)
        await self.send("response.output_audio.done", response_id=response_id, item_id=item_id, output_index=0, content_index=0)
        await self.send("response.output_audio_transcript.done", response_id=response_id, item_id=item_id, output_index=0, content_index=0, transcript=transcript)
        await self.send("response.done", response={"id": response_id, "status": "completed", "output": [{"id": item_id, "type": "message", "role": "assistant"}]})

    async def say(self, transcript: str, pcm: bytes, response_id: str = "resp_1", item_id: str = "item_asst_1") -> None:
        await self.start_reply(response_id, item_id)
        await self.reply_audio(pcm, response_id, item_id)
        await self.finish_reply(transcript, response_id, item_id)

    async def call_function(self, name: str, arguments: Dict[str, Any], call_id: str = "call_1", response_id: str = "resp_fn") -> None:
        args = json.dumps(arguments)
        item = {"id": "item_fn_1", "type": "function_call", "name": name, "call_id": call_id, "arguments": args, "status": "completed"}
        await self.send("response.created", response={"id": response_id, "status": "in_progress", "output": []})
        await self.send("response.function_call_arguments.done", response_id=response_id, item_id="item_fn_1", output_index=0, call_id=call_id, name=name, arguments=args)
        await self.send("response.output_item.done", response_id=response_id, output_index=0, item=item)
        await self.send("conversation.item.done", item=item)
        await self.send("response.done", response={"id": response_id, "status": "completed", "output": [item]})

    async def cancel_reply(self, response_id: str = "resp_1") -> None:
        """The server cuts its own reply (it heard a barge-in) — the bridge
        did not ask."""
        await self.send("response.done", response={
            "id": response_id, "status": "cancelled",
            "status_details": {"type": "cancelled", "reason": "turn_detected"}, "output": [],
        })

    async def drop(self) -> None:
        """Lose the connection without a goodbye."""
        ws = self.ws
        if ws is not None:
            await ws.close(code=1011)


def _beep(seconds: float, rate: int = 24000) -> bytes:
    return b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 330 * i / rate)))
                    for i in range(int(rate * seconds)))


class FakeProxy:
    """POST /api/parley/messages + GET /api/parley/stream, as the bridge uses them."""

    def __init__(self, *, post_status: int = 202) -> None:
        self.post_status = post_status
        self.posts: List[Dict[str, Any]] = []
        self.live_rows = []
        self.meeting_posts = []
        self.meeting_posted = asyncio.Event()
        self.posted = asyncio.Event()
        self._streams: List[web.StreamResponse] = []

    def routes(self, app: web.Application) -> None:
        app.router.add_get("/api/parley/stream", self._stream)
        app.router.add_post("/api/parley/messages", self._post)
        app.router.add_post("/api/parley/sessions/{chat}/live-rows", self._live_rows)
        app.router.add_post("/api/parley/captures/{capture}/lines", self._meeting_lines)

    async def _meeting_lines(self, request):
        self.meeting_posts.append(await request.json())
        self.meeting_posted.set()
        return web.json_response({"ok": True})

    async def _live_rows(self, request):
        self.live_rows.extend((await request.json())["rows"])
        return web.json_response({"rows": []})

    async def _post(self, request: web.Request):
        self.posts.append(await request.json())
        self.posted.set()
        if self.post_status not in (200, 202):
            return web.json_response({"error": "upstream down"}, status=self.post_status)
        return web.json_response({"ok": True, "message_id": "m1"}, status=self.post_status)

    async def _stream(self, request: web.Request):
        assert request.query.get("live_only") == "1"
        resp = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await resp.prepare(request)
        await resp.write(b": connected\n\n")
        self._streams.append(resp)
        try:
            while True:
                await asyncio.sleep(3600)
        except asyncio.CancelledError:
            raise
        finally:
            if resp in self._streams:
                self._streams.remove(resp)

    async def push(self, **envelope: Any) -> None:
        frame = f"event: {envelope['type']}\ndata: {json.dumps(envelope)}\n\n".encode()
        for resp in list(self._streams):
            await resp.write(frame)

    async def agent_replies(self, text: str, *, lifecycle: bool = True, chat_id: str = "chat-1") -> None:
        """The envelopes one agent turn produces, for the last posted message."""
        umid = self.posts[-1]["user_message_id"]
        await self.push(type="user_message", chat_id=chat_id, message_id=umid, text=self.posts[-1]["text"])
        if lifecycle:
            await self.push(type="turn_start", chat_id=chat_id, turn_id="t1", user_message_id=umid)
        await self.push(type="reply_delta", chat_id=chat_id, message_id="msg_ack", text="On it.")
        await self.push(type="reply_final", chat_id=chat_id, message_id="msg_ack")
        await self.push(type="tool_call", chat_id=chat_id, message_id="tc_1")
        half = len(text) // 2
        await self.push(type="reply_delta", chat_id=chat_id, message_id="msg_answer", text=text[:half])
        await self.push(type="reply_delta", chat_id=chat_id, message_id="msg_answer", text=text)
        await self.push(type="reply_final", chat_id=chat_id, message_id="msg_answer")
        if lifecycle:
            await self.push(type="turn_end", chat_id=chat_id, turn_id="t1", user_message_id=umid,
                            outcome="success", replied=True, active_turns=0)


class FakeCaptures:
    """The proxy's capture API as a live call's recorder uses it
    (docs/CAPTURE_API.md): create, activate, segments, frames, lines,
    live-notes, stop. Records every request in order."""

    def __init__(self, *, create_status: int = 201) -> None:
        self.create_status = create_status
        self.calls: List[Dict[str, Any]] = []
        self.created: List[Dict[str, Any]] = []
        self.segments: Dict[int, Dict[str, Any]] = {}
        self.frames: List[Dict[str, Any]] = []
        self.lines: List[Dict[str, Any]] = []
        self.notes: List[Dict[str, Any]] = []
        self.stopped = asyncio.Event()
        self.fail_next: Dict[str, int] = {}     # path kind -> how many 503s first

    def routes(self, app: web.Application) -> None:
        app.router.add_post("/api/parley/captures", self._create)
        app.router.add_post("/api/parley/captures/{id}/{action}", self._action)
        app.router.add_post("/api/parley/captures/{id}/segments/{seq}", self._segment)

    async def _create(self, request: web.Request):
        body = await request.json()
        self.calls.append({"action": "create", "client": request.headers.get("x-parley-client")})
        self.created.append(body)
        if self.create_status not in (200, 201):
            return web.json_response({"error": "nope"}, status=self.create_status)
        return web.json_response({"capture": {"id": "cap_1797000000000_abcdef", "status": "pending", **body}}, status=201)

    def _maybe_fail(self, kind: str) -> bool:
        n = self.fail_next.get(kind, 0)
        if n > 0:
            self.fail_next[kind] = n - 1
            return True
        return False

    async def _action(self, request: web.Request):
        action = request.match_info["action"]
        self.calls.append({"action": action})
        if self._maybe_fail(action):
            return web.json_response({"error": "busy"}, status=503)
        if action == "frames":
            data = await request.read()
            self.frames.append({"t_ms": int(request.query["t_ms"]), "bytes": data,
                                "type": request.headers.get("content-type")})
        elif action == "lines":
            self.lines.extend((await request.json())["lines"])
        elif action == "live-notes":
            self.notes.append(await request.json())
        elif action == "stop":
            self.stopped.set()
        return web.json_response({"ok": True})

    async def _segment(self, request: web.Request):
        self.calls.append({"action": "segment"})
        if self._maybe_fail("segment"):
            return web.json_response({"error": "busy"}, status=503)
        data = await request.read()
        self.segments[int(request.match_info["seq"])] = {
            "bytes": data, "mime": request.headers.get("content-type"),
            "t0_ms": int(request.headers.get("x-parley-t0-ms") or 0),
            "sha256": request.headers.get("x-parley-sha256"),
        }
        return web.json_response({"ok": True})
