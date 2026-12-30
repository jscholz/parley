"""Why did a scheduled run fail? — the ONE place that turns evidence into a cause.

Motivating incident: the provider stopped serving the cron-wide model on the
owner's account; Hermes fell back to a local model whose server was not
running, and every run ended with only ``RuntimeError: Connection error.``
For two days the chat notices and Settings › Tasks said "Connection error"
while the cause (an entitlement rejection one line earlier in the log) was
never shown.

This module is pure (no I/O): it takes the run's final error plus a list of
normalised evidence events (``parley_cron_evidence`` collects them — from
the plugin's own ``api_request_error`` / ``post_api_request`` hooks while
the run happens, or from a bounded read of Hermes' own log file for runs
that predate the hooks) and returns a ``diagnosis`` dict, or ``None`` when
the evidence does not support one. ``None`` means the UI shows the raw
error exactly as before — a cause is never invented.

Evidence event (dict)::

    {"ts": float, "session_id": str, "kind": EVENT_KIND, "provider": str,
     "model": str, "base_url": str, "status": int|None, "line": str}

EVENT_KIND is one of ``turn`` (the run started on this route), ``answered``
(a model call on this route succeeded), ``refused`` (the provider said this
account cannot use the model), ``auth`` (credentials missing/expired),
``rate_limit`` (usage limit / quota), ``connect`` (no answer: connection
refused / timed out), ``fallback`` (the run switched to this route),
``error`` (any other model-call failure).

Diagnosis (the wire shape, also documented for iOS)::

    {"code": str, "summary": str, "detail": str|None,
     "fix": {"label": str, "setting_key"?: str, "job_id"?: str} | None,
     "evidence": [str, ...]}

Add a class by appending to ``_RULES`` (each has a unit test).
"""
from __future__ import annotations

import hashlib
import re
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

EVENT_KINDS = frozenset({"turn", "answered", "refused", "auth", "rate_limit", "connect", "fallback", "error"})

# The settings row that resolves "the cron model is wrong" (parley_route_settings).
CRON_MODEL_SETTING = "cron_model"

# A failed run is only diagnosed when its final error is the kind a model
# call produces. A job that failed in a tool, a script or delivery keeps its
# own error even if an unrelated model hiccup was recovered along the way.
_MODEL_CALL_ERROR_RE = re.compile(
    r"connection error|apiconnectionerror|connecterror|connection refused|timed out|timeout"
    r"|rate.?limit|\b429\b|quota|usage limit|insufficient|\b401\b|\b403\b|unauthori[sz]ed|forbidden"
    r"|authentication|not supported when using|not entitled|model_not_found|api call failed",
    re.IGNORECASE,
)

_MAX_EVIDENCE_LINES = 6
_EVIDENCE_LINE_CHARS = 300


def is_model_call_error(error: Optional[str]) -> bool:
    return bool(error) and bool(_MODEL_CALL_ERROR_RE.search(str(error)))


# ── names ────────────────────────────────────────────────────────────────

def provider_label(provider: str) -> str:
    """Human name for a provider slug: Hermes' own label table when it is
    importable, else the slug (a named custom endpoint shows its name)."""
    slug = (provider or "").strip()
    if not slug:
        return "the provider"
    if slug.lower().startswith("custom:"):
        return slug.split(":", 1)[1] or slug
    try:
        from hermes_cli.models import provider_label as _hermes_label
        label = str(_hermes_label(slug) or "").strip()
        if label:
            return label
    except Exception:
        pass
    return slug


def _route(ev: Dict[str, Any]) -> Tuple[str, str]:
    return (str(ev.get("provider") or "").strip().lower(), str(ev.get("model") or "").strip())


# ── facts: what the evidence says, independent of wording ────────────────

