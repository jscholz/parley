"""Why a scheduled run failed — parley_cron_diagnosis + parley_cron_evidence.

Evidence is what Hermes' ``api_request_error`` hook hands the plugin for a
cron run's failed model calls (recorded shapes from 2026-12-30, names made
generic). The motivating incident is class (c): the provider refused the cron
model for this account, the run fell back to a local model that was not
answering, and the run ended in a bare "RuntimeError: Connection error.".
"""
from __future__ import annotations

import json
import logging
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
T0 = time.time() - 3600   # recent: older rows are pruned (30-day retention)


def _hook(provider, model, ts, *, reason="", status=None, etype="", message="", base_url="", platform="cron", sid=SID):
    return {"platform": platform, "session_id": sid, "provider": provider, "model": model, "base_url": base_url,
            "status_code": status, "reason": reason, "ended_at": ts,
            "error": {"type": etype, "message": message}}


REFUSED = dict(reason="model_entitlement", status=400, etype="BadRequestError",
               message="HTTP 400: The 'model-a' model is not supported when using Codex with a ChatGPT account.")
NO_ANSWER = dict(reason="timeout", etype="APIConnectionError", message="Connection error.")


def _incident(t=T0):
    return [ce.event_from_hook(_hook("cloud-provider", "model-a", t, base_url="https://api.example.test/v1", **REFUSED))] + [
        ce.event_from_hook(_hook("custom:local-fallback", "local-model", t + 3 + i, base_url="http://localhost:8000/v1/",
                                 **NO_ANSWER)) for i in range(3)]


# ── the diagnosis table: one test per class ──────────────────────────────

def test_c_refused_then_fallback_unreachable_is_the_incident():
    d = cd.diagnose(CONN, _incident(), finished_at=T0 + 10)
    assert d["code"] == "model_refused_fallback_unreachable"
    assert d["summary"] == ("cloud-provider no longer serves model-a on this account. The fallback model is not "
                            "answering, so the run could not continue. Change the cron model.")
    assert d["detail"] == "The fallback model local-model (local-fallback) did not answer."
    assert d["fix"] == {"label": "Change the cron model", "setting_key": "cron_model"}
    assert "start" not in d["summary"].lower() and "broken" not in d["summary"].lower()
    # evidence: plugin-composed sentences, one per distinct failure (retries collapse)
    assert len(d["evidence"]) == 2
    assert d["evidence"][0].endswith("model-a via cloud-provider at https://api.example.test: refused for this account (HTTP 400)")
    assert d["evidence"][1].endswith("local-model via local-fallback at http://localhost:8000: did not answer")


def test_c_for_a_pinned_job_points_at_the_jobs_own_model():
    d = cd.diagnose(CONN, _incident(), pinned=True, job_id="job-1")
    assert d["summary"].endswith("Change this job's model.")
    assert d["fix"] == {"label": "Change this job's model", "job_id": "job-1"}


def test_a_model_refused_alone():
    evs = [ce.event_from_hook(_hook("cloud-provider", "model-a", T0, **REFUSED))]
    d = cd.diagnose("RuntimeError: HTTP 400: The 'model-a' model is not supported when using Codex with a "
                    "ChatGPT account.", evs)
    assert d["code"] == "model_refused"
    assert d["summary"].startswith("cloud-provider does not serve model-a on this account")


def test_b_fallback_unreachable_after_a_different_primary_failure():
    evs = [ce.event_from_hook(_hook("cloud-provider", "model-a", T0, status=500, etype="InternalServerError", message="x")),
           ce.event_from_hook(_hook("custom:local-fallback", "local-model", T0 + 1, **NO_ANSWER))]
    d = cd.diagnose(CONN, evs)
    assert d["code"] == "fallback_unreachable"
    assert "fallback model local-model (local-fallback)" in d["summary"] and d["fix"] is None


def test_d_credentials_missing_or_expired():
    ev = ce.event_from_hook(_hook("cloud-provider", "model-a", T0, status=401, reason="auth_permanent",
                                  etype="AuthenticationError", message="invalid token"))
    assert ev["kind"] == "auth"
    d = cd.diagnose("RuntimeError: Error code: 401 - invalid token", [ev])
    assert d["code"] == "provider_auth" and d["summary"].endswith("Sign in to cloud-provider again.")


