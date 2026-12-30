"""Why did a scheduled run fail? — the ONE place that turns evidence into a cause.

Motivating incident (2026-12-30): the provider stopped serving the cron-wide
model on the owner's account; Hermes fell back to a local model whose server
was not running, and every run ended with only ``RuntimeError: Connection
error.`` For two days the chat notices and Settings › Tasks said "Connection
error" while the cause was never shown.

Pure (no I/O). Input: the run's final error string and the evidence events
``parley_cron_evidence`` captured for THAT run (Hermes' ``api_request_error``
hook, one event per failed model call). Output: a ``diagnosis`` dict, or
``None`` — and ``None`` means the UI shows the raw error exactly as before.
A cause is never invented.

Evidence event (a closed set of fields — nothing from an error body, a URL
path/query/userinfo, a header or a prompt ever gets here)::

    {"ts": float, "kind": "refused"|"auth"|"rate_limit"|"connect"|"error",
     "provider": str, "model": str, "host": "scheme://host[:port]",
     "status": int|None, "reason": str}

Diagnosis (wire shape)::

    {"code": str, "summary": str, "detail": str|None,
     "fix": {"label": str, "setting_key"?: str, "job_id"?: str} | None,
     "evidence": [str, ...]}      # sentences composed here from the fields

Only the END of the run decides: the last failed call names the route that
finally failed, and the run's own final error must be that same kind of
failure (refused / sign-in / usage limit / no answer). An earlier refusal counts only when every later failure is on
a different route (the run moved to a fallback and that never recovered).
Add a class by appending to ``_RULES`` (each has a unit test).
"""
from __future__ import annotations

import hashlib
import re
import time
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

EVENT_KINDS = frozenset({"refused", "auth", "rate_limit", "connect", "error"})

# The settings row that resolves "the cron model is wrong" (parley_route_settings).
CRON_MODEL_SETTING = "cron_model"

# A failed run is diagnosed only when its final error is the kind a failed
# model call produces …
_MODEL_CALL_ERROR_RE = re.compile(
    r"connection error|apiconnectionerror|connecterror|connection refused|timed out|timeout"
    r"|rate.?limit|\b429\b|quota|usage limit|insufficient|\b401\b|\b403\b|unauthori[sz]ed|forbidden"
    r"|authentication|not supported when using|not entitled|model_not_found|api call failed",
    re.IGNORECASE,
)
# … and not one of the shapes that merely CONTAIN such words: a script or
# tool's own failure, the inactivity watchdog, an interrupted/cancelled run.
_NOT_A_MODEL_FAILURE_RE = re.compile(
    r"script timed out|no model was invoked|idle for \d+s|operation interrupted|interrupted|cancel+ed"
    r"|turn abandoned|\[cron_failure\]|the job stalled|produced empty response",
    re.IGNORECASE,
)
# The kind of failure the final error text itself names. A diagnosis needs it
# to AGREE with the last recorded failed call — a run that recovered and then
# ended on something else (another status, an empty answer) is not explained
# by an earlier failure, however recent.
_ERROR_KIND_RES = (
    ("refused", re.compile(r"not supported when using|not entitled|model_not_found", re.IGNORECASE)),
    ("auth", re.compile(r"\b40[13]\b|unauthori[sz]ed|forbidden|authentication|sign-?in", re.IGNORECASE)),
    ("rate_limit", re.compile(r"\b429\b|\b402\b|rate.?limit|quota|usage limit|insufficient", re.IGNORECASE)),
    ("connect", re.compile(r"connection error|apiconnectionerror|connecterror|connection refused|timed out|timeout",
                           re.IGNORECASE)),
)

# The final failed call must be this close to the run's end to be its cause.
_END_WINDOW_S = 300.0
_MAX_EVIDENCE = 6


def is_model_call_error(error: Optional[str]) -> bool:
    text = str(error or "")
    return bool(text) and bool(_MODEL_CALL_ERROR_RE.search(text)) and not _NOT_A_MODEL_FAILURE_RE.search(text)


def error_kind(error: Optional[str]) -> Optional[str]:
    """refused | auth | rate_limit | connect for a model-call failure text, else None."""
    if not is_model_call_error(error):
        return None
    text = str(error)
    return next((kind for kind, rx in _ERROR_KIND_RES if rx.search(text)), None)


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


_KIND_WORDS = {"refused": "refused for this account", "auth": "sign-in rejected", "rate_limit": "usage limit reached",
               "connect": "did not answer", "error": "failed"}


