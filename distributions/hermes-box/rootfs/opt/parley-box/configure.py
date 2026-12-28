"""Make a Hermes config.yaml Parley-ready. Idempotent; touches only its own keys.

- plugins.enabled gets `parley` (Hermes skips a user plugin that is not listed);
- platform_toolsets.parley is left to Hermes and to the user (see parley_toolsets below):
  never set means Hermes' own default for the platform (every default tool, plus
  the plugin's); a list the user or a migration wrote is kept, and only gets
  `parley` added when the user has not turned it off;
- skills.external_dirs gets Parley's two skills folders (SKILL_DIRS);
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

# What older boxes wrote on every boot. With 1.0.7 (and 0.23) it leaves Parley chats
# with NO built-in tools: `parley` is a plugin toolset key, so Hermes reads the row as
# an explicit selection and only expands composites that are static TOOLSETS entries;
# `hermes-parley` is generated on the fly for a plugin platform, so it adds nothing,
# and the tool selection then drops it as an unknown name. Nobody chose this value.
OLD_BOX_ROWS = ({"hermes-parley", "parley"}, {"hermes-parley"})

# Parley ships skills in two places, both real and with distinct names: the top-level
# `skills/` (the `parley` rendering manual) and the plugin's own `skills/`
# (integrations-registry, meeting-transcript-ingest, parley-pdf-rasterize). A native
# install lists the plugin folder; the box lists both.
SKILL_DIRS = ("/opt/parley/skills", "/opt/parley/backends/hermes/plugin/skills")


def parley_toolsets(row, known_plugin_toolsets=None):
    """The platform_toolsets.parley value to keep, or None to drop the key.

    - None or missing: never set. Hermes then uses its default for the platform,
      the `hermes-parley` composite (the same core tools as the CLI, plus every
      plugin toolset that is on by default, `parley` among them).
    - The value an older box wrote (OLD_BOX_ROWS): treated as never set.
    - Any other list (a migrated config, `hermes tools`, a hand edit): the user's.
      Kept as it is, order and unknown names included (Hermes skips a name it does
      not know, e.g. a toolset whose plugin is not installed, and resolves the rest).
      `parley` is appended when missing, unless the user turned it off: Hermes'
      tools picker records every plugin toolset it offered in
      known_plugin_toolsets.<platform>, so "offered and not in the list" = removed.
      Built-in toolsets are never added back, so one the user removed stays off.
      An empty list is Hermes' "no tools at all" and is kept empty.
    - Anything that is not a list is left alone (Hermes warns about it itself).
    """
    if row is None:
        return None
    if not isinstance(row, list):
        return row
    names = [str(name) for name in row]
    if set(names) in OLD_BOX_ROWS:
        return None
    declined = isinstance(known_plugin_toolsets, list) and "parley" in known_plugin_toolsets
    if names and "parley" not in names and not declined:
        return list(row) + ["parley"]
    return row


def main(argv):
    path = Path(argv[1])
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

    config_toolsets = config.get("platform_toolsets")
    if isinstance(config_toolsets, dict) and "parley" in config_toolsets:
        known = (config.get("known_plugin_toolsets") or {}).get("parley")
        row = parley_toolsets(config_toolsets["parley"], known)
        if row is None:
            if config_toolsets.pop("parley") is not None:
                print("[parley-box] platform_toolsets.parley: removed the old box default; "
                      "Parley chats get Hermes' default tool set")
        else:
            config_toolsets["parley"] = row

    skills = config.get("skills") or {}
    external = skills.get("external_dirs") or []
    for skill_dir in SKILL_DIRS:
        if skill_dir not in external:
            external.append(skill_dir)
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


if __name__ == "__main__":
    main(sys.argv)
