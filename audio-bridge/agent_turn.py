"""
Ask the user's agent something and wait for its answer.

Used by live voice (live_voice.py) when the speech model hands work to
the agent. The request travels the same road a spoken turn does:

    POST <proxy>/api/parley/messages  {chat_id, text, origin: "live_ask", user_message_id}
    GET  <proxy>/api/parley/stream?chat_id=…&live_only=1   (reply envelopes)

so it lands in the chat as a turn on every device, and the bridge never
talks to the agent directly. It is marked ``origin: "live_ask"`` (the
turn was put by the call, not typed or dictated by the user): clients
show it as one compact "asked during the call" line with the call's
digest behind a disclosure, while the agent gets the whole text. It is
not flagged ``voice`` — the request is the speech model's own wording,
not a dictation, so no ``[voice]`` tag is added to it.

The stream is subscribed for the whole call (a reply can start before a
per-request subscription would be up). One request is in flight at a
time. A turn is over at its ``turn_end`` envelope when the agent
brackets turns with ``turn_start`` / ``turn_end``; an agent that does
not is taken to be done once a reply has finished and nothing further
has arrived for ``QUIET_AFTER_REPLY_S``.

A request can be withdrawn (``cancel``, by the live call's ``call_id``):
one still waiting for its turn is never posted; one the agent is working
on is stopped through the agent's own ``/stop`` command, sent like any
message tagged ``origin: "live_cancel"`` (not shown as conversation), and
only when the agent lists ``stop`` in its command catalogue
(``GET /api/parley/commands``) — another backend would read it as a
prompt. The withdrawn request keeps its place until the agent ends that
turn (at most ``CANCEL_GRACE_S``), so the next request is never posted
while the stop is still on its way: a stop clears what is queued behind
the turn it ends.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Union

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT_S = 300.0
QUIET_AFTER_REPLY_S = 3.0
STREAM_READY_WAIT_S = 5.0
MAX_REPLY_CHARS = 6000
#: How long a withdrawn request waits for the agent to end its turn.
CANCEL_GRACE_S = 20.0
#: The agent's own command that stops the turn running in a chat.
STOP_COMMAND = "stop"
#: Who put that stop (proxy messages.ts HTTP_ORIGINS): the backend shows
#: neither it nor the agent's reply to it as conversation.
CANCEL_ORIGIN = "live_cancel"
#: Who put the turn: the live call asking the agent (proxy messages.ts).
ORIGIN = "live_ask"


@dataclass
class AgentReply:
    ok: bool
    text: str = ""
    error: str = ""
    # Not finished when the wait ran out: the answer will still reach the chat.
    pending: bool = False
    # Withdrawn (AgentTurns.cancel): whatever ``text`` holds is not an answer to speak.
    cancelled: bool = False

    def as_tool_output(self) -> Dict[str, Any]:
        if self.ok:
            return {"reply": self.text}
        out: Dict[str, Any] = {"error": self.error or "the agent did not answer"}
        if self.text:
            out["partial_reply"] = self.text
        return out


@dataclass
class _Turn:
    user_message_id: str
    bubbles: Dict[str, str] = field(default_factory=dict)   # message_id -> latest text
    finished: List[str] = field(default_factory=list)       # message_ids, in reply_final order
    turn_id: str = ""
    foreign_turns: set = field(default_factory=set)
    lifecycle: bool = False                                  # saw our turn_start
    ended: bool = False
    outcome: str = ""
    error: str = ""
    last_event_at: float = field(default_factory=time.monotonic)
    changed: asyncio.Event = field(default_factory=asyncio.Event)
    call_id: str = ""                                        # the live call's id for this request
    cancelled: bool = False                                  # withdrawn while running
    stop_sent: bool = False

    def reply_text(self) -> str:
        for mid in reversed(self.finished):
            if (self.bubbles.get(mid) or "").strip():
                return self.bubbles[mid].strip()
        for text in reversed(list(self.bubbles.values())):
            if text.strip():
                return text.strip()
        return ""


class AgentTurns:
    def __init__(self, proxy_url: str, chat_id: str) -> None:
        self.proxy_url = (proxy_url or "http://127.0.0.1:3001").rstrip("/")
        self.chat_id = chat_id
        self._turn: Optional[_Turn] = None
        self._lock = asyncio.Lock()
        self._connected = asyncio.Event()
        self._reply_ids = False
        self._event_name: Optional[str] = None
        self._withdrawn: List[str] = []        # call ids withdrawn before their turn was posted
        self._can_stop: Optional[bool] = None  # the agent lists a stop command (asked once)

    # ── the standing subscription ─────────────────────────────────────

    async def append_spoken(self, row: Dict[str, Any]) -> None:
        """Best-effort chat row for a live call without a capture."""
        from urllib.parse import quote
        import aiohttp

        url = f"{self.proxy_url}/api/parley/sessions/{quote(self.chat_id, safe='')}/live-rows"
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as http:
                async with http.post(url, json={"rows": [row]}) as response:
                    response.raise_for_status()
        except (aiohttp.ClientError, asyncio.TimeoutError) as exc:
            logger.warning("[live] chat row failed: %s", exc)

    async def run(self) -> None:
        """Stay subscribed until cancelled; reconnect with backoff."""
        import aiohttp  # type: ignore

        url = f"{self.proxy_url}/api/parley/stream?chat_id={self.chat_id}&live_only=1"
        backoff = 0.5
        async with aiohttp.ClientSession() as http:
            while True:
                try:
                    async with http.get(url, timeout=aiohttp.ClientTimeout(total=None)) as resp:
                        if resp.status != 200:
                            raise RuntimeError(f"stream answered {resp.status}")
                        backoff = 0.5
                        self._reply_ids = resp.headers.get("X-Parley-Reply-Ids") == "1"
                        self._connected.set()
                        async for raw in resp.content:
                            self.feed_line(raw)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    logger.warning("[agent-turn] chat %s stream: %s (retry in %.1fs)", self.chat_id[:12], e, backoff)
                finally:
                    self._connected.clear()
                await asyncio.sleep(backoff)
                backoff = min(8.0, backoff * 2)

    def feed_line(self, raw: bytes) -> None:
        """One raw SSE line from the stream."""
        line = raw.rstrip(b"\r\n")
        if not line:
            self._event_name = None
            return
        if line.startswith(b"event:"):
            self._event_name = line[6:].strip().decode("utf-8", "replace")
            return
        if not line.startswith(b"data:"):
            return
        try:
            env = json.loads(line[5:].strip())
        except (ValueError, TypeError):
            return
        if isinstance(env, dict):
            self.feed_envelope(self._event_name or env.get("type"), env)

    def feed_envelope(self, kind: Any, env: Dict[str, Any]) -> None:
        turn = self._turn
        if turn is None or turn.ended:
            return
        mid = str(env.get("message_id") or "")
        ours = env.get("user_message_id") == turn.user_message_id
        if kind in ("turn_start", "turn_end") and not ours:
            key = env.get("turn_id") or env.get("user_message_id") or ""
            if kind == "turn_start":
                turn.foreign_turns.add(str(key))
            else:
                turn.foreign_turns.discard(str(key))
            return
        if kind == "turn_start":
            # Older proxies have no reply ids. Discard any speculative
            # legacy bubbles received before this turn actually started.
            if not turn.lifecycle and not self._reply_ids:
                turn.bubbles.clear()
                turn.finished.clear()
            turn.lifecycle = True
            turn.turn_id = env.get("turn_id") or ""
        elif kind == "turn_end" and ours:
            turn.ended = True
            turn.outcome = str(env.get("outcome") or "")
        elif kind in ("reply_delta", "reply_final"):
            meta = env.get("live_ask")
            ids = [env.get("user_message_id"), env.get("in_reply_to")]
            if isinstance(meta, dict):
                ids.append(meta.get("user_message_id"))
            if any(uid and uid != turn.user_message_id for uid in ids):
                return
            if env.get("turn_id") and env["turn_id"] != turn.turn_id:
                return
            if (self._reply_ids or turn.foreign_turns) and turn.user_message_id not in ids:
                return
            if kind == "reply_final":
                if mid not in turn.finished:
                    turn.finished.append(mid)
            else:
                text = env.get("text")
                if isinstance(text, str) and text:
                    turn.bubbles[mid] = text
        elif kind == "error" and ours:
            turn.error = str(env.get("message") or env.get("error") or "the agent reported an error")[:300]
            turn.ended = True
            turn.outcome = "failed"
        elif kind not in ("tool_call", "tool_result", "typing", "status"):
            return  # not evidence that this turn is still working
        turn.last_event_at = time.monotonic()
        turn.changed.set()

    # ── one request ───────────────────────────────────────────────────

    @property
    def busy(self) -> bool:
        return self._lock.locked()

    def cancel(self, call_id: str) -> bool:
        """Withdraw the request asked for ``call_id`` (``live_ask.call_id``).
        Never waits: the request's own ``ask`` stops the agent's turn and
        returns ``AgentReply(cancelled=True)``. True when a request was found
        running; otherwise the id is remembered, so a request still waiting
        for its turn is never posted."""
        if not call_id:
            return False
        turn = self._turn
        if turn is not None and turn.call_id == call_id:
            turn.cancelled = True
            turn.changed.set()
            return True
        if call_id not in self._withdrawn:
            self._withdrawn.append(call_id)
            del self._withdrawn[:-32]
        return False

    async def ask(self, text: str, timeout_s: float = DEFAULT_TIMEOUT_S,
                  attachments: Union[None, List[Dict[str, Any]], Callable[[], List[Dict[str, Any]]]] = None,
                  origin: str = ORIGIN, live_ask=None,
                  ) -> AgentReply:
        """``attachments``: ordinary message attachments (``{type, mimeType,
        fileName, content: data URL}``, what the web client sends for a
        picked image) — live voice passes the camera frames here — or a
        function returning them, called only right before the request is
        posted (after any wait for an earlier request): what may be sent
        can change while a request waits (the camera turned off)."""
        async with self._lock:
            try:
                await asyncio.wait_for(self._connected.wait(), STREAM_READY_WAIT_S)
            except asyncio.TimeoutError:
                return AgentReply(False, error="could not reach the agent (no reply stream)")
            call_id = str((live_ask or {}).get("call_id") or "")
            if call_id and call_id in self._withdrawn:
                self._withdrawn.remove(call_id)
                return AgentReply(False, error="the request was cancelled", cancelled=True)
            turn = _Turn(user_message_id=f"umsg_{uuid.uuid4().hex}", call_id=call_id)
            self._turn = turn
            try:
                if callable(attachments):
                    attachments = attachments()
                if live_ask:
                    live_ask.update(user_message_id=turn.user_message_id, pictures=len(attachments or []))
                posted = await self._post(text, turn.user_message_id, attachments, origin, **({"live_ask": live_ask} if live_ask else {}))
                if posted:
                    return AgentReply(False, error=posted)
                return await self._wait(turn, timeout_s)
            finally:
                self._turn = None

    async def _post(self, text: str, user_message_id: str,
                    attachments: Optional[List[Dict[str, Any]]] = None, origin: str = ORIGIN, live_ask=None) -> str:
        """Hand the turn to the proxy. Returns an error string, or ''."""
        import aiohttp  # type: ignore

        body: Dict[str, Any] = {"chat_id": self.chat_id, "text": text, "user_message_id": user_message_id}
        if live_ask:
            body["live_ask"] = live_ask
        if origin:
            body["origin"] = origin
        if attachments:
            body["attachments"] = attachments
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30)) as http:
                async with http.post(f"{self.proxy_url}/api/parley/messages", json=body) as resp:
                    if resp.status not in (200, 202):
                        detail = (await resp.text())[:200]
                        logger.warning("[agent-turn] chat %s POST refused %d: %s", self.chat_id[:12], resp.status, detail)
                        return f"the agent could not be reached (HTTP {resp.status})"
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning("[agent-turn] chat %s POST failed: %s", self.chat_id[:12], e)
            return "the agent could not be reached"
        return ""

    async def _stop_available(self) -> bool:
        """Whether the agent lists a stop command (``GET /api/parley/commands``).
        Asked once; an agent without the catalogue, or a failed read, has none."""
        if self._can_stop is None:
            import aiohttp  # type: ignore

            names: set = set()
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as http:
                    async with http.get(f"{self.proxy_url}/api/parley/commands") as resp:
                        if resp.status == 200:
                            for cmd in (await resp.json()).get("data") or []:
                                if isinstance(cmd, dict):
                                    names.add(cmd.get("name"))
                                    names.update(cmd.get("aliases") or [])
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.warning("[agent-turn] chat %s command catalogue: %s", self.chat_id[:12], e)
                return False  # asked again next time
            self._can_stop = STOP_COMMAND in names
        return self._can_stop

    async def _stop(self, turn: _Turn) -> None:
        """Stop the agent's turn for a withdrawn request, once it is known to
        be working on it (its turn started, or a reply came)."""
        if turn.stop_sent or turn.ended or not (turn.lifecycle or turn.bubbles):
            return
        turn.stop_sent = True
        if not await self._stop_available():
            logger.info("[agent-turn] chat %s: the agent has no stop command; its answer will reach the chat",
                        self.chat_id[:12])
            return
        failed = await self._post("/" + STOP_COMMAND, f"umsg_{uuid.uuid4().hex}", origin=CANCEL_ORIGIN)
        if failed:
            logger.warning("[agent-turn] chat %s: stop not delivered: %s", self.chat_id[:12], failed)

    async def _wait(self, turn: _Turn, timeout_s: float) -> AgentReply:
        deadline = time.monotonic() + timeout_s
        cancel_by = None
        while True:
            now = time.monotonic()
            if turn.cancelled:
                if cancel_by is None:
                    cancel_by = now + CANCEL_GRACE_S
                await self._stop(turn)
                now = time.monotonic()
                quiet = not turn.lifecycle and turn.stop_sent and now - turn.last_event_at >= QUIET_AFTER_REPLY_S
                if turn.ended or quiet or now >= cancel_by or (turn.stop_sent and not self._can_stop):
                    # Only an answer the agent finished is kept (for the chat row, never spoken).
                    done = turn.ended and turn.outcome in ("", "success")
                    return AgentReply(False, cancelled=True, text=turn.reply_text()[:MAX_REPLY_CHARS] if done else "",
                                      error="the request was cancelled")
                deadline = cancel_by
            elif turn.ended:
                break
            elif not turn.lifecycle and turn.finished and now - turn.last_event_at >= QUIET_AFTER_REPLY_S:
                break
            if now >= deadline and not turn.cancelled:
                return AgentReply(
                    False, pending=True, text=turn.reply_text()[:MAX_REPLY_CHARS],
                    error=f"the agent has not finished after {int(timeout_s)} seconds; "
                          "its answer will appear in the chat when it does",
                )
            turn.changed.clear()
            wake = deadline - now
            if not turn.lifecycle and (turn.finished or turn.stop_sent):
                wake = min(wake, QUIET_AFTER_REPLY_S - (now - turn.last_event_at) + 0.01)
            try:
                await asyncio.wait_for(turn.changed.wait(), max(0.01, wake))
            except asyncio.TimeoutError:
                pass
        text = turn.reply_text()[:MAX_REPLY_CHARS]
        if text and turn.outcome in ("", "success"):
            return AgentReply(True, text=text)
        if text:
            return AgentReply(False, text=text, error=turn.error or f"the agent's turn ended with {turn.outcome}")
        return AgentReply(False, error=turn.error or "the agent finished without a reply")


__all__ = ["AgentReply", "AgentTurns", "CANCEL_GRACE_S", "DEFAULT_TIMEOUT_S", "ORIGIN", "QUIET_AFTER_REPLY_S"]
