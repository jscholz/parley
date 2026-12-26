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
    # Attachments do not matter: hermes dispatches a resolvable command
    # mid-run either way (base.py _handle_message_while_active), and
    # /queue, /steer carry media into the turn they queue.
    if not _COMMAND_RE.match(stripped):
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


def command_prompt(text: str) -> str:
    """The prompt of the turn a command queues (/queue x, /steer x falling
    back to a queued turn, /moa x): its arguments, which is what hermes
    runs and persists (run_busy._queued_turn_event). A bare command keeps
    its text (the linker then treats the turn as a command turn)."""
    parts = (text or "").strip().split(None, 1)
    return parts[1] if len(parts) == 2 and parts[1].strip() else text


def defer_open(adapter, chat_id: str, user_message_id: str, text: str) -> None:
    """Open this message's linker window and in-flight entry when hermes
    starts a turn for it, not now: now they belong to the running turn. A
    message hermes never starts a turn for (an inline command, a folded
    correction) simply never opens one (bounded)."""
    deferred = adapter.__dict__.setdefault("_deferred_turn_opens", OrderedDict())
    deferred[user_message_id] = (chat_id, text)
    while len(deferred) > _DEFERRED_MAX:
        deferred.popitem(last=False)


async def on_turn_start(adapter, chat_id: str, user_message_id: str) -> None:
    if not user_message_id:
        return
    deferred = adapter.__dict__.get("_deferred_turn_opens")
    opening = deferred.pop(user_message_id, None) if deferred else None
    if opening is not None and opening[0] == chat_id:
        text = opening[1]
        from . import parley_turn_linker as _linker  # noqa: WPS433
        try:
            await _linker.open_turn_watermark(adapter, chat_id, user_message_id, user_text=text)
        except Exception as exc:
            logger.warning("[parley] turn-linker open failed: %s", exc)
        if adapter._turn_buffer is not None:
            adapter._turn_buffer.open_turn(chat_id=chat_id, user_message=text,
                                           user_message_id=user_message_id)
    # Only once the start is through: cancelled before, the request must
    # still be settled as unstarted (on_idle) and not take another's output.
    queue = adapter._turn_queues.get(chat_id)
    if queue is not None and getattr(queue, "user_message_id", None) == user_message_id:
        queue.turn_started = True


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


def spawn(coro) -> "asyncio.Task":
    """A dispatch task nobody awaits: strong reference held, failure logged."""
    task = asyncio.ensure_future(coro)
    _dispatch_tasks.add(task)

    def done(t: "asyncio.Task") -> None:
        _dispatch_tasks.discard(t)
        if not t.cancelled() and t.exception() is not None:
            logger.warning("[parley] dispatch failed: %s", t.exception())
    task.add_done_callback(done)
    return task


def dispatch(adapter, chat_id: str, queue, coro) -> "asyncio.Task":
    """Hand the request's message to hermes. A dispatch that raises ends the
    request at once; a mid-turn message whose dispatch returns while hermes
    is idle and has not started a turn for it is settled then (the idle
    signal may have come and gone while it was still being dispatched)."""
    task = spawn(coro)

    def done(t: "asyncio.Task") -> None:
        queue.dispatched = True
        if t.cancelled():
            return
        if t.exception() is not None:
            terminate(adapter, chat_id, queue, {"type": "turn_end", "chat_id": chat_id, "outcome": "failure",
                                                "user_message_id": getattr(queue, "user_message_id", "")})
            return
        # One loop pass first: a turn hermes just spawned for it runs its
        # start hook (marking it started / the chat busy) before this check.
        asyncio.get_running_loop().call_soon(_settle_if_idle, adapter, chat_id, queue)
    task.add_done_callback(done)
    return task


def _settle_if_idle(adapter, chat_id: str, queue) -> None:
    if adapter._turn_queues.get(chat_id) is not queue:
        return  # superseded meanwhile: settle only the request this was for
    lifecycle = adapter.__dict__.get("_turn_lifecycle")
    if lifecycle is not None and lifecycle.is_active(chat_id):
        return  # a turn runs: its end (on_idle) settles this
    on_idle(adapter, chat_id, "")


def terminate(adapter, chat_id: str, queue, env: Dict[str, Any], *, keep_entry: bool = False) -> bool:
    """Hand ``queue``'s stream its terminal envelope and free the slot now,
    not when the handler next runs: hermes may send the next line (a
    follow-up's answer right after its end, a second bubble) before then,
    and it must not land in a queue nobody reads any more."""
    try:
        queue.put_nowait(env)
        delivered = True
    except asyncio.QueueFull:
        delivered = False
    release(adapter, chat_id, queue, keep_entry=keep_entry)
    return delivered


def release(adapter, chat_id: str, queue, *, keep_entry: bool = False) -> None:
    """The request is over, however it ended (idempotent): free the slot if
    it is still ours, and our own in-flight entry — never another's."""
    if adapter._turn_queues.get(chat_id) is not queue:
        return
    adapter._turn_queues.pop(chat_id, None)
    if adapter._turn_buffer is not None and not keep_entry:
        adapter._turn_buffer.close_turn(chat_id, getattr(queue, "user_message_id", None))
