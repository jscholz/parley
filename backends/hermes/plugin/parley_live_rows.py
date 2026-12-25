"""Live voice call lines as chat rows (2026-12-20).

What the user and the speech model said during a live call
(docs/LIVE_VOICE.md §Recording) is kept in the chat as Parley-owned rows:

  * a ``msg_links`` row per line: role ``user`` / ``assistant``, kind
    ``live``, origin ``live``, status ``final``, never linked to a
    state.db row (``agent_row_id`` NULL). Every items read already serves
    unlinked final rows (v1, the v2 state.db-source read, v3), so the
    lines interleave with the chat's turns by time with no read-path
    change beyond ``origin`` riding them (``attach_origins``).
  * NOT agent turns. Nothing here dispatches a turn, emits an envelope or
    writes hermes' state.db, so the AGENT DOES NOT SEE these rows in its
    own history. What the agent learns of a call arrives with each
    ``ask_agent`` request (the bridge prepends a short digest).
  * kept out of everything that treats unlinked user/assistant rows as
    "on their way to state.db": the reconcile link pass (content
    fingerprint), the unread count, and the turn linker — by kind.

Append-only and idempotent: the row id is derived from the call's capture
(or the chat) and the Realtime item id and role, so a retried post is a no-op. The
proxy is the only caller (``POST /v1/live-rows``, proxy/parley/liveRows.ts)
and announces new rows itself (``live_rows`` envelope).
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from typing import Any, Dict, List, Optional

from . import parley_state as state

logger = logging.getLogger(__name__)

LIVE_KIND = "live"
LIVE_ORIGIN = "live"
MAX_ROWS = 200
MAX_TEXT = 8000
# A line stamped in the future (another host's clock) is pulled back.
_FUTURE_SLACK_S = 5.0


def live_row_id(chat_id: str, item_id: str, capture_id: Optional[str] = None, role: str = "") -> str:
    """Stable id for one line: the same call + item + role → the same row."""
    scope = capture_id or chat_id
    key = f"{scope}\x00{item_id}"
    if role:
        key += f"\x00{role}"
    return "live_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]


def _clean(raw: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    role = raw.get("role")
    item_id = raw.get("item_id")
    text = raw.get("text")
    at = raw.get("at")
    if role not in ("user", "assistant") or not isinstance(item_id, str) or not item_id.strip():
        return None
    if not isinstance(text, str) or not text.strip():
        return None
    if isinstance(at, bool) or not isinstance(at, (int, float)) or at <= 0:
        return None
    cap = raw.get("capture_id")
    meta = raw.get("live_ask") if isinstance(raw.get("live_ask"), dict) else None
    if raw.get("interrupted") is True:
        meta = {**(meta or {}), "interrupted": True}
    return {
        "role": role,
        "live_ask": meta,
        "item_id": item_id.strip()[:200],
        "text": text.strip()[:MAX_TEXT],
        "at": float(at) / 1000.0,
        "capture_id": cap if isinstance(cap, str) and cap else None,
    }


# Completions that arrived before their hand-over row: (chat, user_message_id)
# -> (update, received). In memory and short-lived: the row follows within
# seconds of the bridge's POST, or never.
_EARLY: Dict[tuple, tuple] = {}
_EARLY_TTL_S = 600.0
_EARLY_MAX = 256


def _hold_early(chat_id: str, uid: str, update: Dict[str, Any], now: float) -> None:
    for key in [k for k, (_, t) in _EARLY.items() if now - t > _EARLY_TTL_S]:
        del _EARLY[key]
    _EARLY[(chat_id, uid)] = (update, now)
    while len(_EARLY) > _EARLY_MAX:
        del _EARLY[next(iter(_EARLY))]


def take_early(chat_id: str, uid: str, now: Optional[float] = None) -> Optional[Dict[str, Any]]:
    """The completion that arrived before this hand-over row, once."""
    held = _EARLY.pop((chat_id, uid), None)
    now = time.time() if now is None else now
    if held is None or now - held[1] > _EARLY_TTL_S:
        return None
    return held[0]


def append_rows(db, *, chat_id: str, rows: List[Any], now: Optional[float] = None) -> List[Dict[str, Any]]:
    """Append live-call lines to ``chat_id``. Returns one entry per valid
    input row: ``{item_id, parley_id, created, created_at}`` (created =
    False for a row that already existed — the earlier copy stands)."""
    now = time.time() if now is None else now
    out: List[Dict[str, Any]] = []
    for row in (rows or [])[:MAX_ROWS]:
        update = row.get("completion") if isinstance(row, dict) else None
        if not isinstance(update, dict) or not isinstance(update.get("user_message_id"), str):
            continue
        uid = update["user_message_id"]
        # Match both halves of this specific turn, including late completions.
        cur = db.exec("UPDATE msg_links SET live_ask = ? WHERE chat_id = ? AND kind IS NOT 'live' AND live_ask IS NOT NULL "
                      "AND json_extract(live_ask, '$.user_message_id') = ?",
                      (json.dumps(update), chat_id, uid))
        if not cur.rowcount:
            # Ahead of its turn's own row (a call hung up right after asking):
            # applied when that row is recorded (take_early).
            _hold_early(chat_id, uid, update, now)
    clean = [c for c in (_clean(r) for r in (rows or [])[:MAX_ROWS]) if c]
    clean.sort(key=lambda c: c["at"])
    for c in clean:
        rid = live_row_id(chat_id, c["item_id"], c["capture_id"], c["role"])
        # A retry can refer to a row stored before ids included the role.
        legacy = live_row_id(chat_id, c["item_id"], c["capture_id"])
        existing = db.fetchone("SELECT id, created_at FROM msg_links WHERE id IN (?, ?) AND role = ?",
                               (rid, legacy, c["role"]))
        if existing is not None:
            out.append({"item_id": c["item_id"], "role": c["role"], "parley_id": existing["id"], "created": False,
                        "created_at": float(existing["created_at"])})
            continue
        created_at = min(c["at"], now + _FUTURE_SLACK_S)
        content = c["text"]
        state.upsert_msg_link(
            db, id=rid, chat_id=chat_id, role=c["role"], content=content,
            status="final", kind=LIVE_KIND, created_at=created_at,
        )
        db.exec("UPDATE msg_links SET origin = ?, live_ask = ? WHERE id = ?",
                (LIVE_ORIGIN, json.dumps(c["live_ask"]) if c["live_ask"] else None, rid))
        out.append({"item_id": c["item_id"], "role": c["role"], "parley_id": rid, "created": True, "created_at": created_at})
    return out


# ── HTTP (the proxy is the only caller) ──────────────────────────────────

def _chat(value: Any) -> str:
    from .parley_ids import _parse_gateway_id
    if not isinstance(value, str) or not value:
        return ""
    return _parse_gateway_id(value)[1]


async def handle_append(ctx, request):
    """POST /v1/live-rows — {chat_id, rows: [{item_id, role, text, at (ms),
    capture_id?, interrupted?}]} → {rows: [{item_id, parley_id, created,
    created_at}]}."""
    from aiohttp import web
    check = getattr(ctx, "check_http_auth", None)
    if check and not check(request):
        return web.Response(status=401, text="invalid token")
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    chat_id = _chat(body.get("chat_id"))
    rows = body.get("rows")
    if not chat_id or not isinstance(rows, list):
        return web.json_response({"error": "invalid_request", "message": "chat_id and rows required"}, status=400)
    result = append_rows(ctx.db, chat_id=chat_id, rows=rows)
    return web.json_response({"rows": result})


def register_live_rows_routes(app, ctx) -> None:
    app.router.add_post("/v1/live-rows", lambda r: handle_append(ctx, r))
