"""
Which agent replies may still be spoken after a barge-in.

A barge (`{type:'barge'}` from the client, see dispatch_listener.py)
halts the outbound TTS track and discards the text already queued for
it. That is not enough on its own: the agent usually keeps STREAMING the
reply it was interrupted in, and every later piece of it would start a
fresh TTS round a moment after the user cut it off.

The rule, per peer:

  * A barge silences every reply that is in progress at that moment, and
    every reply that starts before the user's next dispatch (the rest of
    the interrupted turn: post-tool-call bubbles, follow-ups).
  * A silenced reply stays silent to its end, even if it is still
    streaming after the next dispatch — a reply is never picked up from
    the middle.
  * The user's next dispatch lifts the mute, so replies that START after
    it are spoken normally.

Replies are identified by an opaque key: the envelope `message_id` on
the /api/parley/stream route, a per-dispatch token on the legacy
/v1/responses route. No audio, no asyncio, no I/O — the callers
(stt_bridge feeds the TTS text queue, dispatch_listener receives `barge`
and `dispatch`) hold all of that.
"""

from __future__ import annotations

from typing import Set


class ReplyMute:
    """Per-peer record of which replies a barge has silenced."""

    def __init__(self) -> None:
        # True from a barge until the next dispatch.
        self.muted = False
        # Replies that have produced text and have not finished.
        self._open: Set[str] = set()
        # Replies that must stay silent until they finish.
        self._silenced: Set[str] = set()

    def on_barge(self) -> None:
        self.muted = True
        self._silenced |= self._open

    def on_dispatch(self) -> None:
        self.muted = False

    def allows(self, key: str) -> bool:
        """Record text arriving for reply *key*; True if it may be spoken."""
        self._open.add(key)
        if self.muted:
            self._silenced.add(key)
        return key not in self._silenced

    def finish(self, key: str) -> None:
        """Reply *key* ended; forget it."""
        self._open.discard(key)
        self._silenced.discard(key)


def for_peer(peer) -> ReplyMute:
    """The peer's ReplyMute, created on first use."""
    extra = getattr(peer, "extra", None)
    if extra is None:  # bare test doubles
        return ReplyMute()
    mute = extra.get("reply_mute")
    if mute is None:
        mute = ReplyMute()
        extra["reply_mute"] = mute
    return mute


__all__ = ["ReplyMute", "for_peer"]
