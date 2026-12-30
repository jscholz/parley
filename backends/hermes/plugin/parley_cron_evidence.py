"""Evidence for why a scheduled run failed — captured at the time, per run.

``parley_cron_diagnosis`` decides; this module only records what it decides
from.

Why a hook: what Hermes keeps for a run (the executions ledger, the job's
``last_error``, the run's output file) holds only the final error string —
``RuntimeError: Connection error.`` — never the model, the provider or the
fallback. Hermes fires ``api_request_error`` for every failed model call, with
``platform``, ``session_id``, ``provider``, ``model``, ``base_url``,
``status_code``, the classifier's ``reason`` and the error. For cron runs the
plugin keeps a closed set of fields from it in its own ``parley.db``
(``cron_run_evidence``):

    provider, model, route host (scheme://host[:port]), status code,
    Hermes' reason code, kind (refused|auth|rate_limit|connect|error), time,
    plus the run's execution/job/session ids.

Nothing from the error body, the URL's path/query/userinfo, headers, prompt
or response is stored, logged or returned; the error text is read in memory
only to tell "refused for this account" / "connection error" apart.

Attribution: the hook runs in the cron run's context, so
``gateway.session_cron.current_execution()`` names the job and execution; the
session id (``local-<sha256>`` of the profile, the cron principal and
``cron:<job>:<execution>``) is the second key. A run's evidence is only ever
what was recorded for THAT run — no memory across runs, no time-window
guessing, no log parsing. Runs from before the hook existed keep their raw
error.

Hot path: non-cron calls return on the first statement (a dict lookup and a
string compare). Only ``api_request_error`` is used — never
``post_api_request``, which would make Hermes serialise every response of
every chat.
"""
from __future__ import annotations

import logging
import threading
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

_ENTITLEMENT_MARKERS = ("not supported when using", "not entitled to")
_CONNECT_TYPES = {"apiconnectionerror", "apitimeouterror", "connecterror", "connecttimeout", "readtimeout",
                  "connectionerror", "timeouterror", "remoteprotocolerror"}
_AUTH_REASONS = {"auth", "auth_permanent"}
_RATE_REASONS = {"rate_limit", "billing", "upstream_rate_limit"}
_REASON_RE_SAFE = frozenset("abcdefghijklmnopqrstuvwxyz_0123456789")

MAX_EVENTS_PER_RUN = 40
MAX_ROWS = 20_000
RETENTION_S = 30 * 86400


def classify(*, reason: Optional[str] = None, error_type: Optional[str] = None,
             status: Optional[int] = None, message: Optional[str] = None) -> str:
    """Event kind for one failed model call."""
    msg = (message or "").lower()
    et = (error_type or "").lower()
    reason = (reason or "").lower()
    if reason == "model_entitlement" or any(m in msg for m in _ENTITLEMENT_MARKERS):
        return "refused"
    if reason in _AUTH_REASONS or status == 401 or et == "authenticationerror":
        return "auth"
    if reason in _RATE_REASONS or status in (402, 429) or et == "ratelimiterror":
        return "rate_limit"
    if et in _CONNECT_TYPES or reason == "timeout" or "connection error" in msg or "connection refused" in msg:
        return "connect"
    return "error"


_HOST_MAX = 160


def route_host(base_url: Any) -> str:
    """``http(s)://host[:port]`` — no userinfo, path, query or fragment; any
    other scheme, or anything non-printable or overlong, gives ""."""
    try:
        raw = str(base_url or "")
        if not raw.isprintable():
            return ""
        parts = urlsplit(raw)
        scheme = (parts.scheme or "").lower()
        host = parts.hostname or ""
        if scheme not in ("http", "https") or not host:
            return ""
        if ":" in host:
            host = f"[{host}]"
        port = f":{parts.port}" if parts.port else ""
        out = f"{scheme}://{host}{port}"
        return out if len(out) <= _HOST_MAX else ""
    except ValueError:
        return ""


def _short(value: Any, n: int = 120) -> str:
    s = "".join(ch for ch in str(value or "") if ch.isprintable()).strip()
    return s[:n]


def event_from_hook(kw: Dict[str, Any]) -> Dict[str, Any]:
    """The closed set of fields kept from one ``api_request_error`` call."""
    err = kw.get("error") if isinstance(kw.get("error"), dict) else {}
    sc = kw.get("status_code")
    status = sc if isinstance(sc, int) and not isinstance(sc, bool) else None
    reason = str(kw.get("reason") or "").lower()
    return {
        "ts": float(kw.get("ended_at") or time.time()),
        "session_id": _short(kw.get("session_id"), 160),
        "kind": classify(reason=reason, error_type=str(err.get("type") or ""), status=status,
                         message=str(err.get("message") or "")),
        "provider": _short(kw.get("provider")),
        "model": _short(kw.get("model")),
        "host": route_host(kw.get("base_url")),
        "status": status,
        "reason": reason if reason and set(reason) <= _REASON_RE_SAFE and len(reason) <= 48 else "",
    }


# ── which run is this? ───────────────────────────────────────────────────

def hermes_home():
    from pathlib import Path
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        import os
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes").expanduser()


def expected_session_id(job_id: str, execution_id: str) -> Optional[str]:
    """The session id Hermes gives a cron run, or None when this Hermes does
    not run cron through an in-process session authority."""
    try:
        from gateway.session_cron import owner_for_home
        from persistence.authority.bindings import cron_request_id, local_session_id
        from persistence.authority.vocabulary import CRON_PRINCIPAL_ID
        owner = owner_for_home(hermes_home())
        profile_id = getattr(owner[0], "profile_id", None) if owner else None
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