def test_e_rate_limit_or_quota():
    ev = ce.event_from_hook(_hook("cloud-provider", "model-a", T0, status=429, reason="rate_limit",
                                  etype="RateLimitError", message="usage limit reached"))
    d = cd.diagnose("RuntimeError: HTTP 429: usage limit reached", [ev])
    assert d["code"] == "rate_limited" and d["summary"].endswith("change the cron model.")


def test_f_plain_network_failure_to_the_provider():
    ev = ce.event_from_hook(_hook("cloud-provider", "model-a", T0, **NO_ANSWER))
    d = cd.diagnose(CONN, [ev])
    assert d["code"] == "provider_unreachable"
    assert d["summary"].startswith("The run could not reach cloud-provider for model-a.")


def test_every_rule_has_a_code():
    assert set(cd.DIAGNOSIS_CODES) == {"model_refused_fallback_unreachable", "model_refused", "provider_auth",
                                       "rate_limited", "fallback_unreachable", "provider_unreachable"}


def test_nothing_matches_leaves_the_raw_error():
    assert cd.diagnose(CONN, []) is None
    assert cd.diagnose("ValueError: delivery platform 'x' is not a known target", _incident()) is None
    other = [ce.event_from_hook(_hook("cloud-provider", "model-a", T0, status=400, etype="BadRequestError", message="bad"))]
    assert cd.diagnose(CONN, other) is None


# ── false positives (review 6) ───────────────────────────────────────────

@pytest.mark.parametrize("error", [
    "Script timed out after 60s: job.sh",
    "⚠️ Cron 'x' failed: its script timed out. No model was invoked.",
    "Operation interrupted: handling API error (APIConnectionError: Connection error.)",
    "Operation interrupted: retrying API call after error (APIConnectionError: Connection error.)",
    "[CRON_FAILURE]\nDatabase connection error",
    "idle for 900s (limit 600s)",
    "Turn abandoned: the process was shutting down before the model call could complete.",
])
def test_non_model_failures_that_mention_connections_or_timeouts_are_not_diagnosed(error):
    assert cd.diagnose(error, _incident()) is None


def test_a_refusal_the_run_recovered_from_is_not_the_cause():
    # Refused at t0, then the run went on without failed calls (a fallback
    # answered) and ended an hour later: the old refusal is not the cause.
    assert cd.diagnose(CONN, _incident(), finished_at=T0 + 3600) is None
    # A refusal followed by later failures back on the SAME route is not
    # "moved to a fallback": the final failure decides.
    evs = [ce.event_from_hook(_hook("cloud-provider", "model-a", T0, **REFUSED)),
           ce.event_from_hook(_hook("cloud-provider", "model-a", T0 + 1, **NO_ANSWER))]
    assert cd.diagnose(CONN, evs)["code"] == "provider_unreachable"


# ── secrets never stored, logged or returned (review 1) ──────────────────

AT = "@"   # kept apart so the userinfo does not read as an address to the privacy check
SECRET_URL = f"https://user:hunter2{AT}api.example.test:8443/v1/models?key=AIzaSECRETQUERY"
SECRET_BODY = "Error 400: echo of headers Authorization: Bearer sk-SECRETTOKEN; prompt: secret meeting notes"


def test_no_secret_reaches_the_table_the_api_or_the_log(tmp_path, monkeypatch, caplog):
    db = ParleyDB(tmp_path / "parley.db")
    store = ce.EvidenceStore()
    store.attach_db(db)
    monkeypatch.setattr(ce, "STORE", store)
    monkeypatch.setattr(ce, "_current_execution", lambda: ("job-1", "exec-1"))
    monkeypatch.setattr(ce, "expected_session_id", lambda j, e: None)
    caplog.set_level(logging.DEBUG)
    ce.on_api_request_error(**_hook("cloud-provider", "model-a", T0, base_url=SECRET_URL, **{**REFUSED, "message": SECRET_BODY + " not supported when using Codex"}))
    ce.on_api_request_error(**_hook("custom:local", "local-model", T0 + 1, base_url=SECRET_URL, **{**NO_ANSWER, "message": SECRET_BODY}))
    rows = db.fetchall("SELECT * FROM cron_run_evidence")
    assert len(rows) == 2
    dump = json.dumps([tuple(r) for r in rows])
    ex = {"id": "exec-1", "job_id": "job-1", "status": "failed", "started_at": _iso(T0 - 1),
          "finished_at": _iso(T0 + 2), "error": CONN}
    view = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    api = json.dumps(view)
    for secret in ("hunter2", "AIzaSECRETQUERY", "sk-SECRETTOKEN", "secret meeting", "/v1/models", "user:"):
        assert secret not in dump, f"{secret} stored"
        assert secret not in api, f"{secret} returned"
        assert secret not in caplog.text, f"{secret} logged"
    assert view["diagnosis"]["code"] == "model_refused_fallback_unreachable"
    assert "https://api.example.test:8443" in api   # the route host is kept: scheme://host:port only


