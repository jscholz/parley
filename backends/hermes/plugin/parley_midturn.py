"""A message posted while a turn in the same chat is still running.

Each chat has ONE live ``POST /v1/responses`` request slot
(``adapter._turn_queues[chat_id]``: its queue, reserved reply id and in-flight
buffer entry). Until 2026-12-26 a message posted mid-turn simply took that
slot: the running turn's stream never heard its own end and died 120 s later
with "turn timed out", addressed to the stopped turn.

What hermes does with such a message (gateway/platforms/base.py
``_handle_message_while_active``, gateway/run_busy.py) decides the handling:

* a slash command (``/stop``, ``/approve``, ``/steer`` …) is answered inline,
  ``reply_to`` = its own event, without a turn of its own; ``/stop`` then
  cancels the running turn, which ends through its own
  ``on_processing_complete``. -> ``handle_command``: the command gets a
  stream of its own that ends at once and touches nothing of the running
  turn; its reply is published on the event channel (send() attributes it
  through ``reply_to``).
* ordinary text is folded into the running turn (busy redirect / steer, an
  ack at most every 30 s) or queued as a later turn. Which one is not
  observable when it arrives. -> it takes the slot as before, but the
  displaced request is ended AT ONCE with ``response.incomplete``
  (``superseded``) — its turn's later output goes out on the event channel,
  as every later send of a turn already does. The new request carries no
  linker window or in-flight entry until hermes starts a turn for it
  (``on_turn_start``), is never fed another turn's output, and ends
  (``absorbed``) when the chat goes idle without a turn of its own having
  started (``on_idle``) — the conservative choice: a stream that cannot be
  attributed ends cleanly instead of guessing.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from collections import OrderedDict
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

_COMMAND_RE = re.compile(r"/[A-Za-z][\w-]*(?:\s|$)")
_DEFERRED_MAX = 200
_dispatch_tasks: "set[asyncio.Task]" = set()


def is_busy(adapter, chat_id: str) -> bool:
    """A request is live in the chat, or hermes reports a turn running."""
    if chat_id in adapter._turn_queues:
        return True
    lifecycle = adapter.__dict__.get("_turn_lifecycle")
    return bool(lifecycle is not None and lifecycle.is_active(chat_id))


def is_command(text: Optional[str], attachments: Any = None) -> bool:
    """A slash command hermes dispatches mid-run instead of treating as text:
    any command it can resolve (hermes_cli.commands.should_bypass_active_session).
    An unknown ``/word`` is ordinary text to hermes."""
    stripped = (text or "").lstrip()
    if attachments or not _COMMAND_RE.match(stripped):
        return False
    try:
        from hermes_cli.commands import resolve_command  # type: ignore  # noqa: WPS433
    except Exception:
        return True  # no hermes to ask (tests): every /word
    name = stripped[1:].split(None, 1)[0]
    try:
        return resolve_command(name) is not None
    except Exception:
        return True


def displace(adapter, chat_id: str) -> None:
    """End the live request of ``chat_id`` now: a newer message takes the slot."""
    prev = adapter._turn_queues.get(chat_id)
    if prev is None:
        return
    with contextlib.suppress(asyncio.QueueFull):
        prev.put_nowait({"type": "turn_end", "chat_id": chat_id,
                         "user_message_id": getattr(prev, "user_message_id", ""),
                         "outcome": "superseded"})


def defer_open(adapter, chat_id: str, user_message_id: str, text: str) -> None:
    """Open this message's linker window and in-flight entry when hermes
    starts a turn for it, not now: now they belong to the running turn."""
    deferred = adapter.__dict__.setdefault("_deferred_turn_opens", OrderedDict())
    deferred[user_message_id] = (chat_id, text)
    while len(deferred) > _DEFERRED_MAX:
        deferred.popitem(last=False)


async def on_turn_start(adapter, chat_id: str, user_message_id: str) -> None:
    if not user_message_id:
        return
    queue = adapter._turn_queues.get(chat_id)
    if queue is not None and getattr(queue, "user_message_id", None) == user_message_id:
        queue.turn_started = True
    deferred = adapter.__dict__.get("_deferred_turn_opens")
    opening = deferred.pop(user_message_id, None) if deferred else None
    if opening is None or opening[0] != chat_id:
        return
    text = opening[1]
    from . import parley_turn_linker as _linker  # noqa: WPS433
    try:
        await _linker.open_turn_watermark(adapter, chat_id, user_message_id, user_text=text)
    except Exception as exc:
        logger.warning("[parley] turn-linker open failed: %s", exc)
    if adapter._turn_buffer is not None:
        adapter._turn_buffer.open_turn(chat_id=chat_id, user_message=text,
                                       user_message_id=user_message_id)


def on_idle(adapter, chat_id: str, ended_user_message_id: str) -> None:
    """hermes has no turn running in the chat any more. A mid-turn message
    whose request is still waiting and never started a turn of its own was
    folded into the turn that ended (or queued behind it): end its stream."""
    queue = adapter._turn_queues.get(chat_id)
    if (queue is None or not getattr(queue, "displacing", False)
            or getattr(queue, "turn_started", False) or not getattr(queue, "dispatched", False)
            or getattr(queue, "user_message_id", "") == ended_user_message_id):
        return
    terminate(adapter, chat_id, queue, {"type": "turn_end", "chat_id": chat_id,
                                        "user_message_id": queue.user_message_id, "outcome": "absorbed"})


def feeds(queue, env: Dict[str, Any]) -> bool:
    """May ``env`` ride ``queue``'s stream? A mid-turn request that has not
    started a turn of its own gets only what names its message."""
    if not getattr(queue, "displacing", False) or getattr(queue, "turn_started", False):
        return True
    return bool(env.get("user_message_id")) and env.get("user_message_id") == queue.user_message_id


def dispatch(adapter, chat_id: str, queue, coro) -> "asyncio.Task":
    """Hand the message to hermes (strong reference held). A dispatch that
    raises ends the request at once instead of after the turn timeout."""
    task = asyncio.ensure_future(coro)
    _dispatch_tasks.add(task)

    def done(t: "asyncio.Task") -> None:
        _dispatch_tasks.discard(t)
        queue.dispatched = True
        if t.cancelled():
            return
        exc = t.exception()
        if exc is not None:
            logger.warning("[parley] dispatch failed: %s", exc)
            terminate(adapter, chat_id, queue, {"type": "turn_end", "chat_id": chat_id, "outcome": "failure",
                                                "user_message_id": getattr(queue, "user_message_id", "")})
    task.add_done_callback(done)
    return task


def terminate(adapter, chat_id: str, queue, env: Dict[str, Any]) -> None:
    """Hand ``queue``'s stream its terminal envelope and free the slot now,
    not when the handler next runs: hermes may send the next line (a
    follow-up's answer right after its end, a second bubble) before then,
    and it must not land in a queue nobody reads any more."""
    with contextlib.suppress(asyncio.QueueFull):
        queue.put_nowait(env)
    release(adapter, chat_id, queue)


def release(adapter, chat_id: str, queue) -> None:
    """The request is over, however it ended (idempotent): free the slot if
    it is still ours, and our own in-flight entry — never another's."""
    if adapter._turn_queues.get(chat_id) is not queue:
        return
    adapter._turn_queues.pop(chat_id, None)
    if adapter._turn_buffer is not None:
        adapter._turn_buffer.close_turn(chat_id, getattr(queue, "user_message_id", None))