def evidence_sentence(ev: Dict[str, Any]) -> str:
    """One plain sentence from an event's own fields — never provider text."""
    t = time.strftime("%H:%M:%S", time.localtime(float(ev.get("ts") or 0)))
    where = f" at {ev['host']}" if ev.get("host") else ""
    code = f" (HTTP {ev['status']})" if ev.get("status") else ""
    return (f"{t} — {ev.get('model') or 'model'} via {provider_label(ev.get('provider') or '')}{where}: "
            f"{_KIND_WORDS.get(str(ev.get('kind')), 'failed')}{code}")


def _evidence(events: Sequence[Dict[str, Any]]) -> List[str]:
    out: List[str] = []
    last_key = None
    for ev in events:
        key = (ev.get("kind"), _route(ev))
        if key == last_key:
            continue  # retries of the same failure say nothing new
        last_key = key
        out.append(evidence_sentence(ev))
    return out[-_MAX_EVIDENCE:]


def _change_model_fix(pinned: bool, job_id: Optional[str]) -> Dict[str, Any]:
    if pinned and job_id:
        return {"label": "Change this job's model", "job_id": job_id}
    return {"label": "Change the cron model", "setting_key": CRON_MODEL_SETTING}


def _what_to_change(pinned: bool) -> str:
    return "Change this job's model." if pinned else "Change the cron model."


# ── the table ────────────────────────────────────────────────────────────
# match(events, last) -> context | None;  render(context, pinned, job_id) -> dict.
# ``events`` are the run's failed calls in time order; ``last`` the final one.

def _earlier_refusal_on_other_route(events, last):
    """A refusal of another route, with every failure after it on routes
    other than the refused one (the run moved on and never came back)."""
    for i, ev in enumerate(events):
        if ev.get("kind") != "refused" or _route(ev) == _route(last):
            continue
        if all(_route(e) != _route(ev) for e in events[i + 1:]):
            return ev
    return None


def _m_refused_then_fallback_down(events, last):
    if last.get("kind") != "connect":
        return None
    refused = _earlier_refusal_on_other_route(events, last)
    return (refused, last) if refused else None


def _r_refused_then_fallback_down(ctx, pinned, job_id):
    refused, down = ctx
    p = provider_label(refused.get("provider") or "")
    fb = down.get("model") or "the fallback model"
    return {
        "summary": (f"{p} no longer serves {refused.get('model')} on this account. The fallback model is "
                    f"not answering, so the run could not continue. {_what_to_change(pinned)}"),
        "detail": f"The fallback model {fb} ({provider_label(down.get('provider') or '')}) did not answer.",
        "fix": _change_model_fix(pinned, job_id),
    }


def _m_refused(events, last):
    return last if last.get("kind") == "refused" else None


def _r_refused(ev, pinned, job_id):
    return {
        "summary": (f"{provider_label(ev.get('provider') or '')} does not serve {ev.get('model')} on this account, "
                    f"so the run could not continue. {_what_to_change(pinned)}"),
        "detail": None, "fix": _change_model_fix(pinned, job_id),
    }


def _m_auth(events, last):
    return last if last.get("kind") == "auth" else None


def _r_auth(ev, pinned, job_id):
    p = provider_label(ev.get("provider") or "")
    return {
        "summary": (f"The sign-in for {p} is missing or has expired, so the run could not use "
                    f"{ev.get('model') or 'its model'}. Sign in to {p} again."),
        "detail": None, "fix": None,
    }


def _m_rate_limit(events, last):
    return last if last.get("kind") == "rate_limit" else None


def _r_rate_limit(ev, pinned, job_id):
    change = _what_to_change(pinned)
    return {
        "summary": (f"{provider_label(ev.get('provider') or '')} turned the run away because the account's usage "
                    f"limit was reached. It should work again once the limit resets, or {change[0].lower()}{change[1:]}"),
        "detail": None, "fix": _change_model_fix(pinned, job_id),
    }


def _m_fallback_down(events, last):
    """The final failures are on a route other than the one the run first
    failed on, and the first route's failure was not a refusal."""
    if last.get("kind") != "connect" or not events or _route(events[0]) == _route(last):
        return None
    return last


def _r_fallback_down(ev, pinned, job_id):
    fb = ev.get("model") or "the fallback model"
    return {
        "summary": (f"The run switched to the fallback model {fb} ({provider_label(ev.get('provider') or '')}), "
                    f"which did not answer, so the run could not continue."),
        "detail": f"The fallback model {fb} did not answer.", "fix": None,
    }


def _m_network(events, last):
    return last if last.get("kind") == "connect" else None


def _r_network(ev, pinned, job_id):
    model = ev.get("model")
    return {
        "summary": (f"The run could not reach {provider_label(ev.get('provider') or '')}"
                    f"{f' for {model}' if model else ''}. The job will try again at its next scheduled time."),
        "detail": None, "fix": None,
    }


