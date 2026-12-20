"""Make a Hermes config.yaml Parley-ready. Idempotent; touches only its own keys.

- plugins.enabled gets `parley` (Hermes skips a user plugin that is not listed);
- platform_toolsets.parley = [hermes-parley, parley] (the second must be explicit);
- skills.external_dirs gets Parley's skills folder;
- the model is set from PARLEY_BOX_MODEL / PARLEY_BOX_PROVIDER, but only while the
  config still has no model of its own, so a choice made later in the app sticks;
- memory.provider = hindsight (once), and hindsight/config.json gets the box's
  defaults for keys it does not have (unless PARLEY_BOX_MEMORY=off).
"""
import json
import os
import sys
from pathlib import Path

import yaml

path = Path(sys.argv[1])
config = {}
if path.exists():
    config = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
before = yaml.safe_dump(config, sort_keys=False)

plugins = config.setdefault("plugins", {}) or {}
config["plugins"] = plugins
enabled = plugins.get("enabled") or []
if "parley" not in enabled:
    enabled.append("parley")
plugins["enabled"] = enabled
disabled = plugins.get("disabled") or []
if "parley" in disabled:
    plugins["disabled"] = [name for name in disabled if name != "parley"]

toolsets = config.get("platform_toolsets") or {}
toolsets["parley"] = ["hermes-parley", "parley"]
config["platform_toolsets"] = toolsets

skills = config.get("skills") or {}
external = skills.get("external_dirs") or []
if "/opt/parley/skills" not in external:
    external.append("/opt/parley/skills")
skills["external_dirs"] = external
config["skills"] = skills

model = os.environ.get("PARLEY_BOX_MODEL", "").strip()
provider = os.environ.get("PARLEY_BOX_PROVIDER", "").strip()
marker = path.with_name(".parley-box-model-set")
if model and not marker.exists():
    block = config.get("model")
    if not isinstance(block, dict):
        block = {}
    block["default"] = model
    if provider:
        block["provider"] = provider
        block.pop("base_url", None)
    config["model"] = block
    marker.write_text(model + "\n", encoding="utf-8")

# Long-term memory (distributions/hermes-box/README.md, "Memory"): the box's memory server is the
# agent's memory provider — set once, so a provider chosen later (or none) sticks.
memory_on = os.environ.get("PARLEY_BOX_MEMORY", "on").strip().lower() not in ("0", "off", "false", "no")
memory_marker = path.with_name(".parley-box-memory-set")
if memory_on and not memory_marker.exists():
    block = config.get("memory")
    if not isinstance(block, dict):
        block = {}
    if not str(block.get("provider") or "").strip():
        block["provider"] = "hindsight"
    config["memory"] = block
    memory_marker.write_text("hindsight\n", encoding="utf-8")

after = yaml.safe_dump(config, sort_keys=False)
if after != before:
    tmp = path.with_suffix(".yaml.parley-box.tmp")
    tmp.write_text(after, encoding="utf-8")
    tmp.replace(path)
    print("[parley-box] config.yaml updated")

# The memory provider's own settings ($HERMES_HOME/hindsight/config.json): a
# missing key gets the box default, a key the user set is left alone — except
# where the server is, which the box owns (it follows PARLEY_MEMORY_PORT).
# observation_scopes "combined" is required with server 0.6.2: the plugin's
# default ("shared") makes the server reject every save with a 422.
if memory_on:
    hs_path = path.parent / "hindsight" / "config.json"
    port = os.environ.get("PARLEY_MEMORY_PORT", "").strip() or "8765"
    defaults = {
        "mode": "local_external",
        "api_url": f"http://127.0.0.1:{port}",
        "bank_id": "box",
        "memory_mode": "hybrid",
        "auto_recall": True,
        "auto_retain": True,
        "retain_async": True,
        "retain_every_n_turns": 1,
        "recall_max_tokens": 2048,
        "recall_budget": "mid",
        "observation_scopes": "combined",
    }
    current = {}
    if hs_path.exists():
        try:
            current = json.loads(hs_path.read_text(encoding="utf-8")) or {}
        except ValueError:
            print(f"[parley-box] {hs_path} is not valid JSON; leaving it alone")
            current = None
    if isinstance(current, dict):
        merged = {**defaults, **current}
        api = str(merged.get("api_url") or "")
        if merged.get("mode") == "local_external" and api.startswith(("http://127.0.0.1:", "http://localhost:")):
            merged["api_url"] = defaults["api_url"]
        if merged.get("observation_scopes") != "combined":
            print(f"[parley-box] note: hindsight observation_scopes={merged.get('observation_scopes')!r}; "
                  "server 0.6.2 rejects saves unless it is 'combined'")
        if merged != current:
            hs_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = hs_path.with_suffix(".json.parley-box.tmp")
            tmp.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")
            tmp.replace(hs_path)
            print("[parley-box] hindsight/config.json updated")