def test_route_host_strips_everything_but_scheme_host_port():
    assert ce.route_host(SECRET_URL) == "https://api.example.test:8443"
    assert ce.route_host("http://localhost:8000/v1/") == "http://localhost:8000"
    assert ce.route_host("not a url") == "" and ce.route_host(None) == ""


# ── hot path (review 2) ──────────────────────────────────────────────────

def test_only_the_error_hook_is_registered_and_non_cron_returns_at_once(monkeypatch):
    registered = []

    class Ctx:
        def register_hook(self, name, fn):
            registered.append(name)
    ce.register_hooks(Ctx())
    assert registered == ["api_request_error"]

    def boom():
        raise AssertionError("non-cron call reached the store")
    monkeypatch.setattr(ce, "_current_execution", boom)
    ce.on_api_request_error(**_hook("p", "m", T0, platform="telegram", **NO_ANSWER))
    ce.on_api_request_error(platform="", session_id="x")


# ── per-run only: no memory across runs, no guessing (reviews 3, 4) ───────

def _iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


@pytest.fixture()
def store(tmp_path, monkeypatch):
    db = ParleyDB(tmp_path / "parley.db")
    s = ce.EvidenceStore()
    s.attach_db(db)
    monkeypatch.setattr(ce, "STORE", s)
    monkeypatch.setattr(ce, "expected_session_id", lambda job_id, eid: f"sid-{eid}")
    return {"store": s, "db": db}


def _record(store, exec_id, hook):
    store["store"].record(ce.event_from_hook(hook), job_id="job-1", execution_id=exec_id)


def _failed(exec_id, start=T0 - 1, end=T0 + 20, job="job-1"):
    return {"id": exec_id, "job_id": job, "status": "failed", "started_at": _iso(start), "finished_at": _iso(end),
            "error": CONN}


def test_an_earlier_runs_refusal_is_not_carried_into_a_later_run(store):
    _record(store, "exec-1", _hook("cloud-provider", "model-a", T0, **REFUSED))
    _record(store, "exec-2", _hook("custom:local", "local-model", T0 + 100, **NO_ANSWER))
    ex = _failed("exec-2", T0 + 99, T0 + 110)
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    assert v["diagnosis"]["code"] == "provider_unreachable"   # its own evidence only
    # …and a restart (fresh store over the same parley.db) changes nothing
    fresh = ce.EvidenceStore()
    fresh.attach_db(store["db"])
    ce.STORE = fresh
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    assert v["diagnosis"]["code"] == "provider_unreachable"


def test_another_runs_evidence_in_the_same_window_is_never_used(store):
    for h in [_hook("cloud-provider", "model-a", T0, **REFUSED), _hook("custom:local", "local-model", T0 + 1, **NO_ANSWER)]:
        _record(store, "exec-other", h)
    ex = _failed("exec-mine")   # same time window, nothing recorded for THIS run
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}, default_model="model-b"), ex, {"id": "job-1"})
    assert v["diagnosis"] is None and v["model_source"] == "configured" and v["model"] == "model-b"
    assert v["models_tried"] == []


def test_the_run_is_found_by_its_session_id_too(store):
    store["store"].record(ce.event_from_hook(_hook("cloud-provider", "model-a", T0, sid="sid-exec-9", **NO_ANSWER)),
                          job_id=None, execution_id=None)
    ex = _failed("exec-9")
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}), ex, {"id": "job-1"})
    assert v["diagnosis"]["code"] == "provider_unreachable"


def test_script_jobs_and_succeeded_runs_get_no_diagnosis(store):
    for h in _incident():
        store["store"].record(h, job_id="job-1", execution_id="exec-3")
    ex = _failed("exec-3")
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1", "no_agent": True}), ex, {"id": "job-1", "no_agent": True})
    assert v["diagnosis"] is None and v["model_source"] == "configured"
    ok = {**ex, "status": "completed", "error": None}
    v = runs.explain_run(runs.run_view(ok, job={"id": "job-1"}), ok, {"id": "job-1"})
    assert v["diagnosis"] is None and v["model_source"] == "configured"


