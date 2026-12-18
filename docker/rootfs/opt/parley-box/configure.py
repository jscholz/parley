"""Make a Hermes config.yaml Parley-ready. Idempotent; touches only its own keys.

- plugins.enabled gets `parley` (Hermes skips a user plugin that is not listed);
- platform_toolsets.parley = [hermes-parley, parley] (the second must be explicit);
- skills.external_dirs gets Parley's skills folder;
- the model is set from PARLEY_BOX_MODEL / PARLEY_BOX_PROVIDER, but only while the
  config still has no model of its own, so a choice made later in the app sticks.
"""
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

after = yaml.safe_dump(config, sort_keys=False)
if after != before:
    tmp = path.with_suffix(".yaml.parley-box.tmp")
    tmp.write_text(after, encoding="utf-8")
    tmp.replace(path)
    print("[parley-box] config.yaml updated")