class _Facts:
    """The evidence folded into routes in the order they were tried."""

    def __init__(self, events: Sequence[Dict[str, Any]]):
        evs = sorted((e for e in events if isinstance(e, dict) and e.get("kind") in EVENT_KINDS),
                     key=lambda e: float(e.get("ts") or 0))
        self.events = evs
        self.order: List[Tuple[str, str]] = []
        self.kinds: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
        for ev in evs:
            r = _route(ev)
            if not r[1] and ev.get("kind") != "connect":
                continue
            if r not in self.kinds:
                self.kinds[r] = []
                self.order.append(r)
            self.kinds[r].append(ev)
        self.fallback_routes = [_route(e) for e in evs if e.get("kind") == "fallback"]
        turn = next((e for e in evs if e.get("kind") == "turn"), None)
        non_fb = [r for r in self.order if r not in self.fallback_routes]
        self.primary: Optional[Tuple[str, str]] = _route(turn) if turn else (non_fb[0] if non_fb else None)

    def has(self, route: Optional[Tuple[str, str]], kind: str) -> bool:
        return route is not None and any(e.get("kind") == kind for e in self.kinds.get(route, []))

    def first(self, kind: str, *, exclude: Optional[Tuple[str, str]] = None) -> Optional[Dict[str, Any]]:
        for ev in self.events:
            if ev.get("kind") == kind and _route(ev) != exclude:
                return ev
        return None

    def answered_after(self, ev: Dict[str, Any]) -> bool:
        return any(e.get("kind") == "answered" and _route(e) == _route(ev)
                   and float(e.get("ts") or 0) >= float(ev.get("ts") or 0) for e in self.events)

    def unreachable_other(self, not_route: Optional[Tuple[str, str]]) -> Optional[Dict[str, Any]]:
        """A route other than ``not_route`` that never answered and failed to connect."""
        for r in self.order:
            if r == not_route:
                continue
            if self.has(r, "connect") and not self.has(r, "answered"):
                return next(e for e in reversed(self.kinds[r]) if e.get("kind") == "connect")
        return None


def _evidence_lines(facts: _Facts, kinds: Iterable[str]) -> List[str]:
    want = set(kinds)
    out: List[str] = []
    seen = set()
    for ev in facts.events:
        if ev.get("kind") not in want:
            continue
        line = " ".join(str(ev.get("line") or "").split())[:_EVIDENCE_LINE_CHARS]
        if not line or line in seen:
            continue
        seen.add(line)
        out.append(line)
        if len(out) >= _MAX_EVIDENCE_LINES:
            break
    return out


def _change_model_fix(pinned: bool, job_id: Optional[str]) -> Dict[str, Any]:
    if pinned and job_id:
        return {"label": "Change this job's model", "job_id": job_id}
    return {"label": "Change the cron model", "setting_key": CRON_MODEL_SETTING}


def _what_to_change(pinned: bool) -> str:
    return "Change this job's model." if pinned else "Change the cron model."


# ── the table ────────────────────────────────────────────────────────────
# Each rule: (code, match(facts) -> context|None, render(context, pinned, job_id) -> dict).
# First match wins; order = most specific first.

def _m_refused_then_fallback_down(f: _Facts):
    refused = f.first("refused")
    if not refused or f.answered_after(refused):
        return None
    down = f.unreachable_other(_route(refused))
    return (refused, down) if down else None


def _r_refused_then_fallback_down(ctx, pinned, job_id, f):
    refused, down = ctx
    p = provider_label(refused.get("provider") or "")
    fb = down.get("model") or "the fallback model"
    return {
        "summary": (f"{p} no longer serves {refused.get('model')} on this account. The fallback model is "
                    f"not answering, so the run could not continue. {_what_to_change(pinned)}"),
        "detail": f"The fallback model {fb} ({provider_label(down.get('provider') or '')}) did not answer.",
        "fix": _change_model_fix(pinned, job_id),
        "evidence": _evidence_lines(f, ("refused", "fallback", "connect")),
    }


def _m_refused(f: _Facts):
    refused = f.first("refused")
    return refused if refused and not f.answered_after(refused) else None


def _r_refused(refused, pinned, job_id, f):
    p = provider_label(refused.get("provider") or "")
    return {
        "summary": f"{p} does not serve {refused.get('model')} on this account, so the run could not continue. "
                   f"{_what_to_change(pinned)}",
        "detail": None,
        "fix": _change_model_fix(pinned, job_id),
        "evidence": _evidence_lines(f, ("refused", "fallback", "error")),
    }


def _m_auth(f: _Facts):
    ev = f.first("auth")
    return ev if ev and not f.answered_after(ev) else None