def test_failed_run_reports_what_it_tried(store):
    for h in _incident():
        store["store"].record(h, job_id="job-1", execution_id="exec-4")
    ex = _failed("exec-4")
    v = runs.explain_run(runs.run_view(ex, job={"id": "job-1"}, default_model="model-b"), ex, {"id": "job-1"})
    assert v["model_source"] == "observed" and v["model"] == "model-a"
    assert v["models_tried"] == [
        {"model": "model-a", "provider": "cloud-provider", "outcome": "refused"},
        {"model": "local-model", "provider": "custom:local-fallback", "outcome": "no answer"}]
    assert v["error"] == CONN


# ── the table stays small (review 11) ────────────────────────────────────

def test_evidence_is_capped_per_run_and_indexed_by_time(store):
    for i in range(200):
        _record(store, "exec-loop", _hook("cloud-provider", "model-a", T0 + i, **NO_ANSWER))
    n = store["db"].fetchone("SELECT COUNT(*) FROM cron_run_evidence WHERE execution_id='exec-loop'")[0]
    assert n == ce.MAX_EVENTS_PER_RUN
    idx = {r[1] for r in store["db"].fetchall("PRAGMA index_list(cron_run_evidence)")}
    assert "idx_cron_evidence_ts" in idx


def test_manual_run_notice_says_the_cause():
    run = {"job_id": "j1", "status": "failed", "duration_ms": 9000, "error": CONN, "delivery": {"status": "none"},
           "diagnosis": {"code": "model_refused", "summary": "cloud-provider does not serve model-a on this account."}}
    assert runs.run_finished_notice({"name": "R"}, run)["body"] == \
        "❌ Manual run failed in 9s: cloud-provider does not serve model-a on this account."


# ── same cause across jobs ───────────────────────────────────────────────

def _job_view(i, status="succeeded", diagnosis=None, error=None, **kw):
    return {"id": f"job-{i}", "name": f"Job {i}", "enabled": True, "state": "scheduled",
            "last_run": {"status": status, "diagnosis": diagnosis, "error": error}, **kw}


def test_seven_of_fifteen_failing_for_the_same_reason_is_one_group(monkeypatch):
    diag = cd.diagnose(CONN, _incident())
    views = [_job_view(i, "failed", diag, CONN) if i < 7 else _job_view(i) for i in range(15)]
    starts = {f"job-{i}": f"2026-12-28T0{i}:00:00+00:00" for i in range(7)}
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: starts.get(jid))
    groups = jobs_route._failure_groups(views)
    assert len(groups) == 1
    g = groups[0]
    assert g["count"] == 7 and g["code"] == "model_refused_fallback_unreachable"
    assert g["title"] == "7 scheduled jobs are failing for the same reason"
    assert g["fix"] == {"label": "Change the cron model", "setting_key": "cron_model"}
    assert g["since"] == "2026-12-28T00:00:00+00:00"
    assert [v["failure_group"] for v in views] == [g["id"]] * 7 + [None] * 8


