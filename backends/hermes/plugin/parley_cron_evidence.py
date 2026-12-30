"""Evidence for why a scheduled run failed — collected, stored, looked up.

``parley_cron_diagnosis`` decides; this module only gathers what it decides
from. Sources, in the order they are preferred:

1. **What Hermes records for the run** — the executions ledger keeps only
   the final error string (``RuntimeError: Connection error.``), the job
   record keeps the same plus a failure streak, and the run's output file
   only the traceback. None of them names the model, the provider or the
   fallback, so on their own they cannot explain the incident this module
   exists for.
2. **The plugin's own hooks, at the time it happens** (preferred whenever it
   is available): Hermes fires ``api_request_error`` for every failed model
   call and ``post_api_request`` for every successful one, both with
   ``platform``, ``session_id``, ``provider``, ``model``, ``base_url``,
   ``status_code`` and the classifier's ``reason`` (``model_entitlement``,
   ``auth``, ``rate_limit``, ``timeout`` …). For ``platform == "cron"`` the
   plugin stores a compact event in its own ``parley.db``
   (``cron_run_evidence``) tagged with the job and execution id from
   ``gateway.session_cron.current_execution()`` when that context is visible,
   always with the session id. Survives restarts; no log parsing.
3. **Hermes' own log file, read-only and bounded** — only for runs that
   predate the hooks (or ran while the plugin was not loaded). The file is
   ``<hermes home>/logs/agent.log`` (+ rotations); journald is not used (the
   Docker deployment has none). Reads go backwards from the end, stop at the
   run's start time, are capped in bytes, run on a worker thread, and the
   result is cached per run. Lines are matched to the run by its session id
   (Hermes derives it from the job and execution id; the log prefixes every
   agent line with it) and its time window.

Every source produces the same normalised event (see the diagnosis module).
"""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

_LINE_CHARS = 300

# ── classification shared by hooks and log lines ─────────────────────────

_ENTITLEMENT_MARKERS = ("not supported when using", "not entitled to")
_CONNECT_TYPES = {"apiconnectionerror", "apitimeouterror", "connecterror", "connecttimeout", "readtimeout",
                  "connectionerror", "timeouterror", "remoteprotocolerror"}
_AUTH_REASONS = {"auth", "auth_permanent"}
_RATE_REASONS = {"rate_limit", "billing", "upstream_rate_limit"}


def classify(*, reason: Optional[str] = None, error_type: Optional[str] = None,
             status: Optional[int] = None, message: Optional[str] = None) -> str:
    """Event kind for one failed model call (``refused`` / ``auth`` /
    ``rate_limit`` / ``connect`` / ``error``)."""
    msg = (message or "").lower()
    et = (error_type or "").lower()
    reason = (reason or "").lower()
    if reason == "model_entitlement" or any(m in msg for m in _ENTITLEMENT_MARKERS):
        return "refused"
    if reason in _AUTH_REASONS or status == 401 or et in ("authenticationerror",):
        return "auth"
    if reason in _RATE_REASONS or status in (402, 429) or et == "ratelimiterror":
        return "rate_limit"
    if et in _CONNECT_TYPES or reason == "timeout" or "connection error" in msg or "connection refused" in msg:
        return "connect"
    return "error"


def _clip(s: Any, n: int = _LINE_CHARS) -> str:
    s = " ".join(str(s or "").split())
    return s if len(s) <= n else s[: n - 1] + "…"