def _r_auth(ev, pinned, job_id, f):
    p = provider_label(ev.get("provider") or "")
    return {
        "summary": (f"The sign-in for {p} is missing or has expired, so the run could not use "
                    f"{ev.get('model') or 'its model'}. Sign in to {p} again."),
        "detail": None,
        "fix": None,
        "evidence": _evidence_lines(f, ("auth", "fallback", "connect")),
    }


def _m_rate_limit(f: _Facts):
    ev = f.first("rate_limit")
    return ev if ev and not f.answered_after(ev) else None


def _r_rate_limit(ev, pinned, job_id, f):
    p = provider_label(ev.get("provider") or "")
    return {
        "summary": (f"{p} turned the run away because the account's usage limit was reached. It should work "
                    f"again once the limit resets, or {_what_to_change(pinned)[0].lower()}{_what_to_change(pinned)[1:]}"),
        "detail": None,
        "fix": _change_model_fix(pinned, job_id),
        "evidence": _evidence_lines(f, ("rate_limit", "fallback", "connect")),
    }


def _m_fallback_down(f: _Facts):
    """The run moved to a fallback route (a ``fallback`` event, or a route
    other than the one it started on) and that route never answered. The
    primary's own failure is not in the evidence."""
    if not f.fallback_routes and len(f.order) < 2:
        return None
    for r in (f.fallback_routes or [x for x in f.order if x != f.primary]):
        if (r in f.fallback_routes or r != f.primary) and f.has(r, "connect") and not f.has(r, "answered"):
            return next(e for e in reversed(f.kinds[r]) if e.get("kind") == "connect")
    return None


def _r_fallback_down(ev, pinned, job_id, f):
    fb = ev.get("model") or "the fallback model"
    return {
        "summary": (f"The run switched to the fallback model {fb} ({provider_label(ev.get('provider') or '')}), "
                    f"which did not answer, so the run could not continue."),
        "detail": f"The fallback model {fb} did not answer.",
        "fix": None,
        "evidence": _evidence_lines(f, ("fallback", "connect", "error")),
    }


def _m_network(f: _Facts):
    ev = f.first("connect")
    return ev if ev and not f.answered_after(ev) else None


def _r_network(ev, pinned, job_id, f):
    p = provider_label(ev.get("provider") or "")
    model = ev.get("model")
    return {
        "summary": (f"The run could not reach {p}{f' for {model}' if model else ''}. The job will try again "
                    f"at its next scheduled time."),
        "detail": None,
        "fix": None,
        "evidence": _evidence_lines(f, ("connect", "error")),
    }


_RULES: List[Tuple[str, Callable[[_Facts], Any], Callable[..., Dict[str, Any]]]] = [
    ("model_refused_fallback_unreachable", _m_refused_then_fallback_down, _r_refused_then_fallback_down),
    ("model_refused", _m_refused, _r_refused),
    ("provider_auth", _m_auth, _r_auth),
    ("rate_limited", _m_rate_limit, _r_rate_limit),
    ("fallback_unreachable", _m_fallback_down, _r_fallback_down),
    ("provider_unreachable", _m_network, _r_network),
]

DIAGNOSIS_CODES = tuple(code for code, _m, _r in _RULES)


def diagnose(error: Optional[str], events: Sequence[Dict[str, Any]], *, pinned: bool = False,
             job_id: Optional[str] = None,
             known_refusals: Optional[Sequence[Dict[str, Any]]] = None,
             configured_route: Optional[Tuple[str, str]] = None) -> Optional[Dict[str, Any]]:
    """Diagnosis for one failed run, or None (→ show the raw error).

    ``known_refusals``: earlier ``refused`` events for this process, used
    only when the run's own evidence shows the fallback failing but not WHY
    it fell back, and the refusal names the run's configured route — Hermes
    may skip a model it already knows is refused without logging the 400
    again. ``configured_route`` is the (provider, model) the job resolves to.
    """
    if not is_model_call_error(error):
        return None
    evs = list(events or [])
    if known_refusals and configured_route and not any(e.get("kind") == "refused" for e in evs):
        cp, cm = (configured_route[0] or "").lower(), configured_route[1] or ""
        for ref in known_refusals:
            if _route(ref) == (cp, cm) and any(e.get("kind") in ("connect", "fallback") for e in evs):
                first_ts = min((float(e.get("ts") or 0) for e in evs), default=0.0)
                evs.append({**ref, "ts": min(float(ref.get("ts") or 0), first_ts - 0.001)})
                break
    if not evs:
        return None
    facts = _Facts(evs)
    for code, match, render in _RULES:
        ctx = match(facts)
        if ctx is None:
            continue
        out = render(ctx, pinned, job_id, facts)
        return {"code": code, **out}
    return None


