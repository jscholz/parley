"""Read-only insight routes for Parley clients: usage and skills.

    GET /v1/usage?days=30   token and cost usage: daily buckets, per model, totals
    GET /v1/skills          the agent's skills: name, description, category, enabled, source, editable

Both read through hermes' own APIs — the persistence reader the dashboard
uses for usage (never a hand-opened sqlite connection on the live
state.db) and the skills catalog the agent itself loads from. Nothing
here writes. Shapes follow the dashboard's so numbers agree with it.
"""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Dict, List

logger = logging.getLogger(__name__)

DAYS_MIN, DAYS_MAX, DAYS_DEFAULT = 1, 365, 30


def _state_db_path(ctx) -> Any:
    path = getattr(ctx, "state_db_path", None) or getattr(ctx, "_state_db_path", None)
    return path() if callable(path) else path


def clamp_days(raw: Any) -> int:
    """`days` from the query string, clamped: huge or non-positive windows
    would force full-history scans or an inverted range."""
    try:
        days = int(str(raw))
    except (TypeError, ValueError):
        return DAYS_DEFAULT
    return max(DAYS_MIN, min(DAYS_MAX, days))


def _num(value: Any) -> float:
    return value if isinstance(value, (int, float)) else 0


def read_usage(state_db_path: Any, days: int, *, now: float | None = None, opener=None) -> Dict[str, Any]:
    """Daily buckets, per-model rows and totals for the last `days` days.
    `opener` is hermes' read-only persistence opener (injected in tests)."""
    if opener is None:
        from persistence_assembly import open_persistence_reader as opener  # type: ignore
    cutoff = (now if now is not None else time.time()) - days * 86400
    with opener(state_db_path) as persistence:
        analytics = persistence.usage_analytics
        daily = list(analytics.daily_usage(started_after=cutoff))
        # Per-call rows credit a model switched to mid-session; older stores only have per-session rows.
        by_model: List[Dict[str, Any]] = []
        try:
            by_model = list(analytics.call_usage_by_route(started_after=cutoff) or [])
        except Exception:
            logger.debug("[parley] call_usage_by_route unavailable", exc_info=True)
        if not by_model:
            by_model = list(analytics.session_usage_by_route(started_after=cutoff))
        totals = dict(analytics.session_usage_totals(started_after=cutoff) or {})
    keys = ("input_tokens", "output_tokens", "cache_read_tokens", "reasoning_tokens", "estimated_cost", "actual_cost", "sessions", "api_calls")
    return {
        "object": "usage",
        "period_days": days,
        "daily": [{"day": str(row.get("day") or ""), **{k: _num(row.get(k)) for k in keys}} for row in daily if row.get("day")],
        "by_model": [{
            "model": str(row.get("model") or ""), "provider": str(row.get("billing_provider") or ""),
            **{k: _num(row.get(k)) for k in keys}, "last_used_at": row.get("last_used_at"),
        } for row in by_model if row.get("model")],
        "totals": {
            "input_tokens": _num(totals.get("total_input")), "output_tokens": _num(totals.get("total_output")),
            "cache_read_tokens": _num(totals.get("total_cache_read")), "reasoning_tokens": _num(totals.get("total_reasoning")),
            "estimated_cost": _num(totals.get("total_estimated_cost")), "actual_cost": _num(totals.get("total_actual_cost")),
            "sessions": _num(totals.get("total_sessions")), "api_calls": _num(totals.get("total_api_calls")),
        },
    }


def _skill_catalog() -> List[Dict[str, Any]]:
    """hermes' catalog with where each skill came from (parley_route_agent_files.skill_index)."""
    try:
        from .parley_route_agent_files import skill_index
    except ImportError:
        from parley_route_agent_files import skill_index  # type: ignore
    return skill_index()


def read_skills(*, catalog=None, disabled=None) -> List[Dict[str, Any]]:
    """Every loadable skill with whether it is enabled, where it came from (``source``) and
    whether its SKILL.md may be edited from a client, sorted by category then name."""
    if catalog is None:
        catalog = _skill_catalog()
    if disabled is None:
        try:
            from hermes_cli.config import load_config  # type: ignore
            from hermes_cli.skills_config import get_disabled_skills  # type: ignore
            disabled = get_disabled_skills(load_config())
        except Exception:
            logger.debug("[parley] disabled-skills lookup failed", exc_info=True)
            disabled = set()
    rows = [{
        "name": str(s.get("name") or ""), "description": str(s.get("description") or "")[:600],
        "category": str(s.get("category") or ""), "enabled": s.get("name") not in disabled,
        "source": str(s.get("source") or ""), "editable": bool(s.get("editable")),
    } for s in catalog if s.get("name")]
    return sorted(rows, key=lambda r: (r["category"], r["name"]))


def _unauthorized(ctx, request) -> bool:
    """Bearer gate, the same rule as the sibling extensions: a ctx without a
    checker (unit tests calling a handler directly) defers; the adapter's
    ctx always carries one."""
    check = getattr(ctx, "check_http_auth", None) or getattr(ctx, "_check_http_auth", None)
    return bool(check) and not check(request)


async def handle_usage(ctx, request):
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    days = clamp_days(request.query.get("days"))
    path = _state_db_path(ctx)
    if not path:
        return web.json_response({"error": {"message": "no session store"}}, status=404)
    try:
        payload = await asyncio.get_running_loop().run_in_executor(None, lambda: read_usage(path, days))
    except Exception as err:
        logger.exception("[parley] usage read failed")
        return web.json_response({"error": {"type": "server_error", "message": str(err)[:300]}}, status=500)
    return web.json_response(payload)


async def handle_skills(ctx, request):
    from aiohttp import web
    if _unauthorized(ctx, request):
        return web.Response(status=401, text="invalid token")
    try:
        rows = await asyncio.get_running_loop().run_in_executor(None, read_skills)
    except Exception as err:
        logger.exception("[parley] skills read failed")
        return web.json_response({"error": {"type": "server_error", "message": str(err)[:300]}}, status=500)
    return web.json_response({"object": "list", "data": rows})


def register_insights_routes(app, ctx) -> None:
    app.router.add_get("/v1/usage", lambda r: handle_usage(ctx, r))
    app.router.add_get("/v1/skills", lambda r: handle_skills(ctx, r))
