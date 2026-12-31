"""HTTP route handlers for the hermes-side parley plugin's
unread + pins + push surface.

Mirrors the openclaw plugin's ``src/push-routes.js`` +
``src/unread-pins-routes.js``. All mutations broadcast an
``unread_changed`` / ``pins_changed`` envelope through the plugin's
out-of-turn channel so connected PWAs refresh.

Wiring contract: this module exports a `register_routes(app, ctx)`
function. `ctx` is the calling plugin's reference container with
fields:
  - db                : ParleyDB
  - dispatcher        : PushDispatcher (engagement.mark_visible used)
  - state_db_path     : Path to hermes state.db (for unread compute)
  - emit_envelope     : callable(env: Dict) → publishes to /v1/events
  - send_envelope     : optional async callable(env: Dict) → normal adapter fan-out
  - vapid_subject     : str (passed through for vapid-public-key)
  - check_http_auth   : callable(request) → bool, the adapter's bearer check

Every route here requires the bearer token (2026-12-31). They used to be
"loopback-only + unauthenticated"; loopback is not a credential — a test
of the box's backup tool posted to /v1/push/system with no token and two
"Backups are failing" alerts reached a real phone, the same class as the
2026-10-29 settings clobber. ``register_routes`` wraps each handler in
``_require_token``, which fails CLOSED: a ctx without a checker serves
nothing. The handlers themselves stay token-agnostic so unit tests can
call them directly.
"""

from __future__ import annotations

import re
import json
import time
from typing import Any, Dict

from aiohttp import web

from . import parley_state as state
from .parley_unread import compute_unread, invalidate_unread_cache
from .parley_state import vapid_public_key_b64url, ensure_vapid_keys
from .parley_ids import PARLEY_SOURCE, _parse_gateway_id


def _strip_source_prefix(chat_id: Any) -> str:
    """Normalize a chat_id to the form the plugin's envelope handlers
    use internally (no `<source>:` prefix). PWA-facing routes accept
    either shape — the parley proxy passes the FULL `parley:<uuid>`
    form, but the plugin's _safe_send_envelope downstream uses the
    stripped UUID. Without this normalization,
    EngagementState.mark_visible records under the prefixed key while
    is_engaged checks the stripped key → engagement gate never fires."""
    if not isinstance(chat_id, str) or not chat_id:
        return ""
    _, stripped = _parse_gateway_id(chat_id)
    return stripped


# ── Plumbing helpers ─────────────────────────────────────────────────

async def _read_json(request: web.Request) -> Dict[str, Any]:
    try:
        return await request.json()
    except Exception:
        return {}


def _json(data: Any, status: int = 200) -> web.Response:
    return web.json_response(data, status=status)


def _require_token(ctx, handler):
    """Route-level bearer gate: 401 before the handler (and its side
    effects) runs. Fails closed when ``ctx`` carries no checker."""
    async def guarded(request: web.Request) -> web.StreamResponse:
        check = getattr(ctx, "check_http_auth", None)
        if check is None or not check(request):
            return _json({"error": "unauthorized"}, status=401)
        return await handler(ctx, request)
    guarded.__name__ = getattr(handler, "__name__", "guarded")
    return guarded


# ── Push routes ──────────────────────────────────────────────────────

async def handle_vapid_public_key(ctx, request: web.Request) -> web.Response:
    v = ensure_vapid_keys(ctx.db, ctx.vapid_subject)
    return _json({
        "publicKey": vapid_public_key_b64url(v["public_key"]),
        "subject": v["subject"],
    })


