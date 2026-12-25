"""The short line a call opens with. See docs/LIVE_VOICE.md, "Greeting".

A phone call's echo canceller needs a few seconds of the agent's played
audio before the user can talk over it; the server's warm-up covers that.
Opening every call with a short spoken line spends the warm-up before the
user's first request. Casual on purpose, no agent name, five-ish words
(any line yields about two seconds of audio; single words too little).
"""
from __future__ import annotations

import random
from typing import Dict, Optional, Sequence

GENERAL: Sequence[str] = (
    "Hey, what's up?",
    "Hey there. What's on your mind?",
    "Hey, what's going on?",
    "Hi. What are we doing?",
)
MORNING: Sequence[str] = (          # 05:00-10:59 at the caller's own clock
    "Morning. What's on your mind?",
    "Morning. What's up today?",
)
LATE: Sequence[str] = (             # 22:00-04:59 at the caller's own clock
    "Hey, still up? What's going on?",
)
CONTINUING: Sequence[str] = (       # the chat was called before
    "Hey again. What's next?",
    "Back at it. What's up?",
)

ALL_LINES = tuple(GENERAL) + tuple(MORNING) + tuple(LATE) + tuple(CONTINUING)

# What the server is told to do with the line: spoken verbatim (sage.inject).
QUERY = "Greet the caller in exactly these words"


def choose(now_local_hour: Optional[int], continuing: bool, last: Optional[str],
           rng: random.Random | None = None) -> str:
    """One line. ``now_local_hour`` is the CALLER's local hour, or None when
    the client did not say (the bridge's own clock is wrong for a travelling
    user, so then no time-of-day line). ``continuing``: the chat was called
    before. Never ``last`` again when there is any other choice."""
    rng = rng or random
    pool = list(CONTINUING if continuing else GENERAL)
    if not continuing and now_local_hour is not None:
        hour = now_local_hour % 24
        if 5 <= hour < 11:
            pool += MORNING
        elif hour >= 22 or hour < 5:
            pool += LATE
    fresh = [line for line in pool if line != last] or pool
    return rng.choice(fresh)


class Greeter:
    """Per bridge process: the last line each chat heard (memory only)."""

    def __init__(self, rng: random.Random | None = None) -> None:
        self._last: Dict[str, str] = {}
        self._rng = rng

    def line_for(self, chat_id: Optional[str], now_local_hour: Optional[int] = None) -> str:
        key = chat_id or ""
        last = self._last.get(key) if chat_id else None
        line = choose(now_local_hour, continuing=last is not None, last=last, rng=self._rng)
        if chat_id:
            self._last[key] = line
            if len(self._last) > 512:
                del self._last[next(iter(self._last))]
        return line


GREETER = Greeter()
