"""Why a scheduled run failed — parley_cron_diagnosis + parley_cron_evidence.

Evidence shapes are the real ones recorded on 2026-12-30 (Hermes' agent.log
lines and its api_request_error hook kwargs), with model, provider, host and
job names made generic. The motivating incident is class (c): the provider
refused the cron model for this account, the run fell back to a local model
whose server was not running, and the run ended in a bare
"RuntimeError: Connection error.".
"""
from __future__ import annotations

import os
import time
from datetime import datetime, timezone

import pytest

from .. import parley_cron_diagnosis as cd
from .. import parley_cron_evidence as ce
from .. import parley_job_runs as runs
from .. import parley_route_jobs as jobs_route
from ..parley_db import ParleyDB

CONN = "RuntimeError: Connection error."
SID = "local-" + "a" * 64
OTHER_SID = "local-" + "b" * 64

# Recorded log lines (agent.log), genericised. Local wall-clock stamps.
INCIDENT_LOG = [
    f"2026-12-30 12:30:58,259 INFO [{SID}] agent.turn_context: conversation turn: session={SID} model=model-a "
    "provider=cloud-provider platform=cron history=0 msg='[IMPORTANT: …'",
    f"2026-12-30 12:30:58,804 WARNING [{SID}] agent.conversation_loop: API call failed (attempt 1/3, not retryable) "
    "error_type=BadRequestError thread=ThreadPoolExecutor-1_0:1 provider=cloud-provider "
    "base_url=https://api.example.test/v1 model=model-a summary=HTTP 400: The 'model-a' model is not supported "
    "when using Codex with a ChatGPT account.",
    f"2026-12-30 12:30:58,805 WARNING [{SID}] agent.fallback_cooldown: Model entitlement rejection: this account "
    "is not entitled to model-a via cloud-provider; treating it as unavailable for this session",
    f"2026-12-30 12:30:58,809 INFO [{SID}] agent.chat_completion_helpers: Fallback to custom:local-fallback/"
    "local-model: clearing primary credential pool (pool_provider=cloud-provider) to prevent cross-provider "
    "contamination",
    f"2026-12-30 12:31:01,280 WARNING [{SID}] agent.conversation_loop: API call failed (attempt 1/3) "
    "error_type=APIConnectionError thread=ThreadPoolExecutor-1_0:1 provider=custom:local-fallback "
    "base_url=http://localhost:8000/v1/ model=local-model summary=Connection error.",
    f"2026-12-30 12:35:49,394 ERROR [{SID}] agent.conversation_loop: API call failed after 3 retries. Connection "
    "error. | provider=custom:local-fallback model=local-model msgs=2 tokens=~25,813",
    "2026-12-30 12:35:49,660 ERROR cron.scheduler: Job 'Example job' failed: RuntimeError: Connection error.",
    "⚠️ Model fallback: model-a via cloud-provider could not respond; using local-model.",  # console-only line
]


def _events(lines):
    return [e for e in (ce.parse_log_line(l) for l in lines) if e]


def _ev(kind, provider, model, ts, **kw):
    return {"ts": ts, "session_id": SID, "kind": kind, "provider": provider, "model": model,
            "base_url": kw.get("base_url", ""), "status": kw.get("status"), "line": kw.get("line", f"{kind} {model}")}


# ── log lines ────────────────────────────────────────────────────────────

def test_log_lines_parse_into_events():
    evs = _events(INCIDENT_LOG)
    kinds = [e["kind"] for e in evs]
    assert kinds == ["turn", "refused", "refused", "fallback", "connect"]
    assert evs[0]["platform"] == "cron" and evs[0]["model"] == "model-a" and evs[0]["session_id"] == SID
    assert evs[1]["status"] == 400 and evs[1]["provider"] == "cloud-provider"
    assert evs[3]["provider"] == "custom:local-fallback" and evs[3]["model"] == "local-model"
    assert evs[4]["base_url"] == "http://localhost:8000/v1/"
    # untimestamped console lines and the scheduler's own line carry no route: ignored
    assert ce.parse_log_line(INCIDENT_LOG[-1]) is None


