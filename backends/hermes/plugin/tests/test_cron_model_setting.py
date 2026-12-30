"""Settings › Tasks › "Model for scheduled jobs" — Hermes' ``cron.model`` as a
/v1/settings row.

Values are (provider, model) pairs as JSON, built from the chat model row's
structured catalog entries — a provider slug with ":" (custom:<name>) cannot
be mis-split. A write must be one of the row's own options; it changes
``cron.model`` and ``cron.model_provider`` in ONE comment- and
symlink-preserving config write. Not offered in the local runtime profile.
"""
from __future__ import annotations

import json

import pytest

from .. import parley_route_jobs as jobs_route
from .. import parley_route_settings as settings

CATALOG = [
    {"value": "cloud-provider:model-a", "label": "Model A", "group": "Cloud", "provider": "cloud-provider", "model": "model-a"},
    {"value": "cloud-provider:model-b", "label": "Model B", "group": "Cloud", "provider": "cloud-provider", "model": "model-b"},
    {"value": "custom:local-fallback:local-model", "label": "local-model", "group": "Local",
     "provider": "custom:local-fallback", "model": "local-model"},
    {"value": "vendor/model-c", "label": "vendor/model-c", "group": "OpenRouter", "provider": "openrouter", "model": "vendor/model-c"},
]
V = settings._cron_option_value


def test_row_offers_same_as_chat_model_plus_structured_routes():
    row = settings._cron_model_setting({"cron": {}}, CATALOG, "cloud-provider:model-b")
    assert row["id"] == "cron_model" and row["category"] == "Tasks" and row["type"] == "enum" and row["value"] == ""
    assert row["options"][0] == {"value": "", "label": "Same as chat model (Model B)", "group": "Default"}
    vals = [json.loads(o["value"]) for o in row["options"][1:]]
    assert vals == [["cloud-provider", "model-a"], ["cloud-provider", "model-b"],
                    ["custom:local-fallback", "local-model"], ["openrouter", "vendor/model-c"]]
    assert "next run" in row["description"]


def test_row_value_reads_both_config_keys():
    cfg = {"cron": {"model": "local-model", "model_provider": "custom:local-fallback"}}
    assert json.loads(settings._cron_model_setting(cfg, CATALOG, "")["value"]) == ["custom:local-fallback", "local-model"]
    cfg = {"cron": {"model": "model-z", "model_provider": "cloud-provider"}}
    row = settings._cron_model_setting(cfg, CATALOG, "")
    assert row["options"][1] == {"value": V("cloud-provider", "model-z"), "label": "model-z via cloud-provider", "group": "Current"}


CONFIG = """# hand-maintained config — keep these comments
model:
  default: model-b   # the chat model
  provider: cloud-provider
cron:
  # scheduled jobs
  model: model-a
  model_provider: cloud-provider
  wrap_response: true
"""


@pytest.fixture()
def cfg(tmp_path, monkeypatch):
    real = tmp_path / "ops" / "hermes.config.yaml"
    real.parent.mkdir()
    real.write_text(CONFIG)
    link = tmp_path / "home" / "config.yaml"
    link.parent.mkdir()
    link.symlink_to(real)
    import hermes_cli.config as hcfg
    monkeypatch.setattr(hcfg, "get_config_path", lambda: link)
    state = {"real": real, "link": link, "profile": "cloud"}

    def schema():
        import yaml
        if state["profile"] == "local":
            return []
        return [settings._cron_model_setting(yaml.safe_load(real.read_text()) or {}, CATALOG, "cloud-provider:model-b")]
    monkeypatch.setattr(settings, "build_settings_schema", schema)
    return state


def _cron(cfg):
    import yaml
    return yaml.safe_load(cfg["real"].read_text())["cron"]


def test_a_custom_provider_with_a_colon_round_trips(cfg):
    settings.apply_setting("cron_model", V("custom:local-fallback", "local-model"))
    c = _cron(cfg)
    assert c["model"] == "local-model" and c["model_provider"] == "custom:local-fallback"


def test_write_keeps_comments_and_the_symlink(cfg):
    # (grouping + Hermes' lock: test_writes_go_through_hermes_config_backend_under_its_mutation_lock)
    out = settings.apply_setting("cron_model", V("cloud-provider", "model-b"))
    assert out["id"] == "cron_model" and json.loads(out["value"]) == ["cloud-provider", "model-b"]
    assert cfg["link"].is_symlink()
    text = cfg["real"].read_text()
    assert "# hand-maintained config — keep these comments" in text and "# scheduled jobs" in text and "# the chat model" in text
    c = _cron(cfg)
    assert c["model"] == "model-b" and c["model_provider"] == "cloud-provider" and c["wrap_response"] is True


def test_same_as_chat_model_removes_both_keys(cfg):
    settings.apply_setting("cron_model", "")
    c = _cron(cfg)
    assert "model" not in c and "model_provider" not in c and c["wrap_response"] is True
    assert cfg["link"].is_symlink()


