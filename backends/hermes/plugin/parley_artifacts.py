"""Inline artifact cards — a durable transcript row for every document
shown in a chat and every meeting recorded in it (2026-12-14).

Spec for client authors: ``docs/ARTIFACTS.md``. In short:

  * the CARD is a ``msg_links`` row: id ``art_<hex>``, role
    ``notification``, kind ``artifact``, status ``final``, never linked
    to a state.db row. Its content is fallback text for a client that
    does not know cards. Role ``notification`` is what keeps it out of
    the link passes, the orphan drop, the turn linker and the unread
    count (those look at ``user`` / ``assistant`` / ``tool`` rows only).
  * the structured part lives in the ``artifacts`` table, keyed by the
    same id, and the items read attaches it as ``artifact``.

The proxy is the only writer (``proxy/parley/artifacts.ts``): it sees
every ``doc_show`` — the display_doc tool's, the Claude Code doc shim's
and the meeting pipeline's — where this plugin sees only its own. This
module never touches hermes' state.db, and nothing here emits an
envelope: a card must never ride a ``notification`` envelope (that
would persist an assistant row, write state.db and push).

Create or reuse ("middle path"), for a document shown in a chat:

  * the chat already has a card for that document and the user has not
    said anything since that card → the same card is updated in place;
  * otherwise a new card is created at the moment of showing, and the
    earlier one stays where it was.

"The user has said something since" = a ``msg_links`` row of role
``user`` in that chat with a later ``created_at``. Every user message
reaches the agent through ``POST /v1/responses`` (typed on any client,
dictated, a voice turn from the audio bridge, the meeting pipeline's own
ingest turn), and that handler records the ``user_message`` envelope
before the turn is dispatched; user rows that arrived some other way are
imported by reconcile with the time hermes gave them.

A meeting has exactly one card, created when the recording starts and
keyed by ``capture_id``; every later showing of its transcript updates
that card whatever the user has said in between.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import time
from typing import Any, Dict, Iterable, List, Optional

from . import parley_state as state

logger = logging.getLogger(__name__)

ARTIFACT_ROLE = "notification"
ARTIFACT_KIND = "artifact"
ARTIFACT_ID_RE = re.compile(r"^art_[0-9a-f]{12,64}$")
_LIVE_SUFFIX = " (live)"
_MAX_TITLE = 300
_MAX_PATH = 1000

# A card created "now" is placed after everything the chat already holds
# (see _placed_at). Older than this it is a backfill and keeps its time.
_LIVE_PLACEMENT_WINDOW_S = 120.0
_PLACEMENT_EPSILON_S = 0.001

_COLUMNS = (
    "id, chat_id, doc_id, title, format, path, source, capture_id, live, "
    "created_at, updated_at, shown_at, removed_at, meta"
)


def mint_artifact_id() -> str:
    return f"art_{secrets.token_hex(8)}"


def _text(value: Any, limit: int) -> Optional[str]:
    if not isinstance(value, str):
        return None
    value = " ".join(value.split())
    return value[:limit] if value else None


def split_live_title(title: Any, live: Any = None, *, is_capture: bool = False) -> tuple:
    """``(title, live)``. The meeting pipeline marks a transcript that is
    still being written by ending its title "(live)"; the card keeps the
    plain title and carries the state as ``live`` instead."""
    clean = _text(title, _MAX_TITLE) or "Document"
    suffixed = clean.endswith(_LIVE_SUFFIX.strip()) and clean != _LIVE_SUFFIX.strip()
    if suffixed and is_capture:
        clean = clean[: -len(_LIVE_SUFFIX.strip())].rstrip() or "Document"
    if isinstance(live, bool):
        return clean, live
    return clean, bool(suffixed and is_capture)


def fallback_content(title: str, *, is_capture: bool) -> str:
    """What a client that does not know cards shows: one plain line. No
    link — there is no URL a browser could open for a document."""
    escaped = re.sub(r"([\\*_`\[\]<>])", r"\\\1", title)
    return f"{'🎙️' if is_capture else '📄'} **{escaped}**"


def _row(db, where: str, params: tuple):
    return db.fetchone(f"SELECT {_COLUMNS} FROM artifacts WHERE {where}", params)


def _public(row) -> Dict[str, Any]:
    """The ``artifact`` object of the messages API."""
    out: Dict[str, Any] = {
        "doc_id": row["doc_id"],
        "title": row["title"],
        "format": row["format"] or "text",
    }
    if row["path"]:
        out["path"] = row["path"]
    if row["source"]:
        out["source"] = row["source"]
    if row["capture_id"]:
        out["capture_id"] = row["capture_id"]
        out["live"] = bool(row["live"])
        out.update(_meta(row))
    return out


def _meta(row) -> Dict[str, Any]:
    """A live call's card facts (``capture_kind``, ``duration_ms``,
    ``video``) — absent for meetings."""
    raw = row["meta"] if "meta" in row.keys() else None
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return clean_meta(data) if isinstance(data, dict) else {}


def clean_meta(data: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if data.get("capture_kind") == "live-call":
        out["capture_kind"] = "live-call"
        dur = data.get("duration_ms")
        if isinstance(dur, (int, float)) and not isinstance(dur, bool) and dur >= 0:
            out["duration_ms"] = int(dur)
        if isinstance(data.get("video"), bool):
            out["video"] = data["video"]
    return out


def _placed_at(db, chat_id: str, shown_at: Optional[float], now: float,
               *, anchor: bool = True) -> float:
    """Where a new card sits in the chat's timeline.

    The moment of showing, with two corrections. A time in the future
    (another host's clock) is pulled back to now, or the card would stay
    ahead of messages that really come later. And a card created live
    never sorts before a row the chat already holds: the showing is an
    effect of the turn in progress, so it goes after the user message and
    the tool call that caused it even when the clock that stamped it runs
    a little behind this one. A backfilled card (shown long ago) keeps
    its own time, and so does a meeting's (``anchor=False``): it marks
    when the recording began, which nothing in the chat caused.
    """
    at = float(shown_at) if isinstance(shown_at, (int, float)) and shown_at > 0 else now
    at = min(at, now)
    if not anchor or now - at > _LIVE_PLACEMENT_WINDOW_S:
        return at
    latest = db.fetchone(
        "SELECT MAX(created_at) AS t FROM msg_links WHERE chat_id = ? AND created_at <= ?",
        (chat_id, now + _PLACEMENT_EPSILON_S),
    )
    newest = latest["t"] if latest is not None else None
    if newest is not None and float(newest) >= at:
        return float(newest) + _PLACEMENT_EPSILON_S
    return at


def user_spoke_since(db, chat_id: str, since: float) -> bool:
    row = db.fetchone(
        "SELECT 1 AS hit FROM msg_links "
        "WHERE chat_id = ? AND role = 'user' AND created_at > ? LIMIT 1",
        (chat_id, since),
    )
    return row is not None


def _write_transcript_row(db, artifact_id: str, chat_id: str, title: str,
                          *, is_capture: bool, created_at: float) -> None:
    state.upsert_msg_link(
        db, id=artifact_id, chat_id=chat_id, role=ARTIFACT_ROLE,
        content=fallback_content(title, is_capture=is_capture),
        status="final", kind=ARTIFACT_KIND, created_at=created_at,
    )


def _create(db, *, chat_id: str, doc_id: str, title: str, fmt: str, path: Optional[str],
            source: Optional[str], capture_id: Optional[str], live: bool,
            shown_at: Optional[float], now: float) -> str:
    artifact_id = mint_artifact_id()
    created_at = _placed_at(db, chat_id, shown_at, now, anchor=not capture_id)
    db.exec(
        "INSERT INTO artifacts (id, chat_id, doc_id, title, format, path, source, "
        "                       capture_id, live, created_at, updated_at, shown_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (artifact_id, chat_id, doc_id, title, fmt, path, source, capture_id,
         1 if live else 0, created_at, now, _shown(shown_at, now)),
    )
    _write_transcript_row(db, artifact_id, chat_id, title,
                          is_capture=bool(capture_id), created_at=created_at)
    return artifact_id


def _shown(shown_at: Optional[float], now: float) -> float:
    return min(float(shown_at), now) if isinstance(shown_at, (int, float)) and shown_at > 0 else now


def _is_replay(row, shown_at: Optional[float]) -> bool:
    """True when this showing is one the card already took in, or an
    older one arriving late."""
    if shown_at is None or row["shown_at"] is None:
        return False
    return float(shown_at) <= float(row["shown_at"])


def _update(db, row, *, chat_id: str, doc_id: str, title: str, fmt: str,
            path: Optional[str], live: bool, now: float,
            shown: Optional[float] = None) -> str:
    """Refresh a card in place. Returns ``unchanged`` / ``updated`` /
    ``moved``. Never moves the card in time. ``shown`` is set for a
    showing (not for a meeting's lifecycle step, which is not one)."""
    if shown is not None:
        db.exec("UPDATE artifacts SET shown_at = ? WHERE id = ?", (shown, row["id"]))
    moved = row["chat_id"] != chat_id
    same = (
        not moved and row["doc_id"] == doc_id and row["title"] == title
        and (row["format"] or "text") == fmt and (row["path"] or None) == path
        and bool(row["live"]) == live
    )
    if same:
        return "unchanged"
    db.exec(
        "UPDATE artifacts SET chat_id = ?, doc_id = ?, title = ?, format = ?, "
        "path = ?, live = ?, updated_at = ? WHERE id = ?",
        (chat_id, doc_id, title, fmt, path, 1 if live else 0, now, row["id"]),
    )
    if row["removed_at"] is None:
        if moved:
            db.exec("UPDATE msg_links SET chat_id = ? WHERE id = ?", (chat_id, row["id"]))
        _write_transcript_row(db, row["id"], chat_id, title,
                              is_capture=bool(row["capture_id"]),
                              created_at=float(row["created_at"]))
    return "moved" if moved else "updated"


def record_shown(db, *, chat_id: str, doc_id: str, title: Any, fmt: Any = None,
                 path: Any = None, source: Any = None, capture_id: Any = None,
                 live: Any = None, shown_at: Optional[float] = None,
                 started_at: Optional[float] = None,
                 now: Optional[float] = None) -> Dict[str, Any]:
    """A document was shown in ``chat_id``. Creates the card or updates
    the one it belongs to (module docstring). Times are epoch seconds.

    Returns ``{artifact_id, created, cause, chat_id}``; ``artifact_id``
    is None when the document belongs to a meeting whose card is
    withdrawn (a discarded capture must not get its card back from a
    late transcript push)."""
    now = time.time() if now is None else now
    capture_id = _text(capture_id, 128)
    source = _text(source, 64)
    is_capture = bool(capture_id)
    title, live = split_live_title(title, live, is_capture=is_capture)
    fmt = _text(fmt, 32) or "text"
    path = _text(path, _MAX_PATH)

    if is_capture:
        row = _row(db, "capture_id = ?", (capture_id,))
        if row is None:
            if not live:
                # A finished meeting without a card started before cards
                # existed. A push of its transcript (a rename, a storage
                # sweep) must not hand out cards by the dozen; that is
                # what an explicit backfill is for.
                return {"artifact_id": None, "created": False, "cause": "none", "chat_id": chat_id}
            # Still recording and no card: the plugin was down when the
            # recording began. The card belongs at the start of the meeting.
            artifact_id = _create(
                db, chat_id=chat_id, doc_id=doc_id, title=title, fmt=fmt, path=path,
                source=source or "capture", capture_id=capture_id, live=live,
                shown_at=started_at or shown_at, now=now,
            )
            return {"artifact_id": artifact_id, "created": True, "cause": "created", "chat_id": chat_id}
        if row["removed_at"] is not None:
            return {"artifact_id": None, "created": False, "cause": "removed", "chat_id": row["chat_id"]}
        if _is_replay(row, shown_at):
            return {"artifact_id": row["id"], "created": False, "cause": "unchanged", "chat_id": row["chat_id"]}
        cause = _update(db, row, chat_id=chat_id, doc_id=doc_id, title=title, fmt=fmt,
                        path=path, live=live, now=now, shown=_shown(shown_at, now))
        out = {"artifact_id": row["id"], "created": False, "cause": cause, "chat_id": chat_id}
        if cause == "moved":
            out["previous_chat_id"] = row["chat_id"]
        return out

    row = _row(
        db,
        "chat_id = ? AND doc_id = ? AND capture_id IS NULL AND removed_at IS NULL "
        "ORDER BY created_at DESC LIMIT 1",
        (chat_id, doc_id),
    )
    if row is not None and _is_replay(row, shown_at):
        return {"artifact_id": row["id"], "created": False, "cause": "unchanged", "chat_id": chat_id}
    if row is not None and not user_spoke_since(db, chat_id, float(row["created_at"])):
        cause = _update(db, row, chat_id=chat_id, doc_id=doc_id, title=title, fmt=fmt,
                        path=path, live=False, now=now, shown=_shown(shown_at, now))
        return {"artifact_id": row["id"], "created": False, "cause": cause, "chat_id": chat_id}
    artifact_id = _create(
        db, chat_id=chat_id, doc_id=doc_id, title=title, fmt=fmt, path=path,
        source=source, capture_id=None, live=False, shown_at=shown_at, now=now,
    )
    return {"artifact_id": artifact_id, "created": True, "cause": "created", "chat_id": chat_id}


def sync_capture(db, *, capture_id: str, chat_id: Optional[str], present: bool,
                 title: Any = None, live: Any = None, doc_id: Any = None,
                 path: Any = None, fmt: Any = None, started_at: Optional[float] = None,
                 purge: bool = False, create: bool = True,
                 meta: Optional[Dict[str, Any]] = None,
                 now: Optional[float] = None) -> Dict[str, Any]:
    """Make a meeting's card match the meeting: there (in ``chat_id``),
    withdrawn, or gone for good (``purge`` — the capture was deleted).
    ``create=False`` keeps an existing card in step but never makes one
    (the caller's step is not a reason for a meeting to gain a card).

    Returns ``{artifact_id, cause, chat_id}`` with cause one of
    ``created`` / ``updated`` / ``moved`` / ``restored`` / ``removed`` /
    ``unchanged`` / ``none`` (there was no card and none is wanted)."""
    now = time.time() if now is None else now
    row = _row(db, "capture_id = ?", (capture_id,))

    if not present or not chat_id:
        if row is None:
            return {"artifact_id": None, "cause": "none", "chat_id": chat_id}
        was_visible = row["removed_at"] is None
        db.exec("DELETE FROM msg_links WHERE id = ?", (row["id"],))
        if purge:
            db.exec("DELETE FROM artifacts WHERE id = ?", (row["id"],))
        elif was_visible:
            db.exec("UPDATE artifacts SET removed_at = ?, live = 0, updated_at = ? WHERE id = ?",
                    (now, now, row["id"]))
        return {
            "artifact_id": row["id"],
            "cause": "removed" if was_visible else "none",
            "chat_id": row["chat_id"],
        }

    clean_title, is_live = split_live_title(
        title if title is not None else (row["title"] if row is not None else None),
        live, is_capture=True,
    )
    fmt = _text(fmt, 32) or (row["format"] if row is not None else None) or "markdown"
    path = _text(path, _MAX_PATH) or (row["path"] if row is not None else None)
    doc_id = _text(doc_id, 64) or (row["doc_id"] if row is not None else None) or ""

    meta_json = json.dumps(clean_meta(meta), sort_keys=True) if meta and clean_meta(meta) else None

    if row is None:
        if not create:
            return {"artifact_id": None, "cause": "none", "chat_id": chat_id}
        artifact_id = _create(
            db, chat_id=chat_id, doc_id=doc_id, title=clean_title, fmt=fmt, path=path,
            source="capture", capture_id=capture_id, live=is_live,
            shown_at=started_at, now=now,
        )
        if meta_json:
            db.exec("UPDATE artifacts SET meta = ? WHERE id = ?", (meta_json, artifact_id))
        return {"artifact_id": artifact_id, "cause": "created", "chat_id": chat_id}

    meta_changed = bool(meta_json) and (row["meta"] or None) != meta_json
    if meta_changed:
        db.exec("UPDATE artifacts SET meta = ?, updated_at = ? WHERE id = ?", (meta_json, now, row["id"]))
    cause = _update(db, row, chat_id=chat_id, doc_id=doc_id, title=clean_title, fmt=fmt,
                    path=path, live=is_live, now=now)
    if cause == "unchanged" and meta_changed:
        cause = "updated"
    out: Dict[str, Any] = {"artifact_id": row["id"], "cause": cause, "chat_id": chat_id}
    if cause == "moved":
        out["previous_chat_id"] = row["chat_id"]
    if row["removed_at"] is not None:
        db.exec("UPDATE artifacts SET removed_at = NULL, updated_at = ? WHERE id = ?", (now, row["id"]))
        _write_transcript_row(db, row["id"], chat_id, clean_title, is_capture=True,
                              created_at=float(row["created_at"]))
        out["cause"] = "restored"
    return out


def attach_artifacts(db, items: List[Dict[str, Any]], *, chat_id: str) -> None:
    """Add ``artifact`` to the card rows of one items page, in place. One
    query for the page; a card whose record is missing keeps only its
    fallback text."""
    ids = [
        str(it.get("parley_id")) for it in items
        if it.get("kind") == ARTIFACT_KIND and it.get("role") == ARTIFACT_ROLE and it.get("parley_id")
    ]
    if not ids:
        return
    try:
        rows = db.fetchall(
            f"SELECT {_COLUMNS} FROM artifacts WHERE chat_id = ? "
            f"AND id IN ({','.join('?' * len(ids))})",
            (chat_id, *ids),
        )
    except Exception:
        logger.debug("[parley] artifact attach failed", exc_info=True)
        return
    by_id = {r["id"]: _public(r) for r in rows}
    for it in items:
        art = by_id.get(str(it.get("parley_id")))
        if art is not None and it.get("kind") == ARTIFACT_KIND:
            it["artifact"] = art


def _locator(row) -> Dict[str, Any]:
    return {"artifact_id": row["id"], "chat_id": row["chat_id"], "created_at": row["created_at"]}


def lookup(db, *, doc_ids: Iterable[str] = (), capture_ids: Iterable[str] = ()) -> Dict[str, Any]:
    """Where to jump back to: the most recent visible card of each
    document (any chat) and the card of each meeting."""
    docs: Dict[str, Any] = {}
    captures: Dict[str, Any] = {}
    doc_list = [d for d in dict.fromkeys(doc_ids) if isinstance(d, str) and d][:500]
    cap_list = [c for c in dict.fromkeys(capture_ids) if isinstance(c, str) and c][:1000]
    for chunk_start in range(0, len(doc_list), 400):
        chunk = doc_list[chunk_start:chunk_start + 400]
        rows = db.fetchall(
            f"SELECT {_COLUMNS} FROM artifacts WHERE removed_at IS NULL "
            f"AND doc_id IN ({','.join('?' * len(chunk))}) "
            "ORDER BY created_at ASC, rowid ASC",
            tuple(chunk),
        )
        for r in rows:           # ascending → the last one per doc wins
            docs[r["doc_id"]] = _locator(r)
    for chunk_start in range(0, len(cap_list), 400):
        chunk = cap_list[chunk_start:chunk_start + 400]
        rows = db.fetchall(
            f"SELECT {_COLUMNS} FROM artifacts WHERE removed_at IS NULL "
            f"AND capture_id IN ({','.join('?' * len(chunk))})",
            tuple(chunk),
        )
        for r in rows:
            captures[r["capture_id"]] = _locator(r)
    return {"docs": docs, "captures": captures}


# ── HTTP (the proxy is the only caller) ──────────────────────────────────

def _seconds(ms: Any) -> Optional[float]:
    if isinstance(ms, bool) or not isinstance(ms, (int, float)) or ms <= 0:
        return None
    return float(ms) / 1000.0


def _chat(value: Any) -> str:
    from .parley_ids import _parse_gateway_id
    if not isinstance(value, str) or not value:
        return ""
    return _parse_gateway_id(value)[1]


def _unauthorized(ctx, request) -> bool:
    check = getattr(ctx, "check_http_auth", None)
    return bool(check) and not check(request)


async def _json_body(request) -> Dict[str, Any]:
    try:
        body = await request.json()
    except Exception:
        return {}
    return body if isinstance(body, dict) else {}


async def handle_show(ctx, request):
    """POST /v1/artifacts/show — a doc_show passed through the proxy.
    Body: {chat_id, doc_id, title, format?, path?, source?, capture_id?,
    live?, displayed_at? (ms), started_at? (ms)}."""
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    body = await _json_body(request)
    chat_id = _chat(body.get("chat_id"))
    doc_id = _text(body.get("doc_id"), 64)
    if not chat_id or not doc_id:
        return web.json_response({"error": "invalid_request", "message": "chat_id and doc_id required"}, status=400)
    # Synchronous on purpose: the read-decide-write below must not
    # interleave with another showing of the same document.
    result = record_shown(
        ctx.db, chat_id=chat_id, doc_id=doc_id, title=body.get("title"),
        fmt=body.get("format"), path=body.get("path"), source=body.get("source"),
        capture_id=body.get("capture_id"), live=body.get("live"),
        shown_at=_seconds(body.get("displayed_at")),
        started_at=_seconds(body.get("started_at")),
    )
    return web.json_response(result)


async def handle_capture(ctx, request):
    """POST /v1/artifacts/capture — a meeting's lifecycle step.
    Body: {capture_id, chat_id|null, present, purge?, create?, title?,
    live?, doc_id?, path?, format?, started_at? (ms)}."""
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    body = await _json_body(request)
    capture_id = _text(body.get("capture_id"), 128)
    if not capture_id:
        return web.json_response({"error": "invalid_request", "message": "capture_id required"}, status=400)
    result = sync_capture(
        ctx.db, capture_id=capture_id, chat_id=_chat(body.get("chat_id")) or None,
        present=body.get("present") is True, purge=body.get("purge") is True,
        create=body.get("create") is not False,
        title=body.get("title"), live=body.get("live"), doc_id=body.get("doc_id"),
        path=body.get("path"), fmt=body.get("format"),
        started_at=_seconds(body.get("started_at")),
        meta={k: body[k] for k in ("capture_kind", "duration_ms", "video") if k in body},
    )
    return web.json_response(result)


async def handle_lookup(ctx, request):
    """POST /v1/artifacts/lookup — {doc_ids?: [], capture_ids?: []} →
    {docs: {doc_id: {artifact_id, chat_id, created_at}}, captures: {…}}."""
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    body = await _json_body(request)
    doc_ids = body.get("doc_ids") if isinstance(body.get("doc_ids"), list) else []
    capture_ids = body.get("capture_ids") if isinstance(body.get("capture_ids"), list) else []
    return web.json_response(lookup(ctx.db, doc_ids=doc_ids, capture_ids=capture_ids))


def register_artifact_routes(app, ctx) -> None:
    app.router.add_post("/v1/artifacts/show", lambda r: handle_show(ctx, r))
    app.router.add_post("/v1/artifacts/capture", lambda r: handle_capture(ctx, r))
    app.router.add_post("/v1/artifacts/lookup", lambda r: handle_lookup(ctx, r))