def event_from_hook(hook: str, kw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Normalise an ``api_request_error`` / ``post_api_request`` hook call."""
    provider = str(kw.get("provider") or "")
    model = str(kw.get("model") or "")
    base = {"ts": float(kw.get("ended_at") or kw.get("started_at") or time.time()),
            "session_id": str(kw.get("session_id") or ""), "provider": provider, "model": model,
            "base_url": str(kw.get("base_url") or "")}
    if hook == "post_api_request":
        return {**base, "kind": "answered", "status": None, "line": f"{model} via {provider} answered"}
    if hook != "api_request_error":
        return None
    err = kw.get("error") if isinstance(kw.get("error"), dict) else {}
    etype, msg = str(err.get("type") or ""), str(err.get("message") or "")
    status = kw.get("status_code") if isinstance(kw.get("status_code"), int) else None
    kind = classify(reason=kw.get("reason"), error_type=etype, status=status, message=msg)
    code = f" HTTP {status}" if status else ""
    return {**base, "kind": kind, "status": status,
            "line": _clip(f"{model} via {provider}:{code} {etype}: {msg}".replace(":  ", ": "))}


# ── log lines ────────────────────────────────────────────────────────────

_HEAD_RE = re.compile(
    r"^(?P<date>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:,(?P<ms>\d{1,6}))? (?P<level>[A-Z]+) "
    r"(?:\[(?P<sid>[^\]\s]+)\] )?(?P<logger>[\w.]+): (?P<msg>.*)$")
_ATTEMPT_RE = re.compile(
    r"^API call failed \((?P<attempt>[^)]*)\) error_type=(?P<et>\w+)(?P<ctx>.*?)(?: summary=(?P<summary>.*))?$")
_KV_RE = re.compile(r"\b(provider|base_url|model)=(\S+)")
_ENTITLED_RE = re.compile(r"not entitled to (?P<model>\S+) via (?P<provider>[^;\s]+)")
_FALLBACK_RE = re.compile(r"^Fallback to (?P<provider>[^/\s]+)/(?P<model>\S+?):\s")
_TURN_RE = re.compile(r"^conversation turn: session=\S+ model=(?P<model>\S+) provider=(?P<provider>\S+) "
                      r"platform=(?P<platform>\S+)")
_HTTP_RE = re.compile(r"\bHTTP (\d{3})\b")


def _log_ts(date: str, ms: Optional[str]) -> Optional[float]:
    # Python's logging writes local wall-clock time without a zone.
    try:
        t = datetime.strptime(date, "%Y-%m-%d %H:%M:%S").timestamp()
    except ValueError:
        return None
    if ms:
        t += int(ms) / (10 ** len(ms))
    return t


def parse_log_line(line: str) -> Optional[Dict[str, Any]]:
    """One Hermes log line → event (with ``platform`` for turn lines), or None."""
    m = _HEAD_RE.match(line.rstrip("\n"))
    if not m:
        return None
    lg, msg = m.group("logger"), m.group("msg")
    ts = _log_ts(m.group("date"), m.group("ms"))
    if ts is None:
        return None
    base = {"ts": ts, "session_id": m.group("sid") or "", "line": _clip(f"{m.group('date')} {lg}: {msg}")}
    if lg.endswith("turn_context"):
        t = _TURN_RE.match(msg)
        if t:
            return {**base, "kind": "turn", "provider": t.group("provider"), "model": t.group("model"),
                    "base_url": "", "status": None, "platform": t.group("platform")}
        return None
    if lg.endswith("fallback_cooldown"):
        e = _ENTITLED_RE.search(msg)
        if e:
            return {**base, "kind": "refused", "provider": e.group("provider"), "model": e.group("model"),
                    "base_url": "", "status": None}
        return None
    if lg.endswith("chat_completion_helpers"):
        f = _FALLBACK_RE.match(msg)
        if f:
            return {**base, "kind": "fallback", "provider": f.group("provider"), "model": f.group("model"),
                    "base_url": "", "status": None}
        return None
    if lg.endswith("conversation_loop"):
        a = _ATTEMPT_RE.match(msg)
        if not a:
            return None
        kv = dict(_KV_RE.findall(a.group("ctx") or ""))
        summary = a.group("summary") or ""
        http = _HTTP_RE.search(summary)
        status = int(http.group(1)) if http else None
        kind = classify(error_type=a.group("et"), status=status, message=summary)
        return {**base, "kind": kind, "provider": kv.get("provider", ""), "model": kv.get("model", ""),
                "base_url": kv.get("base_url", ""), "status": status}
    return None


def _log_files(home: Path) -> List[Path]:
    logs = home / "logs"
    out = [logs / "agent.log"] + [logs / f"agent.log.{i}" for i in range(1, 6)]
    return [p for p in out if p.is_file()]


def _line_ts(text: str) -> Optional[float]:
    m = _HEAD_RE.match(text)
    return _log_ts(m.group("date"), m.group("ms")) if m else None


def _first_ts_after(fh, offset: int, scan: int = 64 * 1024) -> Optional[float]:
    """Timestamp of the first stamped line at/after ``offset`` (within ``scan`` bytes)."""
    fh.seek(offset)
    if offset:
        fh.readline()  # finish the partial line we landed in
    read = 0
    while read < scan:
        raw = fh.readline()
        if not raw:
            return None
        read += len(raw)
        ts = _line_ts(raw.decode("utf-8", "replace"))
        if ts is not None:
            return ts
    return None


def read_log_window(start: float, end: float, *, home: Optional[Path] = None,
                    max_bytes: int = 4 * 1024 * 1024) -> List[str]:
    """Hermes log lines stamped within [start, end].

    Bounded by construction: a rotation whose last write is before
    ``start`` (and every older one) is skipped, as is one whose first line
    is after ``end``; inside a file the start offset is found by bisecting
    on line timestamps, then lines are read forward until one is past
    ``end`` or ``max_bytes`` were read. Never reads a whole history."""
    home = home or hermes_home()
    chunks: List[List[str]] = []
    budget = max_bytes
    for path in _log_files(home):
        try:
            st = path.stat()
            if st.st_mtime < start:
                break  # this rotation (and every older one) ends before the window
            with open(path, "rb") as fh:
                first = _first_ts_after(fh, 0)
                if first is not None and first > end:
                    continue  # window is older than this file — look at the previous rotation
                lo, hi = 0, st.st_size
                while hi - lo > 64 * 1024:
                    mid = (lo + hi) // 2
                    ts = _first_ts_after(fh, mid)
                    if ts is None or ts >= start:
                        hi = mid
                    else:
                        lo = mid
                fh.seek(lo)
                if lo:
                    fh.readline()
                got: List[str] = []
                while budget > 0:
                    raw = fh.readline()
                    if not raw:
                        break
                    budget -= len(raw)
                    text = raw.decode("utf-8", "replace").rstrip("\n")
                    ts = _line_ts(text)
                    if ts is None or ts < start:
                        continue
                    if ts > end:
                        break
                    got.append(text)
                chunks.append(got)
                if first is not None and first <= start:
                    break  # this file covers the window's start; older rotations cannot add anything
        except OSError:
            logger.debug("[parley] cron evidence: cannot read %s", path, exc_info=True)
            continue
    out: List[str] = []
    for got in reversed(chunks):
        out.extend(got)
    return out


def hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes").expanduser()


# ── which session is this run? ───────────────────────────────────────────

def expected_session_id(job_id: str, execution_id: str) -> Optional[str]:
    """The session id Hermes gives a cron run (``local-<sha256>`` of the
    profile, the cron principal and ``cron:<job>:<execution>``), or None
    when this Hermes does not run cron through a session authority."""
    try:
        from gateway.session_cron import owner_for_home
        from persistence.authority.bindings import cron_request_id, local_session_id
        from persistence.authority.vocabulary import CRON_PRINCIPAL_ID
        owner = owner_for_home(hermes_home())
        if not owner:
            return None
        profile_id = getattr(owner[0], "profile_id", None)
        if not profile_id:
            return None
        return str(local_session_id(profile_id, CRON_PRINCIPAL_ID, cron_request_id(job_id, execution_id)))
    except Exception:
        return None


def _current_execution() -> Tuple[Optional[str], Optional[str]]:
    try:
        from gateway.session_cron import current_execution
        cur = current_execution()
        if cur and len(cur) >= 4:
            return (str(cur[2]) if cur[2] else None, str(cur[3]) if cur[3] else None)
    except Exception:
        pass
    return None, None


# ── the store ────────────────────────────────────────────────────────────

# Table: parley_db.SCHEMA ``cron_run_evidence`` (one row per event).

_RETENTION_S = 30 * 86400
_COLS = ("execution_id", "job_id", "session_id", "ts", "kind", "provider", "model", "base_url", "status", "line")


class EvidenceStore:
    """Hook-captured events: in memory (bounded) and, once a ParleyDB is
    attached, in ``parley.db`` so a restart keeps them."""

    def __init__(self, max_sessions: int = 300, max_events: int = 60):
        self._lock = threading.Lock()
        self._sessions: "OrderedDict[str, List[Dict[str, Any]]]" = OrderedDict()
        self._exec_of: Dict[str, Tuple[Optional[str], Optional[str]]] = {}
        self._answered_seen: set = set()
        self._refusals: Dict[Tuple[str, str], Dict[str, Any]] = {}
        self._answered_at: Dict[Tuple[str, str], float] = {}
        self._max_sessions, self._max_events = max_sessions, max_events
        self._db = None
        self._writes = 0

    def attach_db(self, db: Any) -> None:
        """Persist from now on (the table is part of parley_db's schema)."""
        self._db = db

    def record(self, ev: Dict[str, Any], *, job_id: Optional[str] = None,
               execution_id: Optional[str] = None) -> None:
        sid = str(ev.get("session_id") or "")
        if not sid:
            return
        route = (str(ev.get("provider") or "").lower(), str(ev.get("model") or ""))
        with self._lock:
            if ev.get("kind") == "answered":
                self._answered_at[route] = float(ev.get("ts") or time.time())
                key = (sid, route)
                if key in self._answered_seen:
                    return  # one "answered" per route per run is all a diagnosis needs
                self._answered_seen.add(key)
                if len(self._answered_seen) > 5000:
                    self._answered_seen.clear()
            if ev.get("kind") == "refused":
                self._refusals[route] = dict(ev)
            if job_id or execution_id:
                self._exec_of[sid] = (job_id, execution_id)
            job_id, execution_id = self._exec_of.get(sid, (job_id, execution_id))
            evs = self._sessions.setdefault(sid, [])
            self._sessions.move_to_end(sid)
            if len(evs) < self._max_events:
                evs.append({**ev, "job_id": job_id, "execution_id": execution_id})
            while len(self._sessions) > self._max_sessions:
                old, _ = self._sessions.popitem(last=False)
                self._exec_of.pop(old, None)
            db = self._db
        if db is not None:
            try:
                db.exec(f"INSERT INTO cron_run_evidence ({','.join(_COLS)}) VALUES ({','.join('?' * len(_COLS))})",
                        (execution_id, job_id, sid, float(ev.get("ts") or time.time()), ev.get("kind"),
                         ev.get("provider"), ev.get("model"), ev.get("base_url"), ev.get("status"), ev.get("line")))
                self._writes += 1
                if self._writes % 200 == 1:
                    db.exec("DELETE FROM cron_run_evidence WHERE ts < ?", (time.time() - _RETENTION_S,))
            except Exception:
                logger.debug("[parley] cron evidence write failed", exc_info=True)

    def _from_db(self, where: str, arg: str) -> List[Dict[str, Any]]:
        if self._db is None:
            return []
        try:
            rows = self._db.fetchall(
                f"SELECT {','.join(_COLS)} FROM cron_run_evidence WHERE {where} = ? ORDER BY ts, id LIMIT 200", (arg,))
        except Exception:
            return []
        return [dict(zip(_COLS, tuple(r))) for r in rows]

    def for_execution(self, execution_id: str) -> List[Dict[str, Any]]:
        if not execution_id:
            return []
        with self._lock:
            mem = [e for evs in self._sessions.values() for e in evs if e.get("execution_id") == execution_id]
        return mem or self._from_db("execution_id", execution_id)

    def for_session(self, session_id: str) -> List[Dict[str, Any]]:
        if not session_id:
            return []
        with self._lock:
            mem = list(self._sessions.get(session_id) or [])
        return mem or self._from_db("session_id", session_id)

    def refusals_for(self, route: Tuple[str, str], before: float) -> List[Dict[str, Any]]:
        """Refusals of ``route`` seen before ``before`` with no success on
        that route since — i.e. still believed to hold at that time."""
        key = ((route[0] or "").lower(), route[1] or "")
        with self._lock:
            ref = self._refusals.get(key)
            ok_at = self._answered_at.get(key, 0.0)
        if ref is None and self._db is not None:
            try:
                row = self._db.fetchone(
                    f"SELECT {','.join(_COLS)} FROM cron_run_evidence WHERE kind='refused' AND lower(provider)=? "
                    "AND model=? AND ts <= ? ORDER BY ts DESC LIMIT 1", (key[0], key[1], before))
                ref = dict(zip(_COLS, tuple(row))) if row else None
            except Exception:
                ref = None
        if not ref or float(ref.get("ts") or 0) > before or ok_at > float(ref.get("ts") or 0):
            return []
        return [ref]


STORE = EvidenceStore()


def on_api_request_error(**kw: Any) -> None:
    """Hermes hook ``api_request_error`` — cron runs only. Never raises."""
    try:
        if str(kw.get("platform") or "") != "cron":
            return
        ev = event_from_hook("api_request_error", kw)
        if ev:
            job_id, execution_id = _current_execution()
            STORE.record(ev, job_id=job_id, execution_id=execution_id)
    except Exception:
        logger.debug("[parley] api_request_error hook failed", exc_info=True)


def on_post_api_request(**kw: Any) -> None:
    """Hermes hook ``post_api_request`` — which model actually answered a cron run."""
    try:
        if str(kw.get("platform") or "") != "cron":
            return
        ev = event_from_hook("post_api_request", kw)
        if ev:
            job_id, execution_id = _current_execution()
            STORE.record(ev, job_id=job_id, execution_id=execution_id)
    except Exception:
        logger.debug("[parley] post_api_request hook failed", exc_info=True)


def register_hooks(ctx: Any) -> None:
    for name, fn in (("api_request_error", on_api_request_error), ("post_api_request", on_post_api_request)):
        try:
            ctx.register_hook(name, fn)
        except Exception:
            logger.debug("[parley] %s hook unavailable", name, exc_info=True)


# ── lookup for one run ───────────────────────────────────────────────────

_WINDOW_SLACK_S = 2.0
_cache_lock = threading.Lock()
_cache: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_CACHE_MAX = 500


def _iso_ts(value: Any) -> Optional[float]:
    if not value or not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        from datetime import timezone
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _from_log(execution: Dict[str, Any], session_id: Optional[str]) -> Dict[str, List[Dict[str, Any]]]:
    """Session id → events from the log within the run's window. With a
    known session id only that session is returned; otherwise every cron
    session active in the window (the caller decides whether they agree)."""
    start = _iso_ts(execution.get("started_at") or execution.get("claimed_at"))
    end = _iso_ts(execution.get("finished_at"))
    if start is None or end is None:
        return {}
    lines = read_log_window(start - _WINDOW_SLACK_S, end + _WINDOW_SLACK_S)
    by_sid: Dict[str, List[Dict[str, Any]]] = {}
    platforms: Dict[str, str] = {}
    for line in lines:
        ev = parse_log_line(line)
        if not ev or not ev.get("session_id"):
            continue
        sid = ev["session_id"]
        if session_id and sid != session_id:
            continue
        if ev.get("kind") == "turn":
            platforms.setdefault(sid, str(ev.pop("platform", "") or ""))
        by_sid.setdefault(sid, []).append(ev)
    if session_id:
        return {session_id: by_sid.get(session_id, [])} if by_sid.get(session_id) else {}
    # Without the session id, keep only sessions the log says are cron runs.
    return {sid: evs for sid, evs in by_sid.items() if platforms.get(sid) == "cron"}


def evidence_for_run(execution: Dict[str, Any], *, allow_log: bool = True) -> Dict[str, Any]:
    """{"source": "hook"|"log"|None, "sessions": {sid: [events]}} for one run.

    Terminal runs are cached (their evidence no longer changes); the log is
    consulted only when ``allow_log`` and the hooks have nothing."""
    eid = str(execution.get("id") or "")
    job_id = str(execution.get("job_id") or "")
    terminal = str(execution.get("status") or "") in ("completed", "failed", "unknown")
    if terminal:
        with _cache_lock:
            hit = _cache.get(eid)
        if hit is not None and (hit["source"] or not allow_log or hit.get("log_checked")):
            return hit
    out: Dict[str, Any] = {"source": None, "sessions": {}}
    evs = STORE.for_execution(eid)
    sid = None
    if evs:
        out = {"source": "hook", "sessions": {str(evs[0].get("session_id") or ""): evs}}
    else:
        sid = expected_session_id(job_id, eid) if job_id and eid else None
        evs = STORE.for_session(sid) if sid else []
        if evs:
            out = {"source": "hook", "sessions": {sid: evs}}
    if out["source"] is None and allow_log and terminal:
        try:
            sessions = _from_log(execution, sid)
        except Exception:
            logger.debug("[parley] cron evidence: log read failed", exc_info=True)
            sessions = {}
        out = {"source": "log" if sessions else None, "sessions": sessions, "log_checked": True}
    if terminal:
        with _cache_lock:
            _cache[eid] = out
            _cache.move_to_end(eid)
            while len(_cache) > _CACHE_MAX:
                _cache.popitem(last=False)
    return out


def clear_cache() -> None:
    with _cache_lock:
        _cache.clear()