def test_log_line_timestamps_are_local_wall_clock():
    ev = ce.parse_log_line(INCIDENT_LOG[0])
    assert ev["ts"] == pytest.approx(datetime(2026, 12, 30, 12, 30, 58, 259000).timestamp())


# ── the diagnosis table: one test per class ──────────────────────────────

def test_c_refused_then_fallback_unreachable_is_the_incident():
    d = cd.diagnose(CONN, _events(INCIDENT_LOG))
    assert d["code"] == "model_refused_fallback_unreachable"
    assert d["summary"] == ("cloud-provider no longer serves model-a on this account. The fallback model is not "
                            "answering, so the run could not continue. Change the cron model.")
    assert d["detail"] == "The fallback model local-model (local-fallback) did not answer."
    assert d["fix"] == {"label": "Change the cron model", "setting_key": "cron_model"}
    assert any("not entitled to model-a" in l for l in d["evidence"])
    assert any("Connection error" in l for l in d["evidence"])
    # nothing in the wording calls the fallback broken or asks to start it
    assert "start" not in d["summary"].lower() and "broken" not in d["summary"].lower()


def test_c_for_a_pinned_job_points_at_the_jobs_own_model():
    d = cd.diagnose(CONN, _events(INCIDENT_LOG), pinned=True, job_id="job-1")
    assert d["summary"].endswith("Change this job's model.")
    assert d["fix"] == {"label": "Change this job's model", "job_id": "job-1"}


def test_a_model_refused_alone():
    evs = [_ev("refused", "cloud-provider", "model-a", 1.0, status=400)]
    d = cd.diagnose("RuntimeError: HTTP 400: The 'model-a' model is not supported when using Codex with a "
                    "ChatGPT account.", evs)
    assert d["code"] == "model_refused"
    assert d["summary"].startswith("cloud-provider does not serve model-a on this account")
    assert d["fix"]["setting_key"] == "cron_model"


def test_b_fallback_unreachable_without_a_visible_primary_cause():
    evs = _events([INCIDENT_LOG[0], INCIDENT_LOG[3], INCIDENT_LOG[4]])
    d = cd.diagnose(CONN, evs)
    assert d["code"] == "fallback_unreachable"
    assert "fallback model local-model (local-fallback)" in d["summary"] and "did not answer" in d["summary"]
    assert d["fix"] is None


def test_d_credentials_missing_or_expired():
    hook = ce.event_from_hook("api_request_error", {
        "platform": "cron", "session_id": SID, "provider": "cloud-provider", "model": "model-a",
        "status_code": 401, "reason": "auth_permanent", "ended_at": 5.0,
        "error": {"type": "AuthenticationError", "message": "Error code: 401 - invalid token"}})
    assert hook["kind"] == "auth"
    d = cd.diagnose("RuntimeError: Error code: 401 - invalid token", [hook])
    assert d["code"] == "provider_auth"
    assert "sign-in for cloud-provider is missing or has expired" in d["summary"]
    assert d["summary"].endswith("Sign in to cloud-provider again.")


def test_e_rate_limit_or_quota():
    hook = ce.event_from_hook("api_request_error", {
        "platform": "cron", "session_id": SID, "provider": "cloud-provider", "model": "model-a",
        "status_code": 429, "reason": "rate_limit", "ended_at": 5.0,
        "error": {"type": "RateLimitError", "message": "usage limit reached"}})
    assert hook["kind"] == "rate_limit"
    d = cd.diagnose("RuntimeError: HTTP 429: usage limit reached", [hook])
    assert d["code"] == "rate_limited" and "usage limit" in d["summary"]
    assert d["summary"].endswith("change the cron model.")


def test_f_plain_network_failure_to_the_provider():
    line = (f"2026-12-30 09:00:01,000 WARNING [{SID}] agent.conversation_loop: API call failed (attempt 3/3) "
            "error_type=APIConnectionError thread=T provider=cloud-provider base_url=https://api.example.test/v1 "
            "model=model-a summary=Connection error.")
    d = cd.diagnose(CONN, _events([line]))
    assert d["code"] == "provider_unreachable"
    assert d["summary"].startswith("The run could not reach cloud-provider for model-a.")


