"""Settings › Tasks › "Model for scheduled jobs" — Hermes' ``cron.model`` as a
/v1/settings row. Reads offer the chat model row's catalog plus "same as
chat model" (Hermes falls back to the chat model when cron.model is unset);
writes go one dotted key at a time through Hermes' own comment- and
symlink-preserving YAML writer, never a whole-document re-dump."""
from __future__ import annotations

import pytest

from .. import parley_route_jobs as jobs_route
from .. import parley_route_settings as settings

CATALOG = [
    {"value": "cloud-provider:model-a", "label": "Model A", "group": "Cloud"},
    {"value": "cloud-provider:model-b", "label": "Model B", "group": "Cloud"},
    {"value": "vendor/model-c", "label": "vendor/model-c", "group": "OpenRouter"},
]


def test_row_offers_same_as_chat_model_plus_the_chat_catalog():
    row = settings._cron_model_setting({"cron": {}}, CATALOG, "cloud-provider:model-b")
    assert row["id"] == "cron_model" and row["category"] == "Tasks" and row["type"] == "enum"
    assert row["value"] == ""
    assert row["options"][0] == {"value": "", "label": "Same as chat model (Model B)", "group": "Default"}
    assert [o["value"] for o in row["options"][1:]] == [o["value"] for o in CATALOG]
    assert "next run" in row["description"]


def test_row_value_encodes_provider_like_the_chat_model_row():
    cfg = {"cron": {"model": "model-a", "model_provider": "cloud-provider"}}
    assert settings._cron_model_setting(cfg, CATALOG, "")["value"] == "cloud-provider:model-a"
    cfg = {"cron": {"model": "vendor/model-c", "model_provider": "openrouter"}}
    assert settings._cron_model_setting(cfg, CATALOG, "")["value"] == "vendor/model-c"


def test_row_keeps_an_unlisted_current_value_selectable():
    cfg = {"cron": {"model": "model-z", "model_provider": "cloud-provider"}}
    row = settings._cron_model_setting(cfg, CATALOG, "")
    assert row["options"][1] == {"value": "cloud-provider:model-z", "label": "cloud-provider:model-z", "group": "Current"}


# The row's presence in build_settings_schema is asserted in test_local_mode_settings.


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
def symlinked_config(tmp_path, monkeypatch):
    real = tmp_path / "ops" / "hermes.config.yaml"
    real.parent.mkdir()
    real.write_text(CONFIG)
    link = tmp_path / "home" / "config.yaml"
    link.parent.mkdir()
    link.symlink_to(real)
    import hermes_cli.config as hcfg
    monkeypatch.setattr(hcfg, "get_config_path", lambda: link)
    monkeypatch.setattr(settings, "build_settings_schema", lambda: [])   # no live catalog in tests
    monkeypatch.setattr(jobs_route, "_resolve_pin", lambda v: (v.split(":", 1)[-1], v.split(":", 1)[0]))
    return {"real": real, "link": link}


def test_write_keeps_comments_and_the_symlink(symlinked_config):
    out = settings.apply_setting("cron_model", "cloud-provider:model-b")
    assert out["id"] == "cron_model"
    link, real = symlinked_config["link"], symlinked_config["real"]
    assert link.is_symlink(), "the config symlink must stay a symlink"
    text = real.read_text()
    assert "# hand-maintained config — keep these comments" in text
    assert "# scheduled jobs" in text and "# the chat model" in text
    import yaml
    cfg = yaml.safe_load(text)
    assert cfg["cron"]["model"] == "model-b" and cfg["cron"]["model_provider"] == "cloud-provider"
    assert cfg["cron"]["wrap_response"] is True and cfg["model"]["default"] == "model-b"


def test_same_as_chat_model_clears_the_cron_keys(symlinked_config):
    settings.apply_setting("cron_model", "")
    import yaml
    cfg = yaml.safe_load(symlinked_config["real"].read_text())
    assert not cfg["cron"]["model"] and not cfg["cron"]["model_provider"]
    assert symlinked_config["link"].is_symlink()


def test_write_leaves_per_job_pins_alone(symlinked_config, monkeypatch):
    called = []
    monkeypatch.setattr(jobs_route, "apply_bulk_model_update", lambda v: called.append(v))
    settings.apply_setting("cron_model", "cloud-provider:model-b")
    assert called == []


def test_unknown_model_is_rejected_before_any_write(symlinked_config, monkeypatch):
    def _reject(v):
        raise jobs_route.JobsValidationError("model not recognised")
    monkeypatch.setattr(jobs_route, "_resolve_pin", _reject)
    with pytest.raises(settings.SettingsValidationError):
        settings.apply_setting("cron_model", "nope:none")
    assert symlinked_config["real"].read_text() == CONFIG


def test_non_string_is_rejected():
    with pytest.raises(settings.SettingsValidationError):
        settings.apply_setting("cron_model", 7)