_RULES: List[Tuple[str, Callable[..., Any], Callable[..., Dict[str, Any]]]] = [
    ("model_refused_fallback_unreachable", _m_refused_then_fallback_down, _r_refused_then_fallback_down),
    ("model_refused", _m_refused, _r_refused),
    ("provider_auth", _m_auth, _r_auth),
    ("rate_limited", _m_rate_limit, _r_rate_limit),
    ("fallback_unreachable", _m_fallback_down, _r_fallback_down),
    ("provider_unreachable", _m_network, _r_network),
]

DIAGNOSIS_CODES = tuple(code for code, _m, _r in _RULES)


def diagnose(error: Optional[str], events: Sequence[Dict[str, Any]], *, pinned: bool = False,
             job_id: Optional[str] = None, finished_at: Optional[float] = None) -> Optional[Dict[str, Any]]:
    """Diagnosis for one FAILED run from its own events, or None (→ raw error)."""
    final_kind = error_kind(error)
    if final_kind is None:
        return None
    evs = sorted((e for e in events or () if isinstance(e, dict) and e.get("kind") in EVENT_KINDS),
                 key=lambda e: float(e.get("ts") or 0))
    if not evs:
        return None
    last = evs[-1]
    if last.get("kind") != final_kind:
        return None  # the run ended on a different failure than the last one recorded
    if finished_at is not None and finished_at - float(last.get("ts") or 0) > _END_WINDOW_S:
        return None  # the last failed call was long before the end: something else ended the run
    for code, match, render in _RULES:
        ctx = match(evs, last)
        if ctx is not None:
            return {"code": code, **render(ctx, pinned, job_id), "evidence": _evidence(evs)}
    return None


# ── what the run tried ───────────────────────────────────────────────────

_OUTCOME = {"refused": "refused", "connect": "no answer", "auth": "sign-in failed",
            "rate_limit": "usage limit", "error": "failed"}


def models_tried(events: Sequence[Dict[str, Any]]) -> List[Dict[str, str]]:
    """[{model, provider, outcome}] for every route a FAILED run tried, in
    order, with that route's last failure as its outcome."""
    order: List[Tuple[str, str]] = []
    last_kind: Dict[Tuple[str, str], str] = {}
    for ev in sorted(events or (), key=lambda e: float(e.get("ts") or 0)):
        r = _route(ev)
        if not r[1] or ev.get("kind") not in EVENT_KINDS:
            continue
        if r not in last_kind:
            order.append(r)
        last_kind[r] = str(ev.get("kind"))
    return [{"model": r[1], "provider": r[0], "outcome": _OUTCOME.get(last_kind[r], "failed")} for r in order]


# ── same cause across jobs ───────────────────────────────────────────────

def _raw_key(error: str) -> str:
    return " ".join(str(error or "").split()).strip().lower()


def _is_live(v: Dict[str, Any]) -> bool:
    """Only jobs that will run again can keep a failure notice up."""
    return bool(v.get("enabled", True)) and str(v.get("state") or "") not in ("paused", "completed", "done", "error")


def failure_groups(views: Sequence[Dict[str, Any]], *, min_jobs: int = 2) -> List[Dict[str, Any]]:
    """Group live jobs whose LATEST run failed for the same reason: the same
    diagnosis (code + summary) or, undiagnosed, the same raw error. Groups of
    ``min_jobs`` or more only. ``since`` is filled in by the caller."""
    buckets: Dict[str, Dict[str, Any]] = {}
    for v in views:
        run = v.get("last_run") if isinstance(v.get("last_run"), dict) else None
        if not run or run.get("status") != "failed" or not _is_live(v):
            continue
        diag = run.get("diagnosis") if isinstance(run.get("diagnosis"), dict) else None
        if diag:
            key = f"d:{diag.get('code')}:{diag.get('summary')}"
        elif run.get("error"):
            key = f"e:{_raw_key(run['error'])}"
        else:
            continue
        b = buckets.setdefault(key, {"diag": diag, "error": run.get("error"), "views": []})
        b["views"].append(v)
    out: List[Dict[str, Any]] = []
    for key, b in buckets.items():
        if len(b["views"]) < min_jobs:
            continue
        n = len(b["views"])
        diag = b["diag"]
        fix = diag.get("fix") if diag else None
        if fix and fix.get("job_id"):
            fix = None  # "change this job's model" is per job — the notice cannot offer one job's fix
        out.append({
            "id": hashlib.sha1(key.encode("utf-8")).hexdigest()[:12],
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