def test_nothing_matches_leaves_the_raw_error():
    # no evidence at all
    assert cd.diagnose(CONN, []) is None
    # a failure that is not a model call keeps its own error, whatever the evidence says
    assert cd.diagnose("ValueError: delivery platform 'x' is not a known target", _events(INCIDENT_LOG)) is None
    # evidence with no failure in it (the run's calls answered)
    ok = [_ev("turn", "cloud-provider", "model-a", 1.0), _ev("answered", "cloud-provider", "model-a", 2.0)]
    assert cd.diagnose(CONN, ok) is None
    # an error that answered afterwards was recovered, not the cause
    rec = [_ev("connect", "cloud-provider", "model-a", 1.0), _ev("answered", "cloud-provider", "model-a", 2.0)]
    assert cd.diagnose(CONN, rec) is None


def test_every_rule_has_a_code():
    assert set(cd.DIAGNOSIS_CODES) == {"model_refused_fallback_unreachable", "model_refused", "provider_auth",
                                       "rate_limited", "fallback_unreachable", "provider_unreachable"}


def test_remembered_refusal_explains_a_run_that_only_shows_the_fallback_failing():
    # Hermes may skip a model it already knows is refused without logging the
    # 400 again: the run's own evidence then shows only the fallback failing.
    later = _events([INCIDENT_LOG[3], INCIDENT_LOG[4]])
    earlier = _ev("refused", "cloud-provider", "model-a", 0.5)
    d = cd.diagnose(CONN, later, known_refusals=[earlier], configured_route=("cloud-provider", "model-a"))
    assert d["code"] == "model_refused_fallback_unreachable"
    # a refusal of a DIFFERENT model than the one the job runs on is not used
    d2 = cd.diagnose(CONN, later, known_refusals=[earlier], configured_route=("cloud-provider", "model-b"))
    assert d2["code"] == "fallback_unreachable"


# ── hook events ──────────────────────────────────────────────────────────

def test_hook_kwargs_classify_like_the_log():
    base = {"platform": "cron", "session_id": SID, "provider": "cloud-provider", "model": "model-a", "ended_at": 1.0}
    ent = ce.event_from_hook("api_request_error", {**base, "status_code": 400, "reason": "model_entitlement",
                                                    "error": {"type": "BadRequestError", "message": "HTTP 400"}})
    assert ent["kind"] == "refused" and ent["status"] == 400
    conn = ce.event_from_hook("api_request_error", {**base, "provider": "custom:local-fallback", "model": "local-model",
                                                     "reason": "timeout", "status_code": None,
                                                     "error": {"type": "APIConnectionError", "message": "Connection error."}})
    assert conn["kind"] == "connect"
    ok = ce.event_from_hook("post_api_request", base)
    assert ok["kind"] == "answered"
    d = cd.diagnose(CONN, [ent, {**conn, "ts": 2.0}])
    assert d["code"] == "model_refused_fallback_unreachable"


def test_hooks_ignore_everything_but_cron(monkeypatch):
    store = ce.EvidenceStore()
    monkeypatch.setattr(ce, "STORE", store)
    ce.on_api_request_error(platform="parley", session_id=SID, provider="p", model="m", error={"type": "X"})
    assert store.for_session(SID) == []
    ce.on_api_request_error(platform="cron", session_id=SID, provider="p", model="m",
                            error={"type": "APIConnectionError", "message": "Connection error."})
    assert [e["kind"] for e in store.for_session(SID)] == ["connect"]


