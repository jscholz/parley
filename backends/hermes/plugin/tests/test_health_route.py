"""/v1/health/* — health extension over the daily digest state files + runners."""
from __future__ import annotations

import asyncio
import json
import os
import stat
import time

import pytest

from .. import parley_route_health as hr

REPORT = "🔴 hermes health — box — now — 1 FAIL · 1 WARN · 2 OK\nFAIL a — broken\nWARN b — meh\nOK   c — fine\nOK   d — fine\n"


@pytest.fixture()
def state(tmp_path, monkeypatch):
    d = tmp_path / "health"; d.mkdir()
    (d / "hermes.last-run").write_text(f"{int(time.time()) - 3600} FAIL\n")
    (d / "hermes.report.txt").write_text(REPORT)
    (d / "parley.last-run").write_text(f"{int(time.time()) - 60} OK\n")
    (d / "parley.report.txt").write_text("✅ parley health — box — now — 0 FAIL · 0 WARN · 1 OK\nOK   x — y\n")
    runner = tmp_path / "run-hermes.sh"
    runner.write_text("#!/usr/bin/env bash\n"
                      f"echo \"$@\" > {tmp_path}/args.txt\n"
                      f"echo \"$(date +%s) OK\" > {d}/hermes.last-run\n"
                      f"printf '✅ hermes health — box — later — 0 FAIL · 0 WARN · 1 OK\\nOK   a — fixed\\n' > {d}/hermes.report.txt\n"
                      "exit 0\n")
    runner.chmod(runner.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PARLEY_HEALTH_STATE_DIR", str(d))
    monkeypatch.setenv("PARLEY_HEALTH_RUNNERS", f"hermes={runner};bogus name=ignored")
    # These tests are about the system checks: keep whatever hermes the suite runs
    # on out of the integrations half (its sign-in machinery may not import here).
    from .. import parley_integration_backends as backends

    class _Ready(backends.Backend):
        available = True
    backends.use(_Ready())
    yield {"dir": d, "tmp": tmp_path}
    backends.use(None)


def test_list_reads_state_and_counts(state):
    checks = {c["id"]: c for c in hr.list_checks()}
    assert set(checks) == {"hermes", "parley"}
    h = checks["hermes"]
    assert h["worst"] == "FAIL" and h["can_run"] is True and h["counts"] == {"fail": 1, "warn": 1, "ok": 2}
    assert h["last_run_at"].endswith("+00:00") and "FAIL a — broken" in h["report"]
    assert checks["parley"]["can_run"] is False and checks["parley"]["worst"] == "OK"


def test_run_invokes_runner_with_no_alert_and_returns_fresh_view(state):
    v = hr.run_check("hermes")
    assert (state["tmp"] / "args.txt").read_text().strip() == "--no-alert"
    assert v["worst"] == "OK" and v["counts"]["fail"] == 0 and v["exit_code"] == 0
    assert "fixed" in v["report"]


def test_run_rejects_readonly_unknown_and_bad_ids(state):
    with pytest.raises(hr.HealthValidationError, match="read-only"):
        hr.run_check("parley")
    assert hr.run_check("nothing") is None
    with pytest.raises(hr.HealthValidationError, match="invalid"):
        hr.run_check("../x")


class _Adapter:
    def __init__(self, ok=True): self.ok = ok
    def _check_http_auth(self, r): return self.ok


class _Request:
    def __init__(self, check_id=None): self.match_info = {"check_id": check_id} if check_id else {}


def _run(c): return asyncio.new_event_loop().run_until_complete(c)


def test_handlers(state, monkeypatch):
    # The list now merges integrations (parley_integrations); keep this test
    # about the system checks by emptying the enumerators.
    from .. import parley_integrations as integ
    monkeypatch.setattr(integ, "ENUMERATORS", [])
    integ.invalidate_list_cache()
    assert _run(hr.handle_health_list(_Adapter(ok=False), _Request())).status == 401
    r = _run(hr.handle_health_list(_Adapter(), _Request()))
    assert r.status == 200 and len(json.loads(r.text)["data"]) == 2
    r = _run(hr.handle_health_run(_Adapter(), _Request("hermes")))
    assert r.status == 200 and json.loads(r.text)["worst"] == "OK"
    assert _run(hr.handle_health_run(_Adapter(), _Request("parley"))).status == 400
    assert _run(hr.handle_health_run(_Adapter(), _Request("nothing"))).status == 404


def test_run_hands_the_runner_this_adapters_url_only_when_none_is_set(state, monkeypatch, tmp_path):
    """Settings > Health > Run starts the box's memory check from the gateway, whose
    environment need not name PARLEY_PLATFORM_URL; the check no longer guesses a
    loopback port (2026-12-31), so the adapter passes its own address."""
    out = tmp_path / "url.txt"
    runner = tmp_path / "run-url.sh"
    runner.write_text(f"#!/usr/bin/env bash\necho \"$PARLEY_PLATFORM_URL\" > {out}\nexit 0\n")
    runner.chmod(runner.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PARLEY_HEALTH_RUNNERS", f"hermes={runner}")
    monkeypatch.delenv("PARLEY_PLATFORM_URL", raising=False)
    hr.run_check("hermes", "http://127.0.0.1:9")
    assert out.read_text().strip() == "http://127.0.0.1:9"
    monkeypatch.setenv("PARLEY_PLATFORM_URL", "http://box.invalid:1")
    hr.run_check("hermes", "http://127.0.0.1:9")
    assert out.read_text().strip() == "http://box.invalid:1", "an explicit target wins"
    monkeypatch.delenv("PARLEY_PLATFORM_URL")
    hr.run_check("hermes")
    assert out.read_text().strip() == "", "no address known: none invented"