@pytest.mark.parametrize("bad", [
    "cloud-provider:model-b",                     # the chat row's encoding is not this row's
    V("cloud-provider", "model-q"),               # not offered
    V("cloud-provider", "model-a\nevil: true"),   # control characters
    "[1, 2]", 7, None,
])
def test_anything_the_row_did_not_offer_is_rejected_before_any_write(cfg, bad):
    with pytest.raises(settings.SettingsValidationError):
        settings.apply_setting("cron_model", bad)
    assert cfg["real"].read_text() == CONFIG


def test_not_offered_or_writable_in_the_local_profile(cfg):
    cfg["profile"] = "local"
    with pytest.raises(settings.SettingsValidationError):
        settings.apply_setting("cron_model", V("custom:local-fallback", "local-model"))
    assert cfg["real"].read_text() == CONFIG


def test_write_leaves_per_job_pins_alone(cfg, monkeypatch):
    called = []
    monkeypatch.setattr(jobs_route, "apply_bulk_model_update", lambda v: called.append(v))
    settings.apply_setting("cron_model", V("cloud-provider", "model-b"))
    assert called == []


def test_a_job_pin_with_a_colon_provider_resolves_from_the_catalog(monkeypatch):
    monkeypatch.setattr(jobs_route, "_model_catalog_options", lambda: CATALOG)
    seen = {}

    class Result:
        success, new_model, target_provider, error_message = True, "local-model", "custom:local-fallback", ""

    def fake_switch(**kw):
        seen.update(kw)
        return Result()
    import hermes_cli.model_switch as ms
    monkeypatch.setattr(ms, "switch_model", fake_switch)
    import hermes_cli.config as hcfg
    monkeypatch.setattr(hcfg, "get_config_path", lambda: __import__("pathlib").Path("/nonexistent/config.yaml"))
    assert jobs_route._resolve_pin("custom:local-fallback:local-model") == ("local-model", "custom:local-fallback")
    assert seen["explicit_provider"] == "custom:local-fallback" and seen["raw_input"] == "local-model"


# ── round 2 ──────────────────────────────────────────────────────────────

def test_cron_value_without_a_provider_follows_the_chat_models_provider():
    cfg = {"model": {"default": "model-b", "provider": "cloud-provider"}, "cron": {"model": "model-a"}}
    assert json.loads(settings._cron_model_setting(cfg, CATALOG, "")["value"]) == ["cloud-provider", "model-a"]


def test_writes_go_through_hermes_config_backend_under_its_mutation_lock(cfg, monkeypatch):
    import hermes_cli.config_backend as cb
    seen = []
    real = cb.write_config_keys

    def spy(path, updates):
        seen.append((dict(updates), cb.CONFIG_MUTATION_LOCK._is_owned()))
        return real(path, updates)
    monkeypatch.setattr(cb, "write_config_keys", spy)
    settings.apply_setting("cron_model", V("cloud-provider", "model-b"))
    assert seen == [({"cron.model_provider": "cloud-provider", "cron.model": "model-b"}, True)]
    assert cfg["link"].is_symlink() and "# scheduled jobs" in cfg["real"].read_text()


def test_a_managed_config_is_refused_with_403_and_untouched(cfg, monkeypatch):
    import hermes_cli.config as hcfg
    from .. import parley_hermes_config as phc
    monkeypatch.setattr(hcfg, "is_managed", lambda: True)
    with pytest.raises(phc.ConfigWriteRefused) as err:
        settings.apply_setting("cron_model", V("cloud-provider", "model-b"))
    assert err.value.status == 403 and "managed" in str(err.value)
    assert cfg["real"].read_text() == CONFIG


def test_a_read_only_config_is_refused_with_403(cfg):
    import os
    from .. import parley_hermes_config as phc
    d = cfg["real"].parent
    os.chmod(d, 0o555)
    try:
        with pytest.raises(phc.ConfigWriteRefused) as err:
            settings.apply_setting("cron_model", V("cloud-provider", "model-b"))
        assert err.value.status == 403 and "read-only" in str(err.value)
    finally:
        os.chmod(d, 0o755)
    assert cfg["real"].read_text() == CONFIG


def test_the_settings_route_answers_a_refusal_with_its_status(monkeypatch):
    import asyncio
    from .. import parley_hermes_config as phc

    def refuse(sid, value):
        raise phc.ConfigWriteRefused(409, "this setting is locked by the config backend")
    monkeypatch.setattr(settings, "apply_setting", refuse)

    class Req:
        match_info = {"id": "cron_model"}

        async def json(self):
            return {"value": ""}

    class Adapter:
        def _check_http_auth(self, r):
            return True
    resp = asyncio.run(settings.handle_update(Adapter(), Req()))
    assert resp.status == 409 and json.loads(resp.text)["error"]["message"] == "this setting is locked by the config backend"