def test_store_persists_and_finds_by_execution(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    store = ce.EvidenceStore()
    store.attach_db(db)
    now = time.time()
    store.record(_ev("refused", "cloud-provider", "model-a", now), job_id="job-1", execution_id="exec-1")
    store.record(_ev("connect", "custom:local-fallback", "local-model", now + 1))  # same session → same execution
    for _ in range(3):  # one "answered" per route per run is stored
        store.record(_ev("answered", "other", "model-b", now + 2))
    store.record({**_ev("connect", "x", "y", now - 40 * 86400), "session_id": OTHER_SID})  # past retention
    fresh = ce.EvidenceStore()          # a restart: memory gone, parley.db remains
    fresh.attach_db(db)
    got = fresh.for_execution("exec-1")
    assert [e["kind"] for e in got] == ["refused", "connect", "answered"]
    assert {e["job_id"] for e in got} == {"job-1"}
    assert fresh.for_session(SID) == got
    db.exec("DELETE FROM cron_run_evidence WHERE ts < ?", (now - 30 * 86400,))  # what the periodic prune does
    assert fresh.for_session(OTHER_SID) == []


def test_known_refusal_expires_once_that_model_answers_again(tmp_path):
    store = ce.EvidenceStore()
    store.record(_ev("refused", "cloud-provider", "model-a", 10.0))
    assert store.refusals_for(("cloud-provider", "model-a"), before=20.0)
    assert not store.refusals_for(("cloud-provider", "model-a"), before=5.0)   # not yet refused then
    store.record({**_ev("answered", "cloud-provider", "model-a", 15.0), "session_id": OTHER_SID})
    assert not store.refusals_for(("cloud-provider", "model-a"), before=20.0)


# ── bounded log read ─────────────────────────────────────────────────────

def _write_log(path, start_ts, n, step=1.0, sid=SID):
    lines = []
    for i in range(n):
        t = datetime.fromtimestamp(start_ts + i * step)
        stamp = t.strftime("%Y-%m-%d %H:%M:%S") + f",{t.microsecond // 1000:03d}"
        lines.append(f"{stamp} INFO [{sid}] agent.other: line {i}")
    path.write_text("\n".join(lines) + "\n")
    os.utime(path, (start_ts + n * step, start_ts + n * step))


def test_log_window_reads_only_the_window_across_rotations(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    t0 = datetime(2026, 12, 30, 10, 0, 0).timestamp()
    _write_log(logs / "agent.log.1", t0, 5000)            # older rotation: t0 .. t0+5000
    _write_log(logs / "agent.log", t0 + 5000, 5000)       # current file
    got = ce.read_log_window(t0 + 100, t0 + 104, home=tmp_path)
    assert [l.rsplit(" ", 1)[1] for l in got] == ["100", "101", "102", "103", "104"]
    got = ce.read_log_window(t0 + 4998, t0 + 5001, home=tmp_path)   # straddles the rotation
    assert [l.rsplit(" ", 1)[1] for l in got] == ["4998", "4999", "0", "1"]
    assert ce.read_log_window(t0 + 20000, t0 + 20001, home=tmp_path) == []   # after the end
    assert ce.read_log_window(t0 - 100, t0 - 50, home=tmp_path) == []        # before the oldest line


def test_log_window_is_capped(tmp_path):
    logs = tmp_path / "logs"
    logs.mkdir()
    t0 = datetime(2026, 12, 30, 10, 0, 0).timestamp()
    _write_log(logs / "agent.log", t0, 20000)
    got = ce.read_log_window(t0, t0 + 20000, home=tmp_path, max_bytes=10_000)
    assert 0 < len(got) < 200


# ── the run view ─────────────────────────────────────────────────────────

def _iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


@pytest.fixture()
def isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(ce, "hermes_home", lambda: tmp_path)
    store = ce.EvidenceStore()
    monkeypatch.setattr(ce, "STORE", store)
    monkeypatch.setattr(ce, "expected_session_id", lambda job_id, eid: None)
    ce.clear_cache()
    yield {"home": tmp_path, "store": store}
    ce.clear_cache()


def test_run_view_reports_observed_models_and_the_cause(isolated):
    store = isolated["store"]
    store.record(_ev("refused", "cloud-provider", "model-a", 100.0), job_id="job-1", execution_id="exec-1")
    store.record(_ev("connect", "custom:local-fallback", "local-model", 101.0))
    ex = {"id": "exec-1", "job_id": "job-1", "status": "failed", "started_at": _iso(99.0),
          "finished_at": _iso(120.0), "error": CONN}
    view = runs.run_view(ex, job={"id": "job-1"}, default_model="model-b")
    assert view["model"] == "model-b" and view["model_source"] == "configured"   # before: only the config
    runs.explain_run(view, ex, {"id": "job-1"}, default_route=("cloud-provider", "model-a"))
    assert view["model_source"] == "observed" and view["model"] == "model-a"
    assert view["models_tried"] == [
        {"model": "model-a", "provider": "cloud-provider", "outcome": "refused"},
        {"model": "local-model", "provider": "custom:local-fallback", "outcome": "no answer"}]
    assert view["diagnosis"]["code"] == "model_refused_fallback_unreachable"
    assert view["error"] == CONN   # the raw error is kept beside the cause


def test_run_view_answered_model_wins(isolated):
    store = isolated["store"]
    store.record(_ev("connect", "cloud-provider", "model-a", 100.0), job_id="job-1", execution_id="exec-2")
    store.record(_ev("answered", "other-provider", "model-c", 101.0))
    ex = {"id": "exec-2", "job_id": "job-1", "status": "completed", "started_at": _iso(99.0),
          "finished_at": _iso(120.0), "error": None}
    view = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}, default_model="model-b"), ex, {"id": "job-1"})
    assert view["model"] == "model-c" and view["model_source"] == "observed" and view["diagnosis"] is None