async def handle_subscribe(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    endpoint = body.get("endpoint")
    keys = body.get("keys") or {}
    p256dh = keys.get("p256dh") or body.get("p256dh")
    auth = keys.get("auth") or body.get("auth")
    user_agent = body.get("userAgent") or body.get("user_agent") or ""
    if not endpoint or not p256dh or not auth:
        return _json({"error": "invalid_request", "message": "endpoint + keys.p256dh + keys.auth required"}, status=400)
    result = state.upsert_subscription(
        ctx.db, endpoint=endpoint, p256dh=p256dh, auth=auth, user_agent=user_agent,
    )
    total = len(state.list_subscriptions(ctx.db))
    return _json({"ok": True, **result, "total": total}, status=201 if result["created"] else 200)


async def handle_unsubscribe(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    endpoint = body.get("endpoint")
    if not endpoint:
        return _json({"error": "invalid_request"}, status=400)
    result = state.remove_subscription(ctx.db, endpoint)
    total = len(state.list_subscriptions(ctx.db))
    return _json({"ok": True, **result, "total": total})


async def handle_subscribe_native(ctx, request: web.Request) -> web.Response:
    """An iOS app registers its APNs device token: {platform:"ios", token, userAgent?, bundle_id?}.
    ``bundle_id`` is for an app other than the configured APNS_BUNDLE_ID (a second
    app on the same Apple team): pushes to its tokens use it as the apns-topic."""
    try:
        from .parley_apns import is_valid_device_token
    except ImportError:
        from parley_apns import is_valid_device_token  # type: ignore
    body = await _read_json(request)
    token = body.get("token")
    platform = (body.get("platform") or "ios").strip().lower()
    user_agent = body.get("userAgent") or body.get("user_agent") or ""
    if not is_valid_device_token(token):
        return _json({"error": "invalid_request", "message": "token must be 64 hex characters"}, status=400)
    if platform != "ios":
        return _json({"error": "invalid_request", "message": "only platform 'ios' is supported"}, status=400)
    bundle_id = body.get("bundle_id") or body.get("bundleId") or ""
    if bundle_id and not (isinstance(bundle_id, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.\-]{0,154}", bundle_id)):
        return _json({"error": "invalid_request", "message": "bundle_id is not a valid bundle identifier"}, status=400)
    result = state.upsert_native_token(ctx.db, token=token, platform=platform, user_agent=str(user_agent)[:200],
                                       topic=str(bundle_id))
    total = len(state.list_native_tokens(ctx.db))
    return _json({"ok": True, **result, "total": total}, status=201 if result["created"] else 200)


async def handle_unsubscribe_native(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    token = body.get("token")
    if not isinstance(token, str) or not token:
        return _json({"error": "invalid_request"}, status=400)
    result = state.remove_native_token(ctx.db, token)
    return _json({"ok": True, **result, "total": len(state.list_native_tokens(ctx.db))})


async def handle_list_mutes(ctx, request: web.Request) -> web.Response:
    return _json({"mutes": state.list_mutes(ctx.db)})


async def handle_mute(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    chat_id = body.get("chat_id") or body.get("chatId")
    muted = bool(body.get("muted"))
    if not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"}, status=400)
    state.set_mute(ctx.db, chat_id, muted)
    return _json({"ok": True, "chat_id": chat_id, "muted": muted})


async def handle_prefs(ctx, request: web.Request) -> web.Response:
    if request.method == "GET":
        return _json({"prefs": state.list_prefs(ctx.db)})
    body = await _read_json(request)
    key = body.get("key")
    if not key:
        return _json({"error": "invalid_request", "message": "key required"}, status=400)
    # Canonical-shape convergence: a legacy nested `kinds` object is
    # never stored as-is (the dispatcher only reads per-key
    # `push_kind_*` rows — see migrate_legacy_push_prefs). Expand it
    # into the per-key rows the read path actually consults.
    if key == state.LEGACY_KINDS_PREF_KEY:
        expanded = state.expand_kinds_pref_value(body.get("value"))
        if not expanded:
            return _json(
                {"error": "invalid_request",
                 "message": "kinds must be an object of known kind → bool"},
                status=400,
            )
        for kind, enabled in expanded.items():
            state.set_pref(ctx.db, f"push_kind_{kind}", enabled)
        return _json({"ok": True, "key": key, "value": expanded, "canonicalized": True})
    state.set_pref(ctx.db, key, body.get("value"))
    return _json({"ok": True, "key": key, "value": state.get_pref(ctx.db, key)})


async def handle_push_health(ctx, request: web.Request) -> web.Response:
    """Aggregate push-delivery health: effective per-kind enablement,
    the all-kinds-disabled tripwire, quiet-hours pref, subscription
    count, and the dispatcher's rolling skip-counter snapshot. The
    proxy folds this into /api/parley/notifications/diagnostics so
    the PWA settings panel can surface 'pushes are disabled' without
    journal access. (Push-outage audit, 2026-07-25.)

    ``transcript_health`` (transcript v3 Phase 5) rides the same
    diagnostics surface: the divergence monitor's aggregate — degraded
    chats, sweep coverage, migrated-chat count — so transcript drift is
    visible without journal access, same pattern as push_health."""
    from .parley_dispatcher import build_push_health
    from .parley_transcript_monitor import build_transcript_health

    return _json({
        "push_health": build_push_health(ctx.db, ctx.dispatcher),
        "transcript_health": build_transcript_health(ctx.db),
    })


# ── Transcript v3 diagnostics + repair (Phases 4/5) ──────────────────


async def handle_transcript_health(ctx, request: web.Request) -> web.Response:
    """GET /v1/transcript/health — the divergence monitor's aggregate
    on its own path (also folded into /v1/push/health above)."""
    from .parley_transcript_monitor import build_transcript_health

    return _json({"transcript_health": build_transcript_health(ctx.db)})


async def handle_transcript_repair(ctx, request: web.Request) -> web.Response:
    """POST /v1/transcript/repair {chat_id} — the OFFLINE repair entry
    point (transcript v3 Phase 4): force_full content reconcile +
    re-audit + re-mint for ONE chat. Explicit and operator-triggered
    only; O(history), so it runs on the bounded worker pool."""
    from .parley_chat_migration import repair_chat_sync
    from .parley_perf_trace import run_in_parley_worker

    body = await _read_json(request)
    chat_id = _strip_source_prefix(body.get("chat_id") or body.get("chatId"))
    if not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"},
                     status=400)
    result = await run_in_parley_worker(
        repair_chat_sync, ctx.db, ctx.state_db_path, chat_id, PARLEY_SOURCE,
    )
    return _json({
        "ok": bool(result and result.get("migrated")),
        "chat_id": chat_id,
        "result": result,
    })


async def handle_transcript_adopt(ctx, request: web.Request) -> web.Response:
    """POST /v1/transcript/adopt-orphans {chat_id, confirm?} — the
    orphan-adopt repair (transcript v3 Phase 5): import unlinked live
    state rows as legacy:<id> twins. Assisted, never automatic —
    without ``confirm: true`` this is a DRY RUN returning the
    would-adopt candidate list; unmarked chats are refused (409, the
    legacy reconcile path owns them)."""
    from .parley_perf_trace import run_in_parley_worker
    from .parley_transcript_monitor import adopt_orphans_sync

    body = await _read_json(request)
    chat_id = _strip_source_prefix(body.get("chat_id") or body.get("chatId"))
    if not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"},
                     status=400)
    result = await run_in_parley_worker(
        adopt_orphans_sync, ctx.db, ctx.state_db_path, chat_id, PARLEY_SOURCE,
        confirm=body.get("confirm") is True,
    )
    if not result.get("ok"):
        status = 409 if result.get("error") == "chat_not_migrated" else 503
        return _json(result, status=status)
    return _json(result)


async def handle_user_settings(ctx, request: web.Request) -> web.Response:
    """GET → {settings: {key: value}, updated_at: {key: ts}}.
    POST {key, value[, base_updated_at]} → upsert, echo + NEW updated_at.

    ``base_updated_at`` opts into compare-and-swap (see
    state.set_user_setting for the exact null/float semantics); a
    mismatch returns 409 with the row's current {value, updated_at} so
    the client can 3-way-merge and retry. Omitting it keeps plain
    last-write-wins — the native iPhone app's prefs PUT sends no base.
    Added after the 2026-07-31 keyterms clobber incident.

    Bearer-authenticated (2026-10-29): these rows ARE the account's
    voice and UI behaviour, and any loopback caller could rewrite them —
    a tokenless smoke sandbox did, leaving silenceSec=1 on the real
    account. The proxy always sends the token; a ctx without a checker
    (unit tests, direct use) defers to the app as before."""
    check = getattr(ctx, "check_http_auth", None)
    if check is not None and not check(request):
        return _json({"error": "unauthorized"}, status=401)
    if request.method == "GET":
        return _json({
            "settings": state.list_user_settings(ctx.db),
            "updated_at": state.list_user_settings_meta(ctx.db),
        })
    body = await _read_json(request)
    key = body.get("key")
    if not key:
        return _json({"error": "invalid_request", "message": "key required"}, status=400)
    kwargs = {}
    if "base_updated_at" in body:
        base = body.get("base_updated_at")
        # bool is an int subclass — reject it explicitly.
        if base is not None and (isinstance(base, bool) or not isinstance(base, (int, float))):
            return _json({"error": "invalid_request",
                          "message": "base_updated_at must be a number or null"},
                         status=400)
        kwargs["base_updated_at"] = base
    try:
        new_ts = state.set_user_setting(ctx.db, key, body.get("value"), **kwargs)
    except state.UserSettingConflict as conflict:
        return _json({"error": "conflict", "key": key,
                      "value": conflict.value, "updated_at": conflict.updated_at},
                     status=409)
    return _json({"ok": True, "key": key,
                  "value": state.get_user_setting(ctx.db, key),
                  "updated_at": new_ts})


async def handle_visibility(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    raw_chat_id = body.get("chat_id") or body.get("chatId")
    visible = body.get("visible") is True or body.get("state") in ("visible", "focus")
    if not visible and body.get("state") not in ("hidden", "blur") and body.get("visible") is not False:
        return _json({"error": "invalid_request"}, status=400)
    viewer = body.get("viewer_id", "")
    if not isinstance(viewer, str) or not isinstance(raw_chat_id or "", str):
        return _json({"error": "invalid_request"}, status=400)
    chat_id = _strip_source_prefix(raw_chat_id or "")
    if visible and not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"}, status=400)
    if visible:
        ctx.dispatcher.engagement.mark_visible(chat_id, viewer)
    else:
        ctx.dispatcher.engagement.mark_hidden(chat_id, viewer)
    return _json({"ok": True, "chat_id": chat_id, "visible": visible})


async def handle_system_push(ctx, request: web.Request) -> web.Response:
    """POST /v1/push/system — a server-originated alert from the proxy
    (capture stall warning), delivered verbatim to every subscriber on
    both lanes. Body: ``{title, body, chat_id?, tag?, url?}``. No
    envelope, no stream, no per-chat gates — see
    PushDispatcher.dispatch_system."""
    body = await _read_json(request)
    title = body.get("title")
    text = body.get("body")
    if not isinstance(title, str) or not title.strip() or not isinstance(text, str) or not text.strip():
        return _json({"error": "invalid_request", "message": "title and body required"}, status=400)
    payload: Dict[str, Any] = {"title": title.strip(), "body": text.strip()}
    for k in ("chat_id", "tag", "url"):
        v = body.get(k)
        if isinstance(v, str) and v:
            payload[k] = v
    result = ctx.dispatcher.dispatch_system(payload)
    return _json({"ok": True, **result})


async def handle_test(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    chat_id = body.get("chat_id") or body.get("chatId") or "parley-test"
    kind = body.get("kind") if isinstance(body.get("kind"), str) else ""
    env_type = body.get("type") if isinstance(body.get("type"), str) else ""
    if not env_type:
        env_type = "reply_final" if kind == "agent_reply" else "notification"
    text = (
        body.get("text")
        or body.get("body")
        or body.get("content")
        or f"Test {kind or env_type} notification from hermes plugin"
    )
    env = {
        "type": env_type,
        "chat_id": chat_id,
        "content": text,
        "text": text,
        "should_push": body.get("should_push") if isinstance(body.get("should_push"), bool) else True,
    }
    if kind and env_type == "notification":
        env["kind"] = kind
    if env_type == "reply_final":
        msg_id = body.get("message_id") or body.get("messageId")
        env["message_id"] = msg_id if isinstance(msg_id, str) and msg_id else f"msg_test_{int(time.time() * 1000)}"
    if isinstance(body.get("speaker"), str):
        env["speaker"] = body.get("speaker")
    if isinstance(body.get("title"), str):
        env["title"] = body.get("title")
    if isinstance(body.get("urgent"), bool):
        env["urgent"] = body.get("urgent")
    sender = getattr(ctx, "send_envelope", None)
    if callable(sender):
        published = await sender(env)
        return _json({"ok": True, "envelope": env, "published": bool(published)})
    result = ctx.dispatcher.dispatch_envelope(env)
    return _json({"ok": True, "envelope": env, **result})


# ── Unread routes ────────────────────────────────────────────────────

async def handle_unread(ctx, request: web.Request) -> web.Response:
    # compute_unread loops over every chat running a recursive-CTE state.db
    # COUNT(*) query per chat — O(history) Python+SQL work per chat. Used
    # to run synchronously on the asyncio loop thread, which py-spy caught
    # 2026-06-23 as the dominant cause of the gateway's 8s loop-lag during
    # PWA bursts (the PWA polls /unread on every drawer-list refresh). Push
    # it to the parley worker pool so the loop stays responsive and the
    # PARLEY_WORKER_CONCURRENCY cap keeps the GIL pressure bounded.
    from . import parley_perf_trace as _perf  # noqa: WPS433
    data = await _perf.run_in_parley_worker(
        compute_unread,
        db=ctx.db, state_db_path=ctx.state_db_path, source="parley",
    )
    return _json(data)


async def handle_unread_seen(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    chat_id = body.get("chat_id") or body.get("chatId")
    if not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"}, status=400)
    state.mark_seen(ctx.db, chat_id)
    # Pane coupling: opening a chat is the canonical "seen" signal for
    # that chat's notifications-pane items too. Clear them here,
    # atomically with the chat unread, instead of relying on a separate
    # client POST /v1/activity/seen landing (Regression: 8 unread
    # activity items whose created_at <= their chat's last_read_at).
    # Activity rows store the prefixed `parley:<id>` chat form while
    # this route accepts either shape — mark both. Unresolved approvals
    # are blocking workflow events and are never auto-read here.
    parsed_source, stripped = _parse_gateway_id(chat_id)
    id_forms = {chat_id}
    if stripped:
        id_forms.add(stripped)
        id_forms.add(f"{parsed_source or PARLEY_SOURCE}:{stripped}")
    activity_updated = 0
    for id_form in id_forms:
        activity_updated += state.mark_activity_seen(
            ctx.db, chat_id=id_form, exclude_open_approvals=True,
        )["updated"]
    # The compute_unread TTL cache would otherwise serve stale counts
    # for up to its TTL — explicit invalidation makes the very next
    # /unread poll reflect the seen-state immediately (which the PWA
    # depends on for the post-click badge clear).
    invalidate_unread_cache()
    ctx.emit_envelope({"type": "unread_changed", "chat_id": chat_id, "cause": "seen"})
    if activity_updated:
        # Mirror handle_activity_seen so other connected clients
        # repaint their pane off the same envelope shape.
        _activity_changed(ctx, chat_id, "seen")
    return _json({"ok": True, "chat_id": chat_id})


async def handle_unread_mark(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    chat_id = body.get("chat_id") or body.get("chatId")
    marked = body.get("marked") is True
    if not chat_id:
        return _json({"error": "invalid_request", "message": "chat_id required"}, status=400)
    # Optional "unread from this message" (unix seconds). Moves the read
    # pointer back as well as setting the sticky flag.
    from_ts = body.get("from_ts")
    pointer = None
    if marked and isinstance(from_ts, (int, float)) and not isinstance(from_ts, bool) and from_ts > 0:
        pointer = state.mark_unread_from(ctx.db, chat_id, float(from_ts))
    else:
        state.set_marked(ctx.db, chat_id, marked)
    # See note in handle_unread_seen — drop the cache so the next poll
    # reflects this mutation immediately.
    invalidate_unread_cache()
    ctx.emit_envelope({"type": "unread_changed", "chat_id": chat_id, "cause": "mark" if marked else "unmark"})
    out = {"ok": True, "chat_id": chat_id, "marked": marked}
    if pointer is not None:
        out["last_read_at"] = pointer
    return _json(out)


# ── Pin routes ───────────────────────────────────────────────────────

async def handle_pins(ctx, request: web.Request) -> web.Response:
    if request.method == "GET":
        chat_id = request.rel_url.query.get("chat_id")
        return _json({"pins": state.list_pins(ctx.db, chat_id, state_db_path=ctx.state_db_path)})
    body = await _read_json(request)
    chat_id = body.get("chat_id")
    msg_id = body.get("msg_id")
    role = body.get("role")
    text = body.get("text")
    timestamp = body.get("timestamp")
    if not chat_id or not msg_id or not role or not isinstance(text, str):
        return _json({"error": "invalid_request", "message": "chat_id+msg_id+role+text required"}, status=400)
    # A row no transcript shows (parley_message_filters.is_hidden_row)
    # cannot be pinned back into view.
    probe = [{"chatId": chat_id, "msgId": msg_id, "role": role, "text": text}]
    if state.hidden_pin_keys(ctx.db, ctx.state_db_path, probe):
        return _json({"error": "hidden_message", "message": "this message is not shown in the transcript"},
                     status=409)
    state.upsert_pin(ctx.db, chat_id=chat_id, msg_id=msg_id, role=role, text=text, timestamp=timestamp)
    ctx.emit_envelope({"type": "pins_changed", "chat_id": chat_id, "cause": "pin", "msg_id": msg_id})
    return _json({"ok": True})


async def handle_pin_delete(ctx, request: web.Request) -> web.Response:
    chat_id = request.match_info.get("chat_id")
    msg_id = request.match_info.get("msg_id")
    if not chat_id or not msg_id:
        return _json({"error": "invalid_request"}, status=400)
    result = state.delete_pin(ctx.db, chat_id=chat_id, msg_id=msg_id)
    if result["removed"]:
        ctx.emit_envelope({"type": "pins_changed", "chat_id": chat_id, "cause": "unpin", "msg_id": msg_id})
    return _json({"ok": True, **result})


# ── Activity routes ──────────────────────────────────────────────────

def _activity_changed(ctx, chat_id: str | None, cause: str, item_id: str | None = None) -> None:
    ctx.emit_envelope({
        "type": "activity_changed",
        "chat_id": chat_id or "*",
        "cause": cause,
        "item_id": item_id,
    })


async def handle_activity(ctx, request: web.Request) -> web.Response:
    if request.method == "GET":
        try:
            limit = int(request.rel_url.query.get("limit", "200"))
        except Exception:
            limit = 200
        limit = max(1, min(limit, 500))
        from .parley_unread import _read_state_unread_state, conversation_chat_ids
        pointers = _read_state_unread_state(ctx.db)
        universe = conversation_chat_ids(ctx.state_db_path, PARLEY_SOURCE)
        return _json({"items": state.list_activity_items(ctx.db, limit=limit, pointers=pointers, universe=universe)})
    body = await _read_json(request)
    item_id = body.get("id")
    kind = body.get("kind")
    title = body.get("title")
    item_body = body.get("body")
    if not item_id or not kind or not isinstance(title, str) or not isinstance(item_body, str):
        return _json({"error": "invalid_request", "message": "id+kind+title+body required"}, status=400)
    chat_id = body.get("chat_id") or body.get("chatId")
    created_at = body.get("created_at") or body.get("createdAt")
    if isinstance(created_at, (int, float)) and created_at > 10_000_000_000:
        created_at = created_at / 1000.0
    state.upsert_activity_item(
        ctx.db,
        id=item_id,
        chat_id=chat_id if isinstance(chat_id, str) else None,
        kind=str(kind),
        title=title,
        body=item_body,
        job=body.get("job") if kind == "cron" and isinstance(body.get("job"), dict) else None,
        created_at=created_at if isinstance(created_at, (int, float)) else None,
        urgent=body.get("urgent") is True,
        read=body.get("read") is True,
        message_id=body.get("message_id") or body.get("messageId"),
        resolved=body.get("resolved") if isinstance(body.get("resolved"), str) else None,
    )
    _activity_changed(ctx, chat_id if isinstance(chat_id, str) else None, "upsert", item_id)
    return _json({"ok": True})


async def handle_activity_resolve(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    item_id = body.get("id")
    resolution = body.get("resolution")
    if not item_id or not resolution:
        return _json({"error": "invalid_request", "message": "id+resolution required"}, status=400)
    result = state.resolve_activity_item(ctx.db, id=item_id, resolution=str(resolution))
    if result["updated"]:
        _activity_changed(ctx, None, "resolve", item_id)
    return _json({"ok": True, **result})


async def handle_activity_seen(ctx, request: web.Request) -> web.Response:
    body = await _read_json(request)
    chat_id = body.get("chat_id") or body.get("chatId")
    all_items = body.get("all") is True
    if not all_items and not isinstance(chat_id, str):
        return _json({"error": "invalid_request", "message": "chat_id or all=true required"}, status=400)
    # One read model (2026-11-23): reading the pane IS reading those
    # chats. Move each affected chat's read pointer to now, so the app
    # badge (summed over the pointers) drops with the pane — before, the
    # pane went quiet while the badge kept the count for days.
    from .parley_unread import _read_state_unread_state, conversation_chat_ids
    moved = state.derived_unread_chat_ids(
        ctx.db,
        pointers=_read_state_unread_state(ctx.db),
        universe=conversation_chat_ids(ctx.state_db_path, PARLEY_SOURCE),
        chat_id=chat_id if isinstance(chat_id, str) else None,
    )
    result = state.mark_activity_seen(
        ctx.db,
        chat_id=chat_id if isinstance(chat_id, str) else None,
        all_items=all_items,
    )
    for cid in moved:
        state.mark_seen(ctx.db, cid)
    if moved:
        invalidate_unread_cache()
        for cid in moved:
            ctx.emit_envelope({"type": "unread_changed", "chat_id": cid, "cause": "seen"})
    if result["updated"]:
        _activity_changed(ctx, chat_id if isinstance(chat_id, str) else None, "seen")
    return _json({"ok": True, **result, "chats_marked_seen": moved})


async def handle_activity_delete(ctx, request: web.Request) -> web.Response:
    item_id = request.match_info.get("item_id")
    if not item_id:
        return _json({"error": "invalid_request"}, status=400)
    result = state.delete_activity_item(ctx.db, id=item_id)
    if result["removed"]:
        _activity_changed(ctx, None, "delete", item_id)
        if result.get("chat_id"):
            # The row stood in for a sticky mark; clearing it moves the badge.
            invalidate_unread_cache()
            ctx.emit_envelope({"type": "unread_changed", "chat_id": result["chat_id"], "cause": "unmarked"})
    return _json({"ok": True, **result})


async def handle_activity_clear(ctx, request: web.Request) -> web.Response:
    result = state.clear_dismissible_activity_items(ctx.db)
    if result["removed"]:
        _activity_changed(ctx, None, "clear")
    return _json({"ok": True, **result})


async def handle_question_answer(ctx, request: web.Request) -> web.Response:
    """POST /v1/questions/{question_id} — resolve a pending agent
    question (unified elicitation protocol, 2026-07-13).

    Body: ``{"response": "<choice text or free text>"}``. For
    kind='clarify' questions this resolves the blocking
    ``tools.clarify_gateway`` entry the agent thread is waiting on.
    404 when the entry is gone (answered elsewhere, expired, or a
    pre-0.18 hermes without the clarify tool) — the PWA renders that
    as the question having lapsed, the pop-up equivalent of
    "/approve → No pending command".
    """
    question_id = request.match_info.get("question_id", "")
    try:
        body = await request.json()
    except Exception:
        body = {}
    response = body.get("response")
    if not question_id or not isinstance(response, str) or not response:
        return _json({"ok": False, "error": "question_id + response required"}, status=400)
    try:
        from tools.clarify_gateway import resolve_gateway_clarify  # noqa: WPS433
    except Exception:
        return _json({"ok": False, "error": "clarify not supported by this hermes"}, status=404)
    try:
        resolved = resolve_gateway_clarify(question_id, response)
    except Exception as e:  # noqa: BLE001
        return _json({"ok": False, "error": str(e)}, status=500)
    if not resolved:
        return _json({"ok": False, "error": "no pending question with that id"}, status=404)
    return _json({"ok": True})


# ── Registrar ────────────────────────────────────────────────────────

def register_routes(app: web.Application, ctx) -> None:
    """Mount the plugin's push + unread + pin routes."""
    app.router.add_get("/v1/push/vapid-public-key", _require_token(ctx, handle_vapid_public_key))
    app.router.add_post("/v1/push/subscribe", _require_token(ctx, handle_subscribe))
    app.router.add_post("/v1/push/unsubscribe", _require_token(ctx, handle_unsubscribe))
    app.router.add_post("/v1/push/subscribe-native", _require_token(ctx, handle_subscribe_native))
    app.router.add_post("/v1/push/unsubscribe-native", _require_token(ctx, handle_unsubscribe_native))
    app.router.add_get("/v1/push/mutes", _require_token(ctx, handle_list_mutes))
    app.router.add_post("/v1/push/mute", _require_token(ctx, handle_mute))
    app.router.add_get("/v1/push/prefs", _require_token(ctx, handle_prefs))
    app.router.add_post("/v1/push/prefs", _require_token(ctx, handle_prefs))
    app.router.add_get("/v1/push/health", _require_token(ctx, handle_push_health))
    app.router.add_post("/v1/push/visibility", _require_token(ctx, handle_visibility))
    app.router.add_post("/v1/push/test", _require_token(ctx, handle_test))
    app.router.add_post("/v1/push/system", _require_token(ctx, handle_system_push))

    app.router.add_get("/v1/transcript/health", _require_token(ctx, handle_transcript_health))
    app.router.add_post("/v1/transcript/repair", _require_token(ctx, handle_transcript_repair))
    app.router.add_post("/v1/transcript/adopt-orphans", _require_token(ctx, handle_transcript_adopt))

    app.router.add_get("/v1/user-settings", _require_token(ctx, handle_user_settings))
    # Scheduled-jobs extension (Parley "Cron" settings section) — see parley_route_jobs.py.
    try:
        from .parley_route_jobs import register_jobs_routes
    except ImportError:
        from parley_route_jobs import register_jobs_routes  # type: ignore
    register_jobs_routes(app, ctx)
    # Usage and skills (read-only) — see parley_route_insights.py.
    try:
        from .parley_route_insights import register_insights_routes
    except ImportError:
        from parley_route_insights import register_insights_routes  # type: ignore
    register_insights_routes(app, ctx)
    # Memory files and SKILL.md, read and edit — see parley_route_agent_files.py.
    try:
        from .parley_route_agent_files import register_agent_file_routes
    except ImportError:
        from parley_route_agent_files import register_agent_file_routes  # type: ignore
    register_agent_file_routes(app, ctx)
    # Health extension (Parley "Health" settings section) — see parley_route_health.py.
    try:
        from .parley_route_health import register_health_routes
    except ImportError:
        from parley_route_health import register_health_routes  # type: ignore
    register_health_routes(app, ctx)
    # Setup extension (first-run "connect a model" wizard) — see parley_setup.py.
    try:
        from .parley_setup import register_setup_routes
    except ImportError:
        from parley_setup import register_setup_routes  # type: ignore
    register_setup_routes(app, ctx)
    # LLM relay for local helpers (the box's memory server) — see parley_route_llm.py. Off unless PARLEY_LLM_RELAY.
    try:
        from .parley_route_llm import register_llm_routes
    except ImportError:
        from parley_route_llm import register_llm_routes  # type: ignore
    register_llm_routes(app, ctx)
    app.router.add_post("/v1/user-settings", _require_token(ctx, handle_user_settings))
    # Inline artifact cards (2026-12-14): the proxy records every shown
    # document and meeting as a transcript row here.
    try:
        from .parley_artifacts import register_artifact_routes
    except ImportError:
        from parley_artifacts import register_artifact_routes  # type: ignore
    register_artifact_routes(app, ctx)
    # Live voice call lines as chat rows (2026-12-20): append-only, the
    # proxy is the only caller — see parley_live_rows.py.
    try:
        from .parley_live_rows import register_live_rows_routes
    except ImportError:
        from parley_live_rows import register_live_rows_routes  # type: ignore
    register_live_rows_routes(app, ctx)
    # Capability discovery (audit phase 2): computed from the router at
    # request time, so it is always what is actually registered.
    try:
        from .parley_capabilities import register_capabilities_route
    except ImportError:
        from parley_capabilities import register_capabilities_route  # type: ignore
    register_capabilities_route(app, ctx)

    app.router.add_get("/v1/unread", _require_token(ctx, handle_unread))
    app.router.add_post("/v1/unread/seen", _require_token(ctx, handle_unread_seen))
    app.router.add_post("/v1/unread/mark", _require_token(ctx, handle_unread_mark))

    app.router.add_get("/v1/pins", _require_token(ctx, handle_pins))
    app.router.add_post("/v1/pins", _require_token(ctx, handle_pins))
    app.router.add_delete("/v1/pins/{chat_id}/{msg_id}", _require_token(ctx, handle_pin_delete))

    app.router.add_post("/v1/questions/{question_id}", _require_token(ctx, handle_question_answer))

    app.router.add_get("/v1/activity", _require_token(ctx, handle_activity))
    app.router.add_post("/v1/activity", _require_token(ctx, handle_activity))
    app.router.add_post("/v1/activity/resolve", _require_token(ctx, handle_activity_resolve))
    app.router.add_post("/v1/activity/seen", _require_token(ctx, handle_activity_seen))
    app.router.add_post("/v1/activity/clear", _require_token(ctx, handle_activity_clear))
    app.router.add_delete("/v1/activity/{item_id}", _require_token(ctx, handle_activity_delete))
