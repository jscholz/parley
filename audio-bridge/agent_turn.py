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

A request can be withdrawn (``cancel``, by the live call's ``call_id`` on
its connection generation). One still waiting for its turn is never posted.
One that was posted is stopped only when that can be done safely: the
agent's own ``/stop`` command (sent like any message, tagged
``origin: "live_cancel"`` so it is not shown as conversation) goes out only
for a turn of OURS that has shown ``turn_start`` and not ``turn_end``, and
only when the agent lists ``stop`` in its command catalogue
(``GET /api/parley/commands``) — another backend would read it as a prompt.
A backend without turn brackets is never sent a stop: its answer is simply
not spoken.

The withdrawn request keeps its place (so the next request is never posted
behind a stop still on its way: a stop clears what is queued behind the
turn it ends) until the agent ends the turn, or ``CANCEL_GRACE_S`` after the
stop went out, and never longer than ``cancel_hold_s()`` (40 s) from the cancel. An
agent with no stop command, or a stop that could not be delivered, releases
it at once. A call that hangs up mid-cancel still delivers a stop already
on its way, or one it was about to send, before it lets go (at most
``STOP_POST_TIMEOUT_S``); one whose turn had not started sends none.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Union

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT_S = 300.0
QUIET_AFTER_REPLY_S = 3.0
STREAM_READY_WAIT_S = 5.0
MAX_REPLY_CHARS = 6000
#: How long a withdrawn request waits for the agent to end its turn: after the
#: stop went out, or from the cancel while its turn has not started.
CANCEL_GRACE_S = 20.0
#: How long a stop post may take.
STOP_POST_TIMEOUT_S = 5.0


def cancel_hold_s() -> float:
    """The hard cap on how long a withdrawn request keeps its place, from the
    cancel: twice the grace (40 s). A stop starts only within the first grace
    and takes at most 5 s to read the catalogue and 5 s to post, so the second
    grace always covers it."""
    return 2 * CANCEL_GRACE_S
#: The agent's own command that stops the turn running in a chat.
STOP_COMMAND = "stop"
#: Who put that stop (proxy messages.ts HTTP_ORIGINS): the backend shows
#: neither it nor the agent's reply to it as conversation.
CANCEL_ORIGIN = "live_cancel"
#: Who put the turn: the live call asking the agent (proxy messages.ts).
ORIGIN = "live_ask"

#: The agent's "no reply needed" token as the whole reply ("[SILENT]",
#: "NO_REPLY"; the plugin's message filter "silent-reply" hides the same
#: lines). It is not an answer: never spoken, never the call's reply.
_SILENT_REPLY = re.compile(
    r"^[\s\u200b\u200c\u200d\u2060\ufeff]*(?:\[[\s\u200b\u200c\u200d\u2060\ufeff]*SILENT"
    r"[\s\u200b\u200c\u200d\u2060\ufeff]*\]|NO_REPLY)[\s\u200b\u200c\u200d\u2060\ufeff]*\Z",
    re.IGNORECASE)