def test_run_view_from_the_log_when_hooks_saw_nothing(isolated):
    logs = isolated["home"] / "logs"
    logs.mkdir()
    (logs / "agent.log").write_text("\n".join(INCIDENT_LOG) + "\n")
    start = datetime(2026, 12, 30, 12, 30, 58).timestamp()
    ex = {"id": "exec-3", "job_id": "job-1", "status": "failed", "started_at": _iso(start),
          "finished_at": _iso(start + 292), "error": CONN}
    view = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"},
                            default_route=("cloud-provider", "model-a"))
    assert view["diagnosis"]["code"] == "model_refused_fallback_unreachable"
    assert view["model"] == "model-a" and view["models_tried"][1]["model"] == "local-model"


def test_unattributed_log_sessions_must_agree(isolated):
    logs = isolated["home"] / "logs"
    logs.mkdir()
    other = [l.replace(SID, OTHER_SID) for l in INCIDENT_LOG[:2]] + [
        f"2026-12-30 12:31:00,000 WARNING [{OTHER_SID}] agent.conversation_loop: API call failed (attempt 3/3) "
        "error_type=APIConnectionError thread=T provider=cloud-provider base_url=https://api.example.test/v1 "
        "model=model-a summary=Connection error."]
    healthy = [f"2026-12-30 12:30:59,000 INFO [local-{'c' * 64}] agent.turn_context: conversation turn: "
               f"session=local-{'c' * 64} model=model-b provider=cloud-provider platform=cron history=0 msg='x'"]
    start = datetime(2026, 12, 30, 12, 30, 58).timestamp()
    ex = {"id": "exec-4", "job_id": "job-1", "status": "failed", "started_at": _iso(start),
          "finished_at": _iso(start + 292), "error": CONN}
    # Two failing sessions that agree, plus a healthy one that gets no vote → diagnosed.
    (logs / "agent.log").write_text("\n".join(INCIDENT_LOG + [l.replace(SID, OTHER_SID) for l in INCIDENT_LOG]
                                              + healthy) + "\n")
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    assert v["diagnosis"]["code"] == "model_refused_fallback_unreachable"
    assert v["model_source"] == "configured"   # which session was ours is unknown: no model claimed
    # Two failing sessions that disagree → no diagnosis.
    ce.clear_cache()
    (logs / "agent.log").write_text("\n".join(INCIDENT_LOG + other) + "\n")
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    assert v["diagnosis"] is None