def test_same_raw_error_groups_and_one_job_does_not(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    views = [_job_view(0, "failed", None, CONN), _job_view(1, "failed", None, " RuntimeError:  Connection error. "),
             _job_view(2, "failed", None, "ValueError: something else")]
    groups = jobs_route._failure_groups(views)
    assert len(groups) == 1 and groups[0]["code"] is None and groups[0]["summary"] == CONN
    assert groups[0]["job_ids"] == ["job-0", "job-1"] and views[2]["failure_group"] is None


def test_paused_or_disabled_jobs_never_keep_a_notice_up(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    diag = cd.diagnose(CONN, _incident())
    views = [_job_view(0, "failed", diag, CONN, state="paused"), _job_view(1, "failed", diag, CONN, enabled=False),
             _job_view(2, "failed", diag, CONN)]
    assert jobs_route._failure_groups(views) == []
    assert all(v["failure_group"] is None for v in views)


def test_groups_clear_when_the_jobs_succeed_again(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    assert jobs_route._failure_groups([_job_view(i) for i in range(15)]) == []


def test_pinned_jobs_fix_is_not_offered_fleet_wide(monkeypatch):
    monkeypatch.setattr(jobs_route, "_streak_start", lambda jid: None)
    diag = cd.diagnose(CONN, _incident(), pinned=True, job_id="job-0")
    groups = jobs_route._failure_groups([_job_view(0, "failed", diag, CONN), _job_view(1, "failed", diag, CONN)])
    assert groups[0]["fix"] is None


# ── round 2 ──────────────────────────────────────────────────────────────

EMPTY = "Agent completed but produced empty response (model error, timeout, or misconfiguration)"


def test_a_recovered_run_that_ended_empty_is_not_diagnosed():
    # refused, the fallback answered (no failed calls), then an empty final answer within the window
    assert cd.diagnose(EMPTY, _incident(), finished_at=T0 + 60) is None


@pytest.mark.parametrize("error", ["RuntimeError: Error code: 403 - forbidden", "RuntimeError: HTTP 429: rate limit",
                                   "RuntimeError: Error code: 401 - unauthorized"])
def test_the_final_error_must_be_the_same_kind_as_the_last_recorded_failure(error):
    # last recorded failure: the fallback not answering (connect); the run ended on something else
    assert cd.diagnose(error, _incident(), finished_at=T0 + 10) is None


def test_a_long_run_keeps_its_last_failures_and_its_refusal(tmp_path):
    db = ParleyDB(tmp_path / "parley.db")
    s = ce.EvidenceStore()
    s.attach_db(db)
    s.record(ce.event_from_hook(_hook("cloud-provider", "model-a", T0, **REFUSED)), job_id="j", execution_id="e-long")
    for i in range(150):
        s.record(ce.event_from_hook(_hook("custom:local-fallback", "local-model", T0 + 1 + i, **NO_ANSWER)),
                 job_id="j", execution_id="e-long")
    evs = s.for_run("e-long", None)
    assert len(evs) <= ce.MAX_EVENTS_PER_RUN
    assert evs[0]["kind"] == "refused"                       # the refusal that explains the run stays
    assert max(e["ts"] for e in evs) - T0 == pytest.approx(150)   # and so does the terminal failure
    assert cd.diagnose(CONN, evs, finished_at=T0 + 151)["code"] == "model_refused_fallback_unreachable"


def test_route_host_is_http_only_printable_and_capped():
    assert ce.route_host("file:///etc/passwd") == ""
    assert ce.route_host("custom://secret-token@x") == ""
    assert ce.route_host("https://a\x1b[31mb.example.test/v1") in ("", "https://ab.example.test")
    long = "https://" + "a" * 300 + ".example.test"
    assert len(ce.route_host(long)) <= 160
    ev = ce.event_from_hook(_hook("p", "m", T0, status=True, **{k: v for k, v in NO_ANSWER.items()}))
    assert ev["status"] is None


def test_recording_never_prunes_on_the_hook_path(tmp_path):
    sql = []

    class Spy:
        def exec(self, q, p=()):
            sql.append(q)

        def fetchall(self, q, p=()):
            return []

        def fetchone(self, q, p=()):
            return None
    s = ce.EvidenceStore()
    s.attach_db(Spy())
    for i in range(30):
        s.record(ce.event_from_hook(_hook("p", "m", T0 + i, **NO_ANSWER)), job_id="j", execution_id=f"e{i}")
    assert not [q for q in sql if "ts <" in q or "id <=" in q], "retention/overall-cap pruning ran inside the hook"
    # pruning is its own call (scheduled off the hook path)
    db = ParleyDB(tmp_path / "parley.db")
    s2 = ce.EvidenceStore()
    s2.attach_db(db)
    s2.record(ce.event_from_hook(_hook("p", "m", time.time() - 40 * 86400, **NO_ANSWER)), job_id="j", execution_id="old")
    s2.record(ce.event_from_hook(_hook("p", "m", T0, **NO_ANSWER)), job_id="j", execution_id="new")
    s2.prune()
    assert [r[0] for r in db.fetchall("SELECT execution_id FROM cron_run_evidence")] == ["new"]


def test_a_first_commit_table_shape_is_recreated(tmp_path):
    import sqlite3
    path = tmp_path / "parley.db"
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE cron_run_evidence (id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id TEXT, job_id TEXT,"
                 " session_id TEXT NOT NULL, ts REAL NOT NULL, kind TEXT NOT NULL, provider TEXT, model TEXT,"
                 " base_url TEXT, status INTEGER, line TEXT)")
    conn.execute("INSERT INTO cron_run_evidence (session_id, ts, kind, line) VALUES ('s', 1, 'error', 'raw text')")
    conn.commit()
    conn.close()
    db = ParleyDB(path)
    cols = {r[1] for r in db.fetchall("PRAGMA table_info(cron_run_evidence)")}
    assert {"host", "reason"} <= cols and not ({"base_url", "line"} & cols)
    assert db.fetchone("SELECT COUNT(*) FROM cron_run_evidence")[0] == 0