_COLS = ("execution_id", "job_id", "session_id", "ts", "kind", "provider", "model", "host", "status", "reason")
_EVENT_KEYS = ("ts", "kind", "provider", "model", "host", "status", "reason")


class EvidenceStore:
    """Per-run events in ``parley.db`` (a small in-memory list until a
    database is attached).

    Each run keeps its LAST ``MAX_EVENTS_PER_RUN`` events (the end of a run
    is what explains it) plus its first refusal (what explains a fallback
    run): past the cap, each insert drops that run's oldest other row — one
    indexed delete. Retention and the overall row cap are ``prune()``, which
    the adapter runs on a timer off the hook path (never inside a hook)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counts: Dict[str, int] = {}
        self._mem: List[Dict[str, Any]] = []
        self._db = None

    def attach_db(self, db: Any) -> None:
        with self._lock:
            self._db = db
            self._counts.clear()

    def record(self, ev: Dict[str, Any], *, job_id: Optional[str], execution_id: Optional[str]) -> None:
        sid = ev.get("session_id") or ""
        key = execution_id or sid
        if not key:
            return
        col = "execution_id" if execution_id else "session_id"
        row = {**{k: ev.get(k) for k in _EVENT_KEYS}, "session_id": sid, "job_id": job_id, "execution_id": execution_id}
        with self._lock:
            n = self._counts.get(key, 0) + 1
            self._counts[key] = n
            if len(self._counts) > 2000:
                self._counts.clear()
            db = self._db
            if db is None:
                self._mem.append(row)
                mine = [r for r in self._mem if r.get(col) == key]
                if len(mine) > MAX_EVENTS_PER_RUN:
                    first_ref = next((r for r in mine if r.get("kind") == "refused"), None)
                    drop = next(r for r in mine if r is not first_ref)
                    self._mem.remove(drop)
                del self._mem[:-2000]
                return
        try:
            db.exec(f"INSERT INTO cron_run_evidence ({','.join(_COLS)}) VALUES ({','.join('?' * len(_COLS))})",
                    tuple(row[c] for c in _COLS))
            if n > MAX_EVENTS_PER_RUN:
                db.exec(f"DELETE FROM cron_run_evidence WHERE id = (SELECT id FROM cron_run_evidence WHERE {col} = ? "
                        f"AND id IS NOT (SELECT MIN(id) FROM cron_run_evidence WHERE {col} = ? AND kind = 'refused') "
                        f"ORDER BY id LIMIT 1)", (key, key))
        except Exception:
            logger.debug("[parley] cron evidence write failed")

    def prune(self) -> None:
        """Retention (30 days) and the overall row cap. Not for hook threads."""
        with self._lock:
            db = self._db
        if db is None:
            return
        try:
            db.exec("DELETE FROM cron_run_evidence WHERE ts < ?", (time.time() - RETENTION_S,))
            top = db.fetchone("SELECT MAX(id) FROM cron_run_evidence")
            if top and top[0] and top[0] > MAX_ROWS:
                db.exec("DELETE FROM cron_run_evidence WHERE id <= ?", (int(top[0]) - MAX_ROWS,))
        except Exception:
            logger.debug("[parley] cron evidence prune failed")

    def for_run(self, execution_id: str, session_id: Optional[str]) -> List[Dict[str, Any]]:
        """Events recorded for this run (by execution id, else its session id)."""
        with self._lock:
            db = self._db
            mem = [r for r in self._mem if (execution_id and r.get("execution_id") == execution_id)
                   or (session_id and r.get("session_id") == session_id)]
        if db is None:
            return mem
        rows: List[Any] = []
        try:
            if execution_id:
                rows = db.fetchall(f"SELECT {','.join(_COLS)} FROM cron_run_evidence WHERE execution_id = ? "
                                   f"ORDER BY ts, id", (execution_id,))
            if not rows and session_id:
                rows = db.fetchall(f"SELECT {','.join(_COLS)} FROM cron_run_evidence WHERE session_id = ? "
                                   f"ORDER BY ts, id", (session_id,))
        except Exception:
            return mem
        return [dict(zip(_COLS, tuple(r))) for r in rows] or mem


async def prune_loop(interval_s: float = 3600.0) -> None:
    """Hourly ``STORE.prune()`` on a worker thread (the adapter starts it)."""
    import asyncio
    while True:
        await asyncio.to_thread(STORE.prune)
        await asyncio.sleep(interval_s)


STORE = EvidenceStore()


def on_api_request_error(**kw: Any) -> None:
    """Hermes hook ``api_request_error``. Non-cron calls return at once."""
    if kw.get("platform") != "cron":
        return
    try:
        job_id, execution_id = _current_execution()
        STORE.record(event_from_hook(kw), job_id=job_id, execution_id=execution_id)
    except Exception:
        logger.debug("[parley] api_request_error hook failed")


def register_hooks(ctx: Any) -> None:
    try:
        ctx.register_hook("api_request_error", on_api_request_error)
    except Exception:
        logger.debug("[parley] api_request_error hook unavailable")


def evidence_for_run(execution: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The events recorded for exactly this run, oldest first ([] = none)."""
    eid = str(execution.get("id") or "")
    job_id = str(execution.get("job_id") or "")
    sid = expected_session_id(job_id, eid) if job_id and eid else None
    return STORE.for_run(eid, sid)
