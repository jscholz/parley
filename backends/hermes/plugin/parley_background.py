"""Background work presence: the agent's async delegations, per chat.

When the agent hands work to background sub-agents (``delegate_task`` with
``background=true``, or a manual cron run started from a chat), the chat's
turn ends and nothing else says that work goes on. This module watches the
gateway's in-memory delegation registry and tells Parley, per chat, what is
running now.

Signal (read-only, no core patch):

* ``list_async_delegations()`` — snapshot of the registry: per unit
  ``delegation_id``, ``goal``/``goals``, ``role``, ``status``,
  ``dispatched_at``, the routing keys (``session_key``,
  ``parent_session_id``, ``origin_session_id``) and, while it runs,
  ``children_activity`` = one ``{api_calls, current_tool,
  seconds_since_activity}`` per sub-agent.
* ``active_count()`` — how many units are live (no allocation; the cheap
  "is anything running?" check every tick).
* ``interrupt_for_session(session_key=, parent_session_id=)`` — what the
  gateway's ``/stop`` does when no turn is running.

The registry has no events, so the monitor polls (every 2 s while a
``/v1/events`` subscriber is connected) and the ``subagent_start`` /
``subagent_stop`` plugin hooks only say "poll now".

Module layout: hermes <1.0 keeps these in ``tools.async_delegation``;
1.0 moved them to ``agent.subagents.background`` (the old path still
imports through a compat shim). Both are tried, newest first.

Envelope (one per chat, always the chat's FULL current state, so it is
idempotent and safe to replay)::

    {"type": "background", "chat_id": "<chat>", "ts": 1767000000.0,
     "ttl_s": 45, "units": [{"id": "deleg_1a2b3c4d", "kind": "delegation",
       "label": "Find primary evidence for the",
       "role": "leaf", "status": "running",
       "started_at": 1766999760.0, "age_s": 240.0, "stoppable": true,
       "children": [{"id": "deleg_1a2b3c4d:0", "label": "...",
                     "api_calls": 27, "tool": "web_search", "idle_s": 0.4}]}]}

``units: []`` clears the chat. Live only: never written to the replay
ring (parley_route_events.LIVE_ONLY_TYPES); clients re-read state from the
conversation list (``metadata.background``) on reconnect. Keepalives go
out only for chats with live units; a client drops state ``ttl_s`` after
it last heard one (gateway restart: the registry is empty, nothing is
sent, the last state lapses). Threading: ``snapshot`` / ``stop_chat`` run
off-loop and never write monitor state; ``apply`` (loop thread) does.
"""
from __future__ import annotations

import asyncio
import importlib
import logging
import re
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, NamedTuple, Optional, Tuple

logger = logging.getLogger(__name__)

# Newest layout first; the second is the pre-1.0 path (a compat alias on 1.0).
REGISTRY_MODULES = ("agent.subagents.background", "tools.async_delegation")

LIVE_STATES = ("running", "stalling", "finalizing")
STOPPABLE_STATES = ("running", "stalling")

POLL_INTERVAL_S = 2.0
# Count / tool / idle changes go out at most this often per chat; a unit
# appearing, leaving or changing status goes out at once.
PROGRESS_THROTTLE_S = 10.0
# Unchanged state is re-sent this often so a client can tell "still
# running" from "the gateway went away" (ttl lapses).
KEEPALIVE_S = 20.0
TTL_S = 45

# A record whose spawner session is not (yet) found is looked up again after
# this long; a lookup that FAILED (store locked, missing) backs off from one
# poll interval, doubling, up to the cap — never cached as "not ours".
NEGATIVE_RETRY_S = 30.0
MAX_BACKOFF_S = 60.0

FALLBACK_LABEL = "Background work"
LABEL_WORDS = 6
CHILD_LABEL_WORDS = 10
MAX_LABEL_CHARS = 80

# ``agent:<profile>:parley:dm:<chat_id>`` — the gateway's DM session key for a
# Parley chat (gateway/session.py build_session_key: namespace, platform,
# chat type, chat id). Anchored at both ends: a key from another platform
# whose tail happens to read ``:parley:dm:<x>`` must never match. Which
# profile the namespace names is verified separately (chat_for_record).
_PARLEY_DM_KEY = re.compile(r"^(?P<ns>agent:[^:]+):parley:dm:(?P<chat>[^:]+)$")


# ── pure helpers ─────────────────────────────────────────────────────