# ── what the run actually ran on ─────────────────────────────────────────

_OUTCOME = {"answered": "answered", "refused": "refused", "connect": "no answer", "auth": "sign-in failed",
            "rate_limit": "usage limit", "error": "failed"}


def models_tried(events: Sequence[Dict[str, Any]]) -> List[Dict[str, str]]:
    """[{model, provider, outcome}] in the order the run tried them.
    ``outcome`` is the route's final word: answered beats an earlier error."""
    facts = _Facts(events or [])
    out: List[Dict[str, str]] = []
    for r in facts.order:
        if not r[1]:
            continue
        kinds = [e.get("kind") for e in facts.kinds[r]]
        if "answered" in kinds:
            outcome = "answered"
        else:
            last = next((k for k in reversed(kinds) if k in _OUTCOME), None)
            outcome = _OUTCOME.get(last or "", "tried")
        out.append({"model": r[1], "provider": r[0], "outcome": outcome})
    return out


def observed_model(tried: Sequence[Dict[str, str]]) -> Optional[str]:
    """The model that last answered, else the first one tried; None without evidence."""
    for m in reversed(list(tried)):
        if m.get("outcome") == "answered":
            return m.get("model") or None
    return (tried[0].get("model") or None) if tried else None


# ── same cause across jobs ───────────────────────────────────────────────

def _raw_key(error: str) -> str:
    return " ".join(str(error or "").split()).strip().lower()


def failure_groups(views: Sequence[Dict[str, Any]], *, min_jobs: int = 2) -> List[Dict[str, Any]]:
    """Group jobs whose LATEST run failed for the same reason: the same
    diagnosis (code + summary) or, undiagnosed, the same raw error. Only
    groups of ``min_jobs`` or more are returned — one job's failure is
    shown on its own row. Each group::

        {"id", "code"|None, "title", "summary", "detail", "fix", "evidence",
         "count", "job_ids", "job_names", "since"}

    ``since`` is filled in by the caller (it needs run history)."""
    buckets: Dict[str, Dict[str, Any]] = {}
    for v in views:
        run = v.get("last_run") if isinstance(v.get("last_run"), dict) else None
        if not run or run.get("status") != "failed":
            continue
        diag = run.get("diagnosis") if isinstance(run.get("diagnosis"), dict) else None
        if diag:
            key = f"d:{diag.get('code')}:{diag.get('summary')}"
        elif run.get("error"):
            key = f"e:{_raw_key(run['error'])}"
        else:
            continue
        b = buckets.get(key)
        if b is None:
            b = buckets[key] = {"diag": diag, "error": run.get("error"), "views": []}
        b["views"].append(v)
    out: List[Dict[str, Any]] = []
    for key, b in buckets.items():
        if len(b["views"]) < min_jobs:
            continue
        n = len(b["views"])
        diag = b["diag"]
        fix = diag.get("fix") if diag else None
        if fix and fix.get("job_id"):
            fix = None  # "change this job's model" is per job — the banner cannot offer one job's fix
        gid = hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]
        out.append({
            "id": gid,
            "code": diag.get("code") if diag else None,
            "title": f"{n} scheduled jobs are failing for the same reason",
            "summary": diag.get("summary") if diag else str(b["error"]),
            "detail": diag.get("detail") if diag else None,
            "fix": fix,
            "evidence": list(diag.get("evidence") or []) if diag else [],
            "count": n,
            "job_ids": [str(v.get("id")) for v in b["views"]],
            "job_names": [str(v.get("name") or v.get("id")) for v in b["views"]],
            "since": None,
        })
    out.sort(key=lambda g: -g["count"])
    return out