def is_silent_reply(text: Any) -> bool:
    return isinstance(text, str) and bool(_SILENT_REPLY.match(text))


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
    key: Optional[tuple] = None                              # (connection generation, call id) of the request
    cancelled: bool = False                                  # withdrawn while running
    cancelled_at: float = 0.0
    # The stop for a withdrawn request: "" none yet, "sending" (stop_task), "sent" (at
    # stop_at), "failed" (not delivered), "none" (the agent has no stop command).
    stop: str = ""
    stop_at: float = 0.0
    stop_task: Any = None
    silent: bool = False                                     # answered with the no-reply token only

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
        self._waiting: set = set()             # request keys waiting for their turn
        self._withdrawn: set = set()           # ...of which withdrawn: never posted
        self._can_stop: Optional[bool] = None  # the agent lists a stop command (known once read)
        # Runs a stop post so that it outlives the request (hang-up mid-cancel) and
        # returns its task; the session hands in its closing tasks.
        self.detach: Callable[[Any], Any] = asyncio.ensure_future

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
                if is_silent_reply(text):
                    # A delta grows: a bubble that turned out to be the token is no reply.
                    turn.bubbles.pop(mid, None)
                    turn.silent = True
                elif isinstance(text, str) and text:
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

    @staticmethod
    def _key(live_ask) -> Optional[tuple]:
        """A request's identity for ``cancel``: call ids are reused across the
        call's connections, so the connection generation is part of it."""
        if not isinstance(live_ask, dict) or not live_ask.get("call_id"):
            return None
        return (live_ask.get("generation"), str(live_ask["call_id"]))

    def cancel(self, call_id: str, generation=None) -> bool:
        """Withdraw the request asked for ``call_id`` on connection
        ``generation`` (its ``live_ask``). Never waits: the request's own
        ``ask`` stops the agent's turn and returns ``AgentReply(cancelled=True)``.
        True when that request is running; one still waiting for its turn is
        never posted; any other id is ignored (nothing to withdraw)."""
        if not call_id:
            return False
        key = (generation, str(call_id))
        turn = self._turn
        if turn is not None and turn.key == key:
            if not turn.cancelled:
                turn.cancelled, turn.cancelled_at = True, time.monotonic()
            turn.changed.set()
            return True
        if key in self._waiting:
            self._withdrawn.add(key)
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
        key = self._key(live_ask)
        if key:
            self._waiting.add(key)
        try:
            async with self._lock:
                try:
                    await asyncio.wait_for(self._connected.wait(), STREAM_READY_WAIT_S)
                except asyncio.TimeoutError:
                    if key in self._withdrawn:
                        return AgentReply(False, error="the request was cancelled", cancelled=True)
                    return AgentReply(False, error="could not reach the agent (no reply stream)")
                if key in self._withdrawn:
                    return AgentReply(False, error="the request was cancelled", cancelled=True)
                turn = _Turn(user_message_id=f"umsg_{uuid.uuid4().hex}", key=key)
                self._turn = turn
                self._waiting.discard(key)
                try:
                    if callable(attachments):
                        attachments = attachments()
                    if live_ask:
                        live_ask.update(user_message_id=turn.user_message_id, pictures=len(attachments or []))
                    posted = await self._post(text, turn.user_message_id, attachments, origin, **({"live_ask": live_ask} if live_ask else {}))
                    if posted:
                        return AgentReply(False, error=posted, cancelled=turn.cancelled)
                    return await self._wait(turn, timeout_s)
                except asyncio.CancelledError:
                    # Hung up (or the connection that asked went away) mid-cancel: a stop on
                    # its way, or one about to go for our started turn, is delivered before the
                    # place is let go, so nothing is posted behind it. An un-withdrawn request
                    # runs on, as always; one whose turn has not started gets no stop.
                    if turn.cancelled:
                        pending = turn.stop_task if turn.stop == "sending" else (
                            self.detach(self._post_stop()) if self._stoppable(turn) and self._can_stop else None)
                        if pending is not None:
                            with contextlib.suppress(BaseException):
                                await asyncio.wait_for(asyncio.shield(pending), STOP_POST_TIMEOUT_S)
                    raise
                finally:
                    self._turn = None
        finally:
            if key:
                self._waiting.discard(key)
                self._withdrawn.discard(key)

    async def _post(self, text: str, user_message_id: str,
                    attachments: Optional[List[Dict[str, Any]]] = None, origin: str = ORIGIN, live_ask=None,
                    timeout_s: float = 30) -> str:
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
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=timeout_s)) as http:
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

    async def _stop_available(self) -> Optional[bool]:
        """Whether the agent lists a stop command (``GET /api/parley/commands``):
        True / False once the catalogue was read (an agent without one, 404, has
        none), None when it could not be read (asked again next time)."""
        if self._can_stop is None:
            import aiohttp  # type: ignore

            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=5)) as http:
                    async with http.get(f"{self.proxy_url}/api/parley/commands") as resp:
                        if resp.status == 404:
                            self._can_stop = False
                        elif resp.status == 200:
                            names: set = set()
                            for cmd in (await resp.json()).get("data") or []:
                                if isinstance(cmd, dict):
                                    names.add(cmd.get("name"))
                                    names.update(cmd.get("aliases") or [])
                            self._can_stop = STOP_COMMAND in names
                        else:
                            logger.warning("[agent-turn] chat %s command catalogue: HTTP %d", self.chat_id[:12], resp.status)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.warning("[agent-turn] chat %s command catalogue: %s", self.chat_id[:12], e)
        return self._can_stop

    async def _post_stop(self) -> str:
        return await self._post("/" + STOP_COMMAND, f"umsg_{uuid.uuid4().hex}", origin=CANCEL_ORIGIN,
                                timeout_s=STOP_POST_TIMEOUT_S)

    def _stoppable(self, turn: _Turn) -> bool:
        """Only OUR turn, current, started and not ended, with no stop yet: anything
        else running in the chat (another device's turn, a background one) is not ours."""
        return self._turn is turn and turn.lifecycle and not turn.ended and not turn.stop

    async def _stop(self, turn: _Turn) -> None:
        if not self._stoppable(turn):
            return
        can = await self._stop_available()
        if not self._stoppable(turn):
            return  # it ended while the catalogue was read
        if can is False:
            turn.stop = "none"
            logger.info("[agent-turn] chat %s: the agent has no stop command; its answer will reach the chat",
                        self.chat_id[:12])
        if not can:
            return  # unreadable catalogue: asked again at the next wake
        turn.stop, turn.stop_task = "sending", self.detach(self._post_stop())
        failed = await asyncio.shield(turn.stop_task)
        if failed:
            turn.stop = "failed"
            logger.warning("[agent-turn] chat %s: stop not delivered: %s", self.chat_id[:12], failed)
        else:
            turn.stop, turn.stop_at = "sent", time.monotonic()

    def _cancel_deadline(self, turn: _Turn) -> float:
        """CANCEL_GRACE_S from the stop once it went out, else from the cancel; never
        past cancel_hold_s() from the cancel."""
        anchor = turn.stop_at if turn.stop == "sent" else turn.cancelled_at
        return min(anchor + CANCEL_GRACE_S, turn.cancelled_at + cancel_hold_s())

    async def _wait(self, turn: _Turn, timeout_s: float) -> AgentReply:
        deadline = time.monotonic() + timeout_s
        while True:
            # Cleared before looking, so nothing that arrives during a look (or an await in it) is missed.
            turn.changed.clear()
            now = time.monotonic()
            if turn.cancelled:
                if now < turn.cancelled_at + CANCEL_GRACE_S:  # a stop starts only within the grace
                    await self._stop(turn)
                    if self._can_stop is None and not turn.lifecycle:
                        await self._stop_available()  # can it be stopped at all? if not, wait for nothing
                now = time.monotonic()
                deadline = self._cancel_deadline(turn)
                answered = not turn.lifecycle and turn.finished and now - turn.last_event_at >= QUIET_AFTER_REPLY_S
                if (turn.ended or answered or turn.stop in ("failed", "none") or self._can_stop is False
                        or now >= deadline):
                    # Only an answer the agent finished is kept (for the chat row, never spoken).
                    done = (turn.ended and turn.outcome in ("", "success")) or answered
                    return AgentReply(False, cancelled=True, text=turn.reply_text()[:MAX_REPLY_CHARS] if done else "",
                                      error="the request was cancelled")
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
            wake = deadline - now
            if not turn.lifecycle and turn.finished:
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
        if turn.silent and not turn.error:
            return AgentReply(False, error="the agent chose not to reply")
        return AgentReply(False, error=turn.error or "the agent finished without a reply")


__all__ = ["AgentReply", "AgentTurns", "CANCEL_GRACE_S", "cancel_hold_s", "DEFAULT_TIMEOUT_S", "is_silent_reply", "ORIGIN", "QUIET_AFTER_REPLY_S"]