def chat_id_from_session_key(session_key: Any) -> Optional[str]:
    if not isinstance(session_key, str) or not session_key:
        return None
    m = _PARLEY_DM_KEY.match(session_key)
    return m.group("chat") if m else None


_MD_NOISE = re.compile(r"[`*_#>\[\]]+")
_TRAILING_PUNCT = re.compile(r"[\s.,;:!?…\-–—]+$")


def short_label(text: Any, words: int = LABEL_WORDS, fallback: str = FALLBACK_LABEL) -> str:
    """First ``words`` words of a goal, sentence case, no trailing
    punctuation, never more than MAX_LABEL_CHARS — a goal is a prompt and
    may be pages long; only its opening reaches a client."""
    if not isinstance(text, str):
        return fallback
    first_line = next((ln for ln in text.strip().splitlines() if ln.strip()), "")
    cleaned = _MD_NOISE.sub("", first_line)
    parts = cleaned.split()
    if not parts:
        return fallback
    label = " ".join(parts[:words])
    if len(label) > MAX_LABEL_CHARS:
        label = label[:MAX_LABEL_CHARS].rsplit(" ", 1)[0] or label[:MAX_LABEL_CHARS]
    label = _TRAILING_PUNCT.sub("", label)
    if not label:
        return fallback
    return label[0].upper() + label[1:]


def _num(v: Any) -> Optional[float]:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def unit_from_record(rec: Dict[str, Any], now: Optional[float] = None) -> Dict[str, Any]:
    """One registry record → the wire unit (no prompts, no callables).
    ``age_s`` is the unit's age on the sender's clock at ``now``, so a
    client can show elapsed time without comparing clocks."""
    did = str(rec.get("delegation_id") or "")
    goals = rec.get("goals") if isinstance(rec.get("goals"), (list, tuple)) else None
    indexes = rec.get("task_indexes") if isinstance(rec.get("task_indexes"), (list, tuple)) else None
    if goals:
        if indexes:
            child_goals = [goals[i] if isinstance(i, int) and 0 <= i < len(goals) else "" for i in indexes]
        else:
            child_goals = list(goals)
    else:
        child_goals = [rec.get("goal") or ""]
    activity = rec.get("children_activity") if isinstance(rec.get("children_activity"), list) else []
    children: List[Dict[str, Any]] = []
    for i, goal in enumerate(child_goals):
        act = activity[i] if i < len(activity) and isinstance(activity[i], dict) else {}
        child: Dict[str, Any] = {
            "id": f"{did}:{indexes[i] if indexes and i < len(indexes) else i}",
            "label": short_label(goal, CHILD_LABEL_WORDS, "Sub-agent"),
            "api_calls": int(_num(act.get("api_calls")) or 0),
        }
        tool = act.get("current_tool")
        if isinstance(tool, str) and tool:
            child["tool"] = tool[:60]
        idle = _num(act.get("seconds_since_activity"))
        if idle is not None:
            child["idle_s"] = round(idle, 1)
        children.append(child)
    status = str(rec.get("status") or "running")
    label_source = (goals[indexes[0]] if goals and indexes and isinstance(indexes[0], int)
                    and 0 <= indexes[0] < len(goals) else (goals[0] if goals else rec.get("goal")))
    unit: Dict[str, Any] = {
        "id": did,
        "kind": "delegation",
        "label": short_label(label_source),
        "status": status,
        "started_at": _num(rec.get("dispatched_at")) or 0.0,
        "age_s": round(max(0.0, (now if now is not None else time.time()) - (_num(rec.get("dispatched_at")) or 0.0)), 1)
        if _num(rec.get("dispatched_at")) else 0.0,
        "children": children,
        "stoppable": status in STOPPABLE_STATES,
    }
    role = rec.get("role")
    if isinstance(role, str) and role:
        unit["role"] = role
    quiet = _num(rec.get("seconds_since_progress"))
    if quiet is not None:
        unit["idle_s"] = round(quiet, 1)
    return unit


def _structure(units: List[Dict[str, Any]]) -> Tuple:
    """What must go out at once: which units, their status, how many children."""
    return tuple((u["id"], u["status"], len(u["children"])) for u in units)