def test_delivery_diagnosis_for_a_failure_card(isolated, monkeypatch):
    store = isolated["store"]
    store.record(_ev("refused", "cloud-provider", "model-a", 100.0), job_id="job-1", execution_id="exec-5")
    store.record(_ev("connect", "custom:local-fallback", "local-model", 101.0))
    import cron.executions as cex
    import cron.jobs as cjobs
    monkeypatch.setattr(cex, "latest_execution", lambda jid: {
        "id": "exec-5", "job_id": jid, "status": "running", "started_at": _iso(99.0), "finished_at": None})
    monkeypatch.setattr(cjobs, "get_job", lambda jid: {"id": jid, "model": None})
    monkeypatch.setattr(runs, "_configured_route", lambda job, dr: ("cloud-provider", "model-a"))
    body = "⚠️ Cron 'Example job' failed: Connection error. See the full run with `hermes cron runs job-1`."
    d = runs.delivery_diagnosis({"task_name": "Example job", "job_id": "job-1", "body": body})
    assert d and d["code"] == "model_refused_fallback_unreachable"
    assert runs.delivery_diagnosis({"task_name": "x", "job_id": "job-1", "body": "All done, 3 new emails."}) is None


def test_manual_run_notice_says_the_cause():
    run = {"job_id": "j1", "status": "failed", "duration_ms": 9000, "error": CONN, "delivery": {"status": "none"},
           "diagnosis": {"code": "model_refused", "summary": "cloud-provider does not serve model-a on this account."}}
    assert runs.run_finished_notice({"name": "R"}, run)["body"] == \
        "❌ Manual run failed in 9s: cloud-provider does not serve model-a on this account."


# ── same cause across jobs ───────────────────────────────────────────────

def _job_view(i, status="succeeded", diagnosis=None, error=None):
    return {"id": f"job-{i}", "name": f"Job {i}",
            "last_run": {"status": status, "diagnosis": diagnosis, "error": error}}


def test_seven_of_fifteen_failing_for_the_same_reason_is_one_group(monkeypatch):
    diag = cd.diagnose(CONN, _events(INCIDENT_LOG))
    views = [_job_view(i, "failed", diag, CONN) if i < 7 else _job_view(i) for i in range(15)]
    starts = {f"job-{i}": f"2026-12-28T0{i}:00:00+00:00" for i in range(7)}
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: starts.get(jid))
    groups = jobs_route._failure_groups(views)
    assert len(groups) == 1
    g = groups[0]
    assert g["count"] == 7 and g["code"] == "model_refused_fallback_unreachable"
    assert g["title"] == "7 scheduled jobs are failing for the same reason"
    assert g["summary"] == diag["summary"] and g["fix"] == {"label": "Change the cron model", "setting_key": "cron_model"}
    assert g["job_ids"] == [f"job-{i}" for i in range(7)] and g["job_names"][0] == "Job 0"
    assert g["since"] == "2026-12-28T00:00:00+00:00"
    assert [v["failure_group"] for v in views] == [g["id"]] * 7 + [None] * 8


def test_same_raw_error_groups_and_one_job_does_not(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    views = [_job_view(0, "failed", None, CONN), _job_view(1, "failed", None, " RuntimeError:  Connection error. "),
             _job_view(2, "failed", None, "ValueError: something else")]
    groups = jobs_route._failure_groups(views)
    assert len(groups) == 1 and groups[0]["code"] is None and groups[0]["summary"] == CONN
    assert groups[0]["job_ids"] == ["job-0", "job-1"] and views[2]["failure_group"] is None


def test_groups_clear_when_the_jobs_succeed_again(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    views = [_job_view(i) for i in range(15)]
    assert jobs_route._failure_groups(views) == []
    assert all(v["failure_group"] is None for v in views)


def test_pinned_jobs_fix_is_not_offered_fleet_wide(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    diag = cd.diagnose(CONN, _events(INCIDENT_LOG), pinned=True, job_id="job-0")
    groups = jobs_route._failure_groups([_job_view(0, "failed", diag, CONN), _job_view(1, "failed", diag, CONN)])
    assert groups[0]["fix"] is None