def _progress(units: List[Dict[str, Any]]) -> Tuple:
    """What may wait for the throttle: counts, tools, idle buckets."""
    out = []
    for u in units:
        for c in u["children"]:
            idle = c.get("idle_s")
            # Bucket idle so a ticking clock alone is not a change.
            bucket = None if idle is None else (0 if idle < 3 else 1 if idle < 60 else int(idle // 60) + 1)
            out.append((c["id"], c["api_calls"], c.get("tool"), bucket))
    return tuple(out)


# ── registry access ──────────────────────────────────────────────────


def load_registry(names: Iterable[str] = REGISTRY_MODULES) -> Optional[Any]:
    """The delegation registry module, or None on a hermes without one."""
    for name in names:
        try:
            mod = importlib.import_module(name)
        except Exception:
            continue
        if callable(getattr(mod, "list_async_delegations", None)):
            return mod
    return None


class Snapshot(NamedTuple):
    """One read of the registry (built off-loop, never mutates the monitor)."""
    by_chat: Dict[str, List[Dict[str, Any]]]
    # chat → the distinct interrupt selectors of its stoppable records.
    routes: Dict[str, List[Tuple[str, str]]]
    # delegation id → (chat | None, retry_at, backoff_s): a found chat is
    # kept; "not ours" and failed lookups are retried at retry_at.
    known: Dict[str, Tuple[Optional[str], float, float]]


class _ChatState:
    __slots__ = ("units", "structure", "progress", "sent_at")

    def __init__(self) -> None:
        self.units: List[Dict[str, Any]] = []
        self.structure: Tuple = ()
        self.progress: Tuple = ()
        self.sent_at: float = 0.0


class BackgroundMonitor:
    """Poll the registry, keep per-chat state, publish ``background``.

    ``publish(env)`` must be the plugin's out-of-turn publisher (loop
    thread). ``has_subscribers()`` gates polling. ``resolve_session_id``
    maps a hermes session id to a Parley chat id (sync; called off-loop).
    ``registry`` overrides the module lookup (tests).
    """

    def __init__(
        self,
        *,
        publish: Callable[[Dict[str, Any]], Any],
        has_subscribers: Callable[[], bool],
        resolve_session_id: Callable[[str], Optional[str]] = lambda _sid: None,
        registry: Any = None,
        registry_names: Iterable[str] = REGISTRY_MODULES,
        clock: Callable[[], float] = time.time,
        can_resolve: Callable[[], bool] = lambda: True,
        own_home: Optional[str] = None,
    ) -> None:
        self._publish = publish
        self._has_subscribers = has_subscribers
        self._resolve_session_id = resolve_session_id
        self._can_resolve = can_resolve
        self._own_home = own_home
        self._registry = registry
        self._registry_names = tuple(registry_names)
        self._registry_missing = False
        self._clock = clock
        # Mutated on the loop thread only (apply / fresh_units). Worker
        # threads (collect, stop_chat) read and build new values instead.
        self._chats: Dict[str, _ChatState] = {}
        self._snapshot_at = 0.0
        self._list_cache: Optional[Tuple[float, Dict[str, List[Dict[str, Any]]]]] = None
        # delegation id → (chat | None, retry_at, backoff_s); see Snapshot.
        self._chat_by_unit: Dict[str, Tuple[Optional[str], float, float]] = {}
        self._list_flight: Optional["asyncio.Future[Snapshot]"] = None
        self._logged_errors: set = set()
        self._log_lock = threading.Lock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._wake: Optional[asyncio.Event] = None
        self._task: Optional["asyncio.Task[None]"] = None

    # ── registry ──
    def registry(self) -> Optional[Any]:
        if self._registry is None and not self._registry_missing:
            self._registry = load_registry(self._registry_names)
            if self._registry is None:
                self._registry_missing = True
                logger.info("[parley] no async delegation registry on this hermes — background presence off")
        return self._registry

    def _log_once(self, where: str, exc: BaseException) -> None:
        key = (where, type(exc).__name__)
        with self._log_lock:
            if key in self._logged_errors:
                return
            self._logged_errors.add(key)
        logger.warning("[parley] background %s failed (%s: %s); further %s errors of this kind are not logged",
                       where, type(exc).__name__, exc, where)

    # ── snapshot (sync, safe off-loop; reads monitor state, never writes it) ──
    def snapshot(self, recheck_errors: bool = False) -> Snapshot:
        """Current units per chat. Cheap when nothing runs: one
        ``active_count()`` (a counter under the registry lock), no copy.
        ``recheck_errors``: look again now at records whose lookup failed
        (an explicit Stop must not wait out the poll backoff)."""
        empty = Snapshot({}, {}, {})
        reg = self.registry()
        if reg is None:
            return empty
        count = getattr(reg, "active_count", None)
        if callable(count) and not self._chats:
            try:
                if not count():
                    return empty
            except Exception as exc:  # noqa: BLE001 — fall through to the full list
                self._log_once("active_count", exc)
        now = self._clock()
        cache = self._chat_by_unit
        records = reg.list_async_delegations() or []
        by_chat: Dict[str, List[Dict[str, Any]]] = {}
        selectors: Dict[str, List[Tuple[str, str]]] = {}
        known: Dict[str, Tuple[Optional[str], float, float]] = {}
        for rec in records:
            if not isinstance(rec, dict) or rec.get("status") not in LIVE_STATES:
                continue
            did = str(rec.get("delegation_id") or "")
            hit = cache.get(did) if did else None
            fresh = hit is not None and (hit[0] is not None or hit[1] > now)
            if fresh and recheck_errors and hit[0] is None and hit[2] > 0:
                fresh = False
            if fresh:
                chat, retry_at, backoff = hit
            else:
                try:
                    chat = self.chat_for_record(rec)
                    # Not ours: look again in a while (its session row may
                    # simply not have been readable yet). Ours: for good.
                    retry_at, backoff = (float("inf"), 0.0) if chat else (now + NEGATIVE_RETRY_S, 0.0)
                except Exception as exc:  # noqa: BLE001 — fail closed, retry with backoff
                    self._log_once("chat lookup", exc)
                    backoff = min(MAX_BACKOFF_S, (hit[2] * 2) if hit and hit[2] else POLL_INTERVAL_S)
                    chat, retry_at = None, now + backoff
            if did:
                known[did] = (chat, retry_at, backoff)
            if not chat:
                continue
            by_chat.setdefault(chat, []).append(unit_from_record(rec, now))
            if rec.get("status") in STOPPABLE_STATES:
                # One selector per record: its session key, or — only when it
                # has none — the spawner's session id. interrupt_for_session
                # matches ANY selector, so passing both (or the same key once
                # per parent) would count one unit several times.
                key = str(rec.get("session_key") or "")
                sel = (key, "") if key else ("", str(rec.get("parent_session_id") or ""))
                if sel != ("", "") and sel not in selectors.setdefault(chat, []):
                    selectors[chat].append(sel)
        for units in by_chat.values():
            units.sort(key=lambda u: (u["started_at"], u["id"]))
        return Snapshot(by_chat, selectors, known)

    def collect(self) -> Dict[str, List[Dict[str, Any]]]:
        """Units per chat (the snapshot's ``by_chat``)."""
        return self.snapshot().by_chat

    def chat_for_record(self, rec: Dict[str, Any]) -> Optional[str]:
        """The Parley chat of THIS adapter that owns a record; None when it
        is not ours; RAISES when ownership cannot be established (no store,
        a read error) — the caller then fails closed and retries.

        Ownership needs the spawner's session (``parent_session_id`` /
        ``origin_session_id``) to resolve to a Parley chat in this
        adapter's own state.db (each profile has its own store) — walking
        parent links, so a compacted child session counts — and, when the
        session key is a Parley DM key (anchored), that key's chat to be
        the same. Nothing is ever trusted on the session key alone."""
        home = rec.get("profile_home")
        if self._own_home and isinstance(home, str) and home and home != self._own_home:
            return None   # 1.0+ stamps the dispatching profile: another one's
        if not self._can_resolve():
            raise LookupError("no state store to verify ownership against")
        key_chat = chat_id_from_session_key(rec.get("session_key"))
        tried: set = set()
        for field in ("parent_session_id", "origin_session_id"):
            sid = rec.get(field)
            if not (isinstance(sid, str) and sid) or sid in tried:
                continue
            tried.add(sid)
            chat = self._resolve_session_id(sid)
            if chat:
                return chat if (key_chat is None or key_chat == chat) else None
        return None

    # ── diff + publish (loop thread) ──
    def apply(self, snap: "Snapshot | Dict[str, List[Dict[str, Any]]]", now: Optional[float] = None) -> List[Dict[str, Any]]:
        """Fold a snapshot into per-chat state; return the envelopes due.
        Loop thread only. Keepalives go out only for chats with live units."""
        now = self._clock() if now is None else now
        if isinstance(snap, Snapshot):
            by_chat = snap.by_chat
            self._chat_by_unit = snap.known
        else:
            by_chat = snap
        self._snapshot_at = now
        out: List[Dict[str, Any]] = []
        for chat in list(self._chats.keys() | by_chat.keys()):
            units = by_chat.get(chat, [])
            st = self._chats.get(chat)
            if st is None:
                st = self._chats[chat] = _ChatState()
            structure, progress = _structure(units), _progress(units)
            due = False
            if structure != st.structure:
                due = True
            elif units and progress != st.progress and now - st.sent_at >= PROGRESS_THROTTLE_S:
                due = True
            elif units and now - st.sent_at >= KEEPALIVE_S:
                due = True
            st.units = units
            if due:
                st.structure, st.progress, st.sent_at = structure, progress, now
                out.append(self.envelope(chat, units, now))
            if not units:
                # Cleared (the empty envelope went out above): forget it.
                del self._chats[chat]
        return out

    @staticmethod
    def envelope(chat: str, units: List[Dict[str, Any]], now: float) -> Dict[str, Any]:
        return {"type": "background", "chat_id": chat, "ts": round(now, 3), "ttl_s": TTL_S,
                "units": units, "should_push": False}

    def units_for(self, chat_id: str) -> List[Dict[str, Any]]:
        st = self._chats.get(chat_id)
        return list(st.units) if st else []

    def all_units(self) -> Dict[str, List[Dict[str, Any]]]:
        return {c: list(st.units) for c, st in self._chats.items() if st.units}

    async def tick(self) -> int:
        """One poll: snapshot off-loop, publish what is due. Never raises."""
        try:
            snap = await asyncio.to_thread(self.snapshot)
        except Exception as exc:  # noqa: BLE001
            self._log_once("poll", exc)
            return 0
        sent = 0
        for env in self.apply(snap):
            try:
                self._publish(env)
                sent += 1
            except Exception as exc:  # noqa: BLE001
                self._log_once("publish", exc)
        return sent

    async def fresh_units(self, max_age_s: float = POLL_INTERVAL_S * 1.5) -> Dict[str, List[Dict[str, Any]]]:
        """Units per chat for a list response: the last poll when it is
        recent, else one new read shared by every concurrent caller
        (without publishing — the loop does that). Loop thread only."""
        now = self._clock()
        if now - self._snapshot_at <= max_age_s:
            return self.all_units()
        if self._list_cache and now - self._list_cache[0] <= max_age_s:
            return self._list_cache[1]
        flight = self._list_flight
        if flight is None or flight.done():
            flight = self._list_flight = asyncio.ensure_future(asyncio.to_thread(self.snapshot))
            # Clear the slot (and adopt the result) when the read FINISHES —
            # not when a caller returns: a cancelled sole caller must not
            # leave a done future behind for the next one to reuse.
            flight.add_done_callback(lambda f: self._flight_done(f, now))
        try:
            snap = await asyncio.shield(flight)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            self._log_once("poll", exc)
            return self.all_units()
        return snap.by_chat

    def _flight_done(self, flight: "asyncio.Future[Snapshot]", started: float) -> None:
        if self._list_flight is flight:
            self._list_flight = None
        if flight.cancelled():
            return
        exc = flight.exception()   # retrieved, so never "never retrieved"
        if exc is not None:
            return
        snap = flight.result()
        if self._list_cache is None or self._list_cache[0] < started:
            self._list_cache = (started, snap.by_chat)
            # A full read: replace the mapping (finished units drop out).
            self._chat_by_unit = dict(snap.known)

    # ── loop ──
    def start(self, loop: Optional[asyncio.AbstractEventLoop] = None) -> "asyncio.Task[None]":
        self._loop = loop or asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._task = self._loop.create_task(self.run(), name="parley-background-poll")
        return self._task

    async def stop_loop(self) -> None:
        task, self._task = self._task, None
        self._loop = None
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass

    def poke(self) -> None:
        """Poll now. Safe from any thread (the subagent hooks fire on
        worker threads)."""
        loop, wake = self._loop, self._wake
        if loop is None or wake is None or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(wake.set)
        except RuntimeError:
            pass  # loop shutting down

    async def run(self) -> None:
        wake = self._wake or asyncio.Event()
        self._wake = wake
        while True:
            try:
                await asyncio.wait_for(wake.wait(), timeout=POLL_INTERVAL_S)
            except asyncio.TimeoutError:
                pass
            wake.clear()
            if not self._has_subscribers():
                continue
            await self.tick()

    # ── stop ──
    def stop_chat(self, chat_id: str) -> Dict[str, Any]:
        """Stop all background work owned by one chat (sync; call off-loop).

        Mirrors ``/stop`` with no turn running: ``interrupt_for_session``
        on the chat's session key and the spawner's session id. Each
        stopped unit comes back as Hermes' own interrupted-result turn."""
        reg = self.registry()
        if reg is None or not callable(getattr(reg, "interrupt_for_session", None)):
            return {"ok": False, "error": "unsupported", "stopped": 0, "units": []}
        snap = self.snapshot(recheck_errors=True)   # this call's own read: no shared state
        units = [u for u in snap.by_chat.get(chat_id, []) if u.get("stoppable")]
        if not units:
            # Some record's owner could not be checked: refuse rather than
            # claim nothing runs (it may be this chat's).
            if any(k[0] is None and k[2] > 0 for k in snap.known.values()):
                return {"ok": False, "error": "ownership_unverified", "stopped": 0, "units": []}
            return {"ok": False, "error": "nothing_running", "stopped": 0, "units": []}
        stopped = 0
        for session_key, parent in snap.routes.get(chat_id, []):
            stopped += int(reg.interrupt_for_session(
                session_key=session_key, parent_session_id=parent, reason="parley_stop") or 0)
        self.poke()
        return {"ok": stopped > 0, "stopped": stopped, "units": [u["id"] for u in units],
                **({} if stopped else {"error": "not_stopped"})}


# ── ownership lookup in this adapter's state.db ──────────────────────


def resolve_chat_in_store(db_path, session_id: str) -> Optional[str]:
    """The Parley chat a hermes session belongs to, walking parent links
    (a compacted child session has ``user_id`` NULL; its root carries the
    chat) — the same walk as parley_route_conversations._session_belongs_to_chat.
    None when the session is not a Parley one. RAISES when the store is
    missing or unreadable, so the caller fails closed instead of caching
    "not ours". Read-only; primary-key seeks, bounded depth."""
    import sqlite3
    from pathlib import Path
    from .parley_ids import PARLEY_SOURCE

    if db_path is None or not Path(db_path).exists():
        raise FileNotFoundError("state.db not found")
    import contextlib
    with contextlib.closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2.0)) as conn:
        row = conn.execute(
            """
            WITH RECURSIVE ancestors(id, user_id, source, parent_session_id, depth) AS (
                SELECT id, user_id, source, parent_session_id, 0
                  FROM sessions WHERE id = ?
                UNION ALL
                SELECT p.id, p.user_id, p.source, p.parent_session_id, ancestors.depth + 1
                  FROM sessions p
                  JOIN ancestors ON ancestors.parent_session_id = p.id
                 WHERE ancestors.depth < 20
            )
            SELECT user_id FROM ancestors
             WHERE user_id IS NOT NULL AND source = ?
             ORDER BY depth LIMIT 1
            """,
            (session_id, PARLEY_SOURCE),
        ).fetchone()
    return str(row[0]) if row and row[0] else None


# ── HTTP: POST /v1/background/stop ───────────────────────────────────


async def handle_stop(adapter, request):
    """``POST /v1/background/stop {"chat_id": "..."}`` — stop all
    background work in one chat. 404 when the chat has nothing running
    (or does not exist), 501 on a hermes without the registry."""
    from aiohttp import web
    from .parley_ids import _parse_gateway_id

    if not adapter._check_http_auth(request):
        return web.Response(status=401, text="invalid token")
    try:
        body = await request.json()
    except Exception:
        body = None
    raw = body.get("chat_id") if isinstance(body, dict) else None
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 256:
        return web.json_response({"ok": False, "error": "chat_id required"}, status=400)
    source, chat_id = _parse_gateway_id(raw.strip())
    if source not in (None, "parley") or not chat_id or ":" in chat_id:
        return web.json_response({"ok": False, "error": "not a Parley chat"}, status=400)
    monitor = getattr(adapter, "_background", None)
    if monitor is None:
        return web.json_response({"ok": False, "error": "unsupported"}, status=501)
    try:
        result = await asyncio.to_thread(monitor.stop_chat, chat_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[parley] background stop for %s failed: %s", chat_id, exc)
        return web.json_response({"ok": False, "error": "stop failed"}, status=500)
    status = 200 if result.get("ok") else (
        501 if result.get("error") == "unsupported" else
        404 if result.get("error") == "nothing_running" else
        503 if result.get("error") == "ownership_unverified" else 409)
    return web.json_response({**result, "chat_id": raw.strip()}, status=status)
