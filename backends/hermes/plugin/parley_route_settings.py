"""HTTP route handlers for the optional settings extension.

Extracted from ``__init__.py`` 2026-05-17. Covers four endpoints
plus their settings-apply logic (the largest single chunk in this
refactor — ~700 LOC):

  - GET  /v1/settings/schema             list user-facing knobs
  - POST /v1/settings/{id}               apply one setting
  - GET  /v1/parley/auxiliary-models   surface aux vision model
  - GET  /v1/parley/model-capabilities models.dev caps lookup

Plus the helpers:

  - read_hermes_config        snapshot ~/.hermes/config.yaml
  - read_hermes_env           snapshot ~/.hermes/.env
  - read_preferred_models     resolve the model-picker glob filter
  - build_settings_schema     compose the SettingDef[] list
  - apply_setting             dispatch by setting id
  - apply_preferred_models    persist the glob list
  - apply_model_setting       persist model.default + provider
  - apply_runtime_profile_setting   switch runtime profiles (LOCAL_MODE.md §1)
  - apply_memory_location_setting   reroute the memory server's LLM to a named location
  - apply_embed_location_setting    set the embedding router's mode (auto/local/cloud)
  - apply_memory_toggle       hermes' BUILT-IN file-memory booleans (MEMORY.md/USER.md)
  - apply_hindsight_setting   hindsight's OWN recall/retain knobs (parley_hindsight_config.py)

Two feature groups landed here 2026-09-07 (docs/LOCAL_MODE.md), plus a
2026-09 relabel of the Memory section itself:

  * ``runtime_profile`` — an enum that reroutes EVERY model call (chat,
    auxiliary, crons, hindsight) between the cloud stack and the local
    llama.cpp server. The mechanics live in parley_runtime_profiles.py;
    this file only declares the setting and injects the side effects.
  * category ``Memory``, group ``Built-in files`` — hermes' own
    MEMORY.md/USER.md toggles (unrelated to hindsight; labeled honestly so
    the two are not confused).
  * category ``Memory``, group ``Hindsight`` — the actual memory server's
    recall/retain behaviour, backed by ``parley_hindsight_config.py``
    (``~/.hermes/hindsight/config.json``), plus the pre-existing readonly
    LLM/embeddings/status lines.

And the exception classes that route _apply_setting failures to
HTTP 400 / 404 in the handler.

Wiring contract: each handler takes ``(adapter, request)`` where
adapter is the calling ``ParleyAdapter`` instance. The helpers
also take ``adapter`` first when they need access to the live
state.db path / etc.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import subprocess
from dataclasses import dataclass
import time
from datetime import datetime
from pathlib import Path
from .parley_env import env_get
from typing import Any, Dict, List, Optional, Set, Tuple

from . import parley_hindsight_config as hc
from . import parley_runtime_profiles as rp

# Guarded aiohttp import — see parley_route_conversations for why.
try:
    from aiohttp import web  # type: ignore[assignment]
except ImportError:  # pragma: no cover
    web = None  # type: ignore[assignment]


logger = logging.getLogger(__name__)

try:
    from . import parley_hermes_config as _hermes_config
except ImportError:  # loaded as a top-level module (tests, ad-hoc)
    import parley_hermes_config as _hermes_config  # type: ignore


class SettingsValidationError(ValueError):
    """Raised by apply_setting when the value is invalid for the
    declared type. Maps to HTTP 400 in handle_update."""


class SettingsNotFoundError(KeyError):
    """Raised by apply_setting when the setting id isn't declared.
    Maps to HTTP 404 in handle_update."""


def read_hermes_config() -> Dict[str, Any]:
    """Snapshot of ~/.hermes/config.yaml as a dict (or {} on failure).
    Used by every settings read so we work from one consistent
    view per request. Raw read — no normalization."""
    try:
        import yaml
        from hermes_cli.config import get_config_path
        cfg_path = get_config_path()
        if not cfg_path.exists():
            return {}
        with open(cfg_path, encoding="utf-8") as f:
            return yaml.safe_load(f) or {}
    except Exception as e:
        logger.warning("[parley] settings: read hermes config failed: %s", e)
        return {}


def read_preferred_models(cfg: Dict[str, Any]) -> List[str]:
    """Resolve the preferred-models glob list. Source of truth:
    ``parley.preferred_models:`` in ~/.hermes/config.yaml (a yaml
    list of glob strings). Falls back to PARLEY_PREFERRED_MODELS
    env (comma-separated) for env-only deployments. Empty result
    = no filter (full catalog)."""
    sk = cfg.get("parley") if isinstance(cfg.get("parley"), dict) else {}
    raw = sk.get("preferred_models")
    if isinstance(raw, list):
        out = [str(g).strip() for g in raw if isinstance(g, str) and str(g).strip()]
        if out:
            return out
    env_raw = (env_get("PARLEY_PREFERRED_MODELS") or "").strip()
    if env_raw:
        return [g.strip() for g in env_raw.split(",") if g.strip()]
    return []


# Probing the local model server on every schema build is deliberate: the
# `local` option's description has to tell the truth about whether the box
# can serve it right now, and a stale cached answer is exactly how you get a
# toggle that says "ready" for a server that died an hour ago. Loopback, so
# both the up and the connection-refused answers are effectively instant; the
# timeout only bounds a HUNG server.
_LOCAL_PROBE_TIMEOUT = 1.5


def read_hermes_env() -> Dict[str, str]:
    """Snapshot of ~/.hermes/.env as a dict (or {} on failure).

    Deliberately the dotenv file rather than ``os.environ``: the .env is what
    ``hindsight-server.service`` loads via ``EnvironmentFile=`` and what the
    memory-profile script writes, so it is the only view that agrees with
    what a restart would pick up. A value inherited into the gateway's
    process environment at boot can be arbitrarily stale.
    """
    try:
        from hermes_cli.config import load_env
        return dict(load_env() or {})
    except Exception as e:
        logger.warning("[parley] settings: read hermes env failed: %s", e)
        return {}


def _probe_local_server(profile: Dict[str, Any]) -> "rp.ServerProbe":
    """Readiness of the local model server described by *profile*.
    Split out as a module-level seam so tests can inject an answer without
    a socket."""
    return rp.probe_model_server(
        rp.local_base_url(profile), rp.local_model_id(profile),
        timeout=_LOCAL_PROBE_TIMEOUT,
    )


def _cloud_model_catalog(
    cfg: Dict[str, Any], preferred: List[str],
    current_provider: str, model_cfg: Any,
) -> List[Dict[str, Any]]:
    """Model-picker options for cloud-routed profiles — unchanged behaviour,
    lifted out of build_settings_schema 2026-09-07 so the local profile can
    swap in a different catalog without paying for OpenRouter round-trips it
    cannot reach while off-grid."""
    import fnmatch
    # Openrouter catalog. Defensive parse: shape can be tuple,
    # dict, or string depending on hermes version. Degrade to "no
    # options" instead of 500ing the whole settings panel.
    catalog: List[Dict[str, Any]] = []
    try:
        from hermes_cli.models import fetch_openrouter_models
        raw = fetch_openrouter_models() or []
        for entry in raw:
            if isinstance(entry, tuple) and len(entry) >= 1:
                mid = str(entry[0] or "").strip()
                tag = str(entry[1] or "").strip() if len(entry) >= 2 else ""
            elif isinstance(entry, dict):
                mid = str(entry.get("id") or "").strip()
                tag = ""
            elif isinstance(entry, str):
                mid = entry.strip()
                tag = ""
            else:
                continue
            if not mid:
                continue
            label = f"{mid} ({tag})" if tag else mid
            catalog.append({"value": mid, "label": label, "group": "OpenRouter", "provider": "openrouter", "model": mid})
    except Exception as e:
        logger.warning("[parley] settings: openrouter catalog fetch failed: %s", e)

    # Filter catalog by preferred globs (empty = no filter).
    if preferred and catalog:
        catalog = [
            e for e in catalog
            if any(fnmatch.fnmatch(e["value"], g) for g in preferred)
        ]

    # Supplement with the LIVE openrouter catalog for any preferred
    # glob whose pattern matched nothing in hermes' curated list.
    # The curated list lags reality — e.g. google/gemma-4* never
    # made it in. The user's explicit glob is authoritative.
    if preferred:
        try:
            import urllib.request
            req = urllib.request.Request(
                "https://openrouter.ai/api/v1/models",
                headers={"Accept": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                payload = json.loads(resp.read().decode())
            live_ids = [
                str(item.get("id") or "").strip()
                for item in (payload.get("data") or [])
                if isinstance(item, dict)
            ]
            seen = {e["value"] for e in catalog}
            for mid in live_ids:
                if not mid or mid in seen:
                    continue
                if any(fnmatch.fnmatch(mid, g) for g in preferred):
                    catalog.append({"value": mid, "label": mid, "group": "OpenRouter", "provider": "openrouter", "model": mid})
                    seen.add(mid)
        except Exception as e:
            logger.warning(
                "[parley] settings: live openrouter supplement failed: %s", e,
            )

    # Pull EVERY other authenticated provider's curated model list
    # (Codex OAuth, Copilot OAuth, Anthropic API key, etc.).
    sk_cfg = cfg.get("parley", {}) if isinstance(cfg.get("parley"), dict) else {}
    exclude_providers = set()
    for p in (sk_cfg.get("exclude_providers") or []):
        if isinstance(p, str):
            exclude_providers.add(p.strip().lower())
    exclude_models_globs = []
    for m in (sk_cfg.get("exclude_models") or []):
        if isinstance(m, str) and m.strip():
            exclude_models_globs.append(m.strip())
    try:
        from hermes_cli.model_switch import list_authenticated_providers
        for prov in list_authenticated_providers(
            current_provider=current_provider,
            current_base_url=str((model_cfg or {}).get("base_url", "") if isinstance(model_cfg, dict) else ""),
            user_providers=cfg.get("providers"),
            custom_providers=cfg.get("custom_providers"),
        ) or []:
            slug = (prov.get("slug") or "").strip()
            name = (prov.get("name") or slug).strip()
            if not slug or slug == "openrouter":
                continue
            if slug.lower() in exclude_providers:
                continue
            for mid in (prov.get("models") or []):
                mid_s = str(mid).strip()
                if not mid_s:
                    continue
                encoded = f"{slug}:{mid_s}"
                if exclude_models_globs and any(
                    fnmatch.fnmatch(encoded, g) for g in exclude_models_globs
                ):
                    continue
                catalog.append({
                    "value": encoded,
                    "label": mid_s,
                    "group": name,
                    # Structured route: a slug may itself contain ":"
                    # (custom:<name>), so never re-split "value".
                    "provider": slug,
                    "model": mid_s,
                })
    except Exception as e:
        logger.warning(
            "[parley] settings: list_authenticated_providers failed: %s", e,
        )

    # Ordering + the "always show the current value" insert are the
    # caller's job now: both are shared with the local catalog.
    return catalog


def _local_model_catalog(
    profile: Dict[str, Any], probe: "rp.ServerProbe",
) -> List[Dict[str, Any]]:
    """Model-picker options in the ``local`` profile: whatever the local
    server actually lists (LOCAL_MODE.md §1 rule 3). Values are bare model
    ids — the provider comes from the profile, not from a ``<slug>:`` prefix,
    because the local provider slug (``custom:local-fallback``) already
    contains a colon and would not survive apply_model_setting's decoder."""
    ids = list(probe.models)
    if not ids:
        # Server down: still show what the profile is pinned to, so the
        # picker reports the truth rather than an empty dropdown.
        pinned = rp.local_model_id(profile)
        ids = [pinned] if pinned else []
    return [{"value": mid, "label": mid, "group": "Local server"} for mid in ids]


def _runtime_profile_setting(
    active: str, profiles: Dict[str, Any], probe: "rp.ServerProbe",
) -> Dict[str, Any]:
    """The one enum that reroutes every model call (LOCAL_MODE.md §1 rule 1).

    Option descriptions are built from the profiles' OWN values, so a box
    whose cloud profile points somewhere unusual describes itself correctly.
    """
    def _summary(name: str) -> str:
        model = (profiles.get(name) or {}).get("model") or {}
        if not isinstance(model, dict):
            return ""
        mid = str(model.get("default") or "").strip()
        prov = str(model.get("provider") or "").strip()
        return " · ".join(x for x in (prov, mid) if x)

    # docs/LOCAL_MODE.md §2 "Low-context mode", in one sentence for the enum.
    _LOCAL_DIET_NOTE = (
        "Heavy tools load on demand via tool search, some skill categories "
        "are hidden, and memory recall is capped."
    )

    options = []
    for name in sorted(profiles):
        desc = _summary(name)
        if name == rp.LOCAL_PROFILE:
            # The doc's rule: you cannot toggle into a dead mode, so say up
            # front whether it is alive. The preflight enforces it; this is
            # only so the user is not guessing before they click.
            desc = " ".join(x for x in (desc, _LOCAL_DIET_NOTE) if x)
            desc = f"{desc} — {'ready' if probe.ok else 'server not responding'}".strip(" —")
        elif name == rp.DEFAULT_PROFILE:
            desc = f"{desc} — needs the internet".strip(" —")
        options.append({
            "value": name,
            "label": name.capitalize(),
            "description": desc or name,
        })
    return {
        "id": "runtime_profile",
        "label": "Runtime profile",
        "description": (
            "Local = all on this machine, works offline. Cloud = chat in the "
            "cloud. Memory rows below follow it unless pinned; open chats "
            "switch once evicted."
        ),
        "category": "Agent",
        # Sub-heading within the Agent category (LOCAL_MODE.md §1 rule 1).
        # The PWA renders `group` as a heading above the first setting
        # carrying it — see the protocol's Setting fields.
        "group": _RUNTIME_GROUP,
        "type": "enum",
        "value": active,
        "options": options,
    }


# hermes config paths behind the two writable "Built-in files" toggles.
# These are hermes' OWN file-based memory (MEMORY.md / USER.md) — NOT
# hindsight. Kept distinct from the `_HINDSIGHT_*` maps below so the two
# systems can never be confused at the dispatch layer either.
_MEMORY_TOGGLES = {
    "memory_enabled": "memory.memory_enabled",
    "memory_user_profile": "memory.user_profile_enabled",
}

# Settings ids -> parley_hindsight_config.py JSON keys. All five are backed
# by ~/.hermes/hindsight/config.json, read fresh per new agent/session (no
# restart) — see that module's docstring.
_HINDSIGHT_SETTINGS = {
    "memory_recall": hc.KEY_AUTO_RECALL,
    "memory_recall_max_tokens": hc.KEY_RECALL_MAX_TOKENS,
    "memory_recall_budget": hc.KEY_RECALL_BUDGET,
    "memory_retain": hc.KEY_AUTO_RETAIN,
    "memory_retain_every_n_turns": hc.KEY_RETAIN_EVERY_N_TURNS,
}

# Declared but never accepted on POST. The PWA renders `readonly: true` as a
# value line and never submits it; apply_setting rejects one anyway, because
# "the client won't do that" is not a validation strategy.
_MEMORY_READONLY = ("memory_status",)

# hindsight rereads its config file per NEW agent/session, not mid-session —
# repeated verbatim on every writable Hindsight field's description so the
# Settings panel doesn't imply an in-flight chat changes behaviour.
_APPLIES_TO_NEW_CHATS = "Applies to new chats — an already-open conversation keeps what it read until it resets."


# ── Settings › Memory › "Where it runs" ───────────────────────────────
#
# Two enums, side by side, for the two models the memory server uses:
#
#   memory_llm_location        the extraction/reflect LLM. Options come from
#                              ``parley.memory_locations.llm`` in hermes' config:
#       parley:
#         memory_locations:
#           llm:
#             local: {llm_provider: openai,     llm_model: qwen4-35b-a3b, llm_base_url: http://127.0.0.1:8000/v1}
#             cloud: {llm_provider: openrouter, llm_model: qwen/qwen3.6-35b-a3b, llm_api_key_env: OPENROUTER_API_KEY}
#                              ``llm_api_key_env`` names the .env variable whose
#                              value becomes HINDSIGHT_API_LLM_API_KEY on switch
#                              (hindsight has ONE key slot for every provider);
#                              only the NAME ever leaves the server.
#   memory_embeddings_location the embedding endpoint's policy. The model is
#                              fixed (the stored vectors belong to it); what
#                              can change is where it is computed, which is the
#                              embedding router's mode: auto / local / cloud.
#                              Options and readiness come from the router's
#                              own /health, so nothing here names a vendor.
#
# The PWA renders the enums and POSTs a name; everything that knows what a
# name means (env keys, restarts, probes) lives here. Both values are
# derived from what .env actually says — a runtime-profile switch (which
# also writes the LLM keys) is reflected truthfully, not remembered.
MEMORY_LOCATIONS_PATH = "parley.memory_locations.llm"
MEMORY_LOCATION_SID = "memory_llm_location"
EMBED_LOCATION_SID = "memory_embeddings_location"
_MEMORY_LOCATION_CUSTOM = "custom"
# Memory is part of the agent: every memory row is category "Agent" and
# lands in the Agent pane under these group headings (2026-09-27; the PWA
# no longer has a Memory pane).
MEMORY_CATEGORY = "Agent"
# Group headings, in pane order: the location rows sit right under the
# one-click Runtime profile they follow (Regression: the settings were hard to discover when they were a screen apart).
_RUNTIME_GROUP = "Where models run"
_FILES_GROUP = "Memory · Hermes notes"
_HINDSIGHT_GROUP = "Memory · Hindsight"
_WHERE_IT_RUNS = _RUNTIME_GROUP
ENV_EMBED_ROUTER_MODE = rp.ENV_EMBED_ROUTER_MODE
EMBED_ROUTER_MODES = rp.EMBED_MODES
FOLLOW_PROFILE = "profile"
_DEFAULT_EMBED_ROUTER_SCRIPT = str(
    Path(__file__).resolve().parent.parent / "scripts" / "apply-embed-router-mode.sh"
)


@dataclass(frozen=True)
class MemoryLocation:
    spec: "rp.MemorySpec"
    api_key_env: str = ""


def _selected(cfg: Dict[str, Any], path: str) -> str:
    return str(rp._get_path(cfg, path) or FOLLOW_PROFILE).strip() or FOLLOW_PROFILE


def _write_selected_marker(path: str, value: str) -> None:
    """Persist a "Where it runs" pin with hermes' comment-preserving
    single-key writer (save_config would strip the annotated config)."""
    _hermes_config.write_keys({path: value})


def _profile_memory(cfg: Dict[str, Any], env: Dict[str, str]) -> Tuple[str, Dict[str, Any]]:
    """(active profile name, its memory block) — what "follow profile" resolves to."""
    active = rp.read_active_profile(cfg)
    profiles = rp.read_profiles(cfg, env)
    mem = (profiles.get(active) or {}).get("memory")
    return active, (dict(mem) if isinstance(mem, dict) else {})


def _location_for_spec(locations: Dict[str, MemoryLocation], provider: str, model: str, base_url: str) -> Optional[str]:
    for name, loc in locations.items():
        if (loc.spec.provider, loc.spec.model, loc.spec.base_url) == (provider, model, base_url):
            return name
    return None


def _memory_locations(cfg: Dict[str, Any]) -> Dict[str, MemoryLocation]:
    raw = rp._get_path(cfg, MEMORY_LOCATIONS_PATH)
    out: Dict[str, MemoryLocation] = {}
    if not isinstance(raw, dict):
        return out
    for name, spec in raw.items():
        if not isinstance(spec, dict):
            continue
        provider = str(spec.get("llm_provider") or "").strip()
        model = str(spec.get("llm_model") or "").strip()
        if provider and model:
            out[str(name)] = MemoryLocation(
                spec=rp.MemorySpec(
                    provider=provider, model=model,
                    base_url=str(spec.get("llm_base_url") or "").strip(),
                ),
                api_key_env=str(spec.get("llm_api_key_env") or "").strip(),
            )
    return out


def _current_memory_location(env: Dict[str, str], locations: Dict[str, MemoryLocation]) -> str:
    cur = (
        (env.get(rp.ENV_MEMORY_PROVIDER) or "").strip(),
        (env.get(rp.ENV_MEMORY_MODEL) or "").strip(),
        (env.get(rp.ENV_MEMORY_BASE_URL) or "").strip(),
    )
    for name, loc in locations.items():
        if (loc.spec.provider, loc.spec.model, loc.spec.base_url) == cur:
            return name
    return _MEMORY_LOCATION_CUSTOM


def _is_loopback(base_url: str) -> bool:
    host = (base_url.split("://", 1)[-1].split("/", 1)[0].split(":", 1)[0]).lower()
    return host in ("127.0.0.1", "localhost", "::1", "[::1]")


def _memory_location_setting(cfg: Dict[str, Any], env: Dict[str, str]) -> Dict[str, Any]:
    locations = _memory_locations(cfg)
    current = _current_memory_location(env, locations)
    pinned = _selected(cfg, rp.MEMORY_LLM_SELECTED_PATH)
    active, pmem = _profile_memory(cfg, env)
    p_provider = str(pmem.get("llm_provider") or "").strip()
    p_model = str(pmem.get("llm_model") or "").strip()
    p_base = str(pmem.get("llm_base_url") or "").strip()
    p_name = _location_for_spec(locations, p_provider, p_model, p_base)

    def _option_label(name: str, loc: MemoryLocation) -> str:
        """``Local (qwen3.6-35b-a3b)`` — the model in parentheses; a problem
        (server down, key missing) is appended only when there is one."""
        spec = loc.spec
        label = f"{name.capitalize()} ({spec.model})"
        if _is_loopback(spec.base_url):
            probe = _probe_memory_location(spec)
            if not probe.ok:
                label += " — not responding"
        elif loc.api_key_env and not (env.get(loc.api_key_env) or "").strip():
            label += f" — no {loc.api_key_env}"
        return label

    if p_name:
        resolved = _option_label(p_name, locations[p_name])
    elif p_provider:
        resolved = f"{p_provider} ({p_model})"
    else:
        resolved = "nothing set"
    options = [{"value": FOLLOW_PROFILE, "label": f"Follow profile → {resolved}"}]
    for name, loc in locations.items():
        options.append({"value": name, "label": _option_label(name, loc)})
    if current == _MEMORY_LOCATION_CUSTOM:
        options.append({"value": _MEMORY_LOCATION_CUSTOM, "label": "Custom (as configured in .env)"})
    # Value: the pin when it is honoured by .env; otherwise what .env says
    # (a pin the profile switch or a hand edit has since overridden shows
    # as the explicit current location, never as a stale "follow").
    if pinned == FOLLOW_PROFILE:
        value = FOLLOW_PROFILE if (p_name or _MEMORY_LOCATION_CUSTOM) == current or not p_provider else current
    else:
        value = pinned if pinned == current else current
    return {
        "id": MEMORY_LOCATION_SID,
        "label": "Memory model",
        "description": (
            "Extracts facts when memories are saved. Local runs one save at a "
            "time (about 2 min each); pick Cloud to clear a backlog. Switching "
            "restarts the memory server."
        ),
        "category": MEMORY_CATEGORY,
        "group": _WHERE_IT_RUNS,
        "type": "enum",
        "value": value,
        "options": options,
    }


def _probe_embed_router(base_url: str) -> Dict[str, Any]:
    """The embedding router's /health (mode, local_up, remote_configured,
    model). Empty dict when it does not answer. Module-level seam for tests."""
    root = rp._server_root(base_url)
    if not root:
        return {}
    try:
        status, body = rp._http_get(f"{root}/health", _LOCAL_PROBE_TIMEOUT)
        payload = json.loads(body.decode("utf-8", "replace")) if body else {}
        return payload if isinstance(payload, dict) and status in (200, 503) else {}
    except Exception:
        return {}


def _embed_location_setting(env: Dict[str, str]) -> Dict[str, Any]:
    router_url = (env.get("HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL") or "").strip()
    health = _probe_embed_router(router_url) if router_url else {}
    current = (env.get(ENV_EMBED_ROUTER_MODE) or "auto").strip().lower()
    if current not in EMBED_ROUTER_MODES:
        current = "auto"
    cfg = read_hermes_config()
    pinned = _selected(cfg, rp.MEMORY_EMBED_SELECTED_PATH)
    active, pmem = _profile_memory(cfg, env)
    p_mode = str(pmem.get("embeddings_mode") or "").strip().lower() or "auto"
    value = FOLLOW_PROFILE if (pinned == FOLLOW_PROFILE and p_mode == current) else current
    labels = {"auto": "Auto (local first, cloud if it fails)", "local": "Local only", "cloud": "Cloud only"}
    model = str(health.get("model") or "") if health else ""
    if health:
        # a problem is appended only when there is one
        if not health.get("local_up"):
            labels["local"] += " — not responding"
            labels["auto"] += " — local not responding"
        if not health.get("remote_configured"):
            labels["cloud"] += " — no key"
    label = f"Memory embeddings ({model})" if model else "Memory embeddings"
    problem = "" if health else " The embedding router is not answering, so switching will fail."
    return {
        "id": EMBED_LOCATION_SID,
        "label": label,
        "description": (
            "Where memories and recall queries are embedded. Auto tries the local "
            "server first and falls back to the cloud. The model is fixed, so "
            "changing it means a re-index." + problem
        ),
        "category": MEMORY_CATEGORY,
        "group": _WHERE_IT_RUNS,
        "type": "enum",
        "value": value,
        "options": [{"value": FOLLOW_PROFILE, "label": f"Follow profile → {labels[p_mode].split(' (')[0].split(' —')[0]}"}]
                   + [{"value": m, "label": labels[m]} for m in EMBED_ROUTER_MODES],
    }


def _embed_router_script() -> Path:
    return Path(os.environ.get("PARLEY_EMBED_ROUTER_SCRIPT") or _DEFAULT_EMBED_ROUTER_SCRIPT).expanduser()


def _apply_embed_router_mode(mode: str) -> None:
    """Hand the router's mode change to the repo script and wait for it."""
    script = _embed_router_script()
    if not script.exists():
        raise SettingsValidationError(
            f"embed router script not found at {script}; set PARLEY_EMBED_ROUTER_SCRIPT "
            f"or check backends/hermes/scripts/ in this repo"
        )
    try:
        proc = subprocess.run(
            [str(script), mode], capture_output=True, text=True, timeout=_memory_script_timeout(),
        )
    except subprocess.TimeoutExpired:
        raise SettingsValidationError(
            f"embed router script did not finish within {_memory_script_timeout():.0f}s"
        )
    except OSError as e:
        raise SettingsValidationError(f"could not run {script}: {e}")
    if proc.returncode != 0:
        tail = ((proc.stderr or "") + (proc.stdout or "")).strip().splitlines()
        raise SettingsValidationError(
            "embedding location switch failed: " + (tail[-1] if tail else f"exit {proc.returncode}")
        )


def apply_embed_location_setting(value: Any) -> Dict[str, Any]:
    """POST /v1/settings/memory_embeddings_location — set the embedding
    router's mode: validate against its /health → .env → restart."""
    if not isinstance(value, str) or value.strip().lower() not in EMBED_ROUTER_MODES + (FOLLOW_PROFILE,):
        raise SettingsValidationError(
            f"memory_embeddings_location must be one of {', '.join((FOLLOW_PROFILE,) + EMBED_ROUTER_MODES)}"
        )
    choice = value.strip().lower()
    env = read_hermes_env()
    cfg = read_hermes_config()
    if choice == FOLLOW_PROFILE:
        _, pmem = _profile_memory(cfg, env)
        mode = str(pmem.get("embeddings_mode") or "").strip().lower() or "auto"
    else:
        mode = choice
    router_url = (env.get("HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL") or "").strip()
    health = _probe_embed_router(router_url) if router_url else {}
    if not health:
        raise SettingsValidationError("embedding router is not answering; cannot switch its mode")
    if mode == "local" and not health.get("local_up"):
        raise SettingsValidationError("cannot switch embeddings to local only: the local embedding server is not responding")
    if mode == "cloud" and not health.get("remote_configured"):
        raise SettingsValidationError("cannot switch embeddings to cloud only: the router has no cloud key configured")
    current = (env.get(ENV_EMBED_ROUTER_MODE) or "auto").strip().lower()
    if current != mode:
        _apply_embed_router_mode(mode)
    if _selected(cfg, rp.MEMORY_EMBED_SELECTED_PATH) != choice:
        _write_selected_marker(rp.MEMORY_EMBED_SELECTED_PATH, choice)
    logger.info("[parley] memory embedding location now %s (%s)", choice, mode)
    return _updated_def(EMBED_LOCATION_SID, {
        "id": EMBED_LOCATION_SID, "label": "Memory embeddings",
        "category": MEMORY_CATEGORY, "group": _WHERE_IT_RUNS, "type": "enum", "value": choice, "options": [],
    })


def _probe_memory_location(spec: "rp.MemorySpec") -> "rp.ServerProbe":
    """Readiness of a loopback location's server. Module-level seam for tests."""
    return rp.probe_model_server(spec.base_url, spec.model, timeout=_LOCAL_PROBE_TIMEOUT)


def apply_memory_location_setting(value: Any) -> Dict[str, Any]:
    """POST /v1/settings/memory_llm_location — reroute the memory server's
    LLM to a named location: preflight (loopback only) → .env → restart."""
    if not isinstance(value, str) or not value.strip():
        raise SettingsValidationError("memory_llm_location value must be a non-empty string")
    choice = value.strip()
    cfg = read_hermes_config()
    env = read_hermes_env()
    locations = _memory_locations(cfg)
    if choice == FOLLOW_PROFILE:
        active, pmem = _profile_memory(cfg, env)
        provider = str(pmem.get("llm_provider") or "").strip()
        model = str(pmem.get("llm_model") or "").strip()
        base_url = str(pmem.get("llm_base_url") or "").strip()
        if not (provider and model):
            raise SettingsValidationError(f"runtime profile {active!r} does not set a memory LLM to follow")
        name = _location_for_spec(locations, provider, model, base_url)
        loc = locations[name] if name else MemoryLocation(spec=rp.MemorySpec(provider=provider, model=model, base_url=base_url))
        name = name or _MEMORY_LOCATION_CUSTOM
    else:
        name = choice
        loc = locations.get(name)
        if loc is None:
            known = ", ".join(sorted(locations)) or "none configured"
            raise SettingsValidationError(
                f"unknown memory location {name!r} (known: {known}; add one under {MEMORY_LOCATIONS_PATH})"
            )
    spec = loc.spec
    if _is_loopback(spec.base_url):
        probe = _probe_memory_location(spec)
        if not probe.ok:
            raise SettingsValidationError(f"cannot switch memory to {name}: {probe.detail}")
    key_value = None
    if loc.api_key_env:
        key_value = (env.get(loc.api_key_env) or "").strip()
        if not key_value:
            raise SettingsValidationError(
                f"cannot switch memory to {name}: {loc.api_key_env} is not set in .env"
            )
    cur = ((env.get(rp.ENV_MEMORY_PROVIDER) or "").strip(), (env.get(rp.ENV_MEMORY_MODEL) or "").strip(),
           (env.get(rp.ENV_MEMORY_BASE_URL) or "").strip())
    if cur != (spec.provider, spec.model, spec.base_url):
        updates: Dict[str, Optional[str]] = {
            rp.ENV_MEMORY_PROVIDER: spec.provider,
            rp.ENV_MEMORY_MODEL: spec.model,
            rp.ENV_MEMORY_BASE_URL: spec.base_url or None,
        }
        if key_value:
            # hindsight has one key slot for every provider; copy the named
            # key into it. The value never appears in the schema or the log.
            updates["HINDSIGHT_API_LLM_API_KEY"] = key_value
        _write_hermes_env(updates)
        _restart_memory_server(spec)
    if _selected(cfg, rp.MEMORY_LLM_SELECTED_PATH) != choice:
        _write_selected_marker(rp.MEMORY_LLM_SELECTED_PATH, choice)
    logger.info("[parley] memory LLM location now %s (%s: %s)", choice, name, " ".join(spec.as_args()))
    return _updated_def(MEMORY_LOCATION_SID, {
        "id": MEMORY_LOCATION_SID, "label": "Memory model",
        "category": MEMORY_CATEGORY, "group": _WHERE_IT_RUNS, "type": "enum", "value": choice, "options": [],
    })


def _memory_settings(cfg: Dict[str, Any], env: Dict[str, str]) -> List[Dict[str, Any]]:
    """Agent pane, memory part. Two groups after "Where models run":

    ``Memory · Hermes notes`` — hermes' own MEMORY.md/USER.md files.
    ``Memory · Hindsight``   — the memory SERVER's recall/retain knobs
    (``parley_hindsight_config.py``) and one status line.

    Copy is one sentence per row: the first-time reader scans labels and
    a short hint; anything longer belongs in docs/LOCAL_MODE.md.
    """
    mem = cfg.get("memory") if isinstance(cfg.get("memory"), dict) else {}
    hs = hc.effective_values(hc.read_config(hc.config_path()))

    def _row(sid: str, label: str, description: str, group: str, **rest: Any) -> Dict[str, Any]:
        return {"id": sid, "label": label, "description": description,
                "category": MEMORY_CATEGORY, "group": group, **rest}

    return [
        _row("memory_enabled", "Notes file (MEMORY.md)",
             "Hermes' own free-form notes file. Not Hindsight.",
             _FILES_GROUP, type="toggle", value=bool(mem.get("memory_enabled", True))),
        _row("memory_user_profile", "User profile (USER.md)",
             "Hermes' own running profile of you. Not Hindsight.",
             _FILES_GROUP, type="toggle", value=bool(mem.get("user_profile_enabled", True))),
        _row("memory_recall", "Recall",
             "Fetch relevant memories in the background and inject them into the next turn.",
             _HINDSIGHT_GROUP, type="toggle", value=hs[hc.KEY_AUTO_RECALL]),
        _row("memory_recall_max_tokens", "Recall token cap",
             "Most recalled tokens added to a prompt.",
             _HINDSIGHT_GROUP, type="slider", value=hs[hc.KEY_RECALL_MAX_TOKENS],
             min=hc.RECALL_MAX_TOKENS_RANGE[0], max=hc.RECALL_MAX_TOKENS_RANGE[1], step=100),
        _row("memory_recall_budget", "Recall depth",
             "How far the memory graph is searched per recall.",
             _HINDSIGHT_GROUP, type="enum", value=hs[hc.KEY_RECALL_BUDGET],
             options=[{"value": b, "label": b.capitalize()} for b in hc.RECALL_BUDGETS]),
        _row("memory_retain", "Retain",
             "Save each turn: facts are extracted by the memory model chosen above (the slow part).",
             _HINDSIGHT_GROUP, type="toggle", value=hs[hc.KEY_AUTO_RETAIN]),
        _row("memory_retain_every_n_turns", "Retain every",
             "Turns between saves; higher = fewer, bigger saves.",
             _HINDSIGHT_GROUP, type="slider", value=hs[hc.KEY_RETAIN_EVERY_N_TURNS],
             min=hc.RETAIN_EVERY_N_TURNS_RANGE[0], max=hc.RETAIN_EVERY_N_TURNS_RANGE[1], step=1),
        _row("memory_status", "Status",
             "Memory server · last save · LLM errors in 24h.",
             _HINDSIGHT_GROUP, type="text", value=memory_status_text(), readonly=True),
    ]


def build_settings_schema() -> List[Dict[str, Any]]:
    """Build the SettingDef[] list. Reads hermes config.yaml for
    the current model + the preferred-models glob filter (under
    ``parley.preferred_models:``). Picker options merge OpenRouter
    (filtered by user's preferred-globs) with EVERY other
    authenticated provider's curated model list (e.g. openai-codex
    OAuth, copilot, anthropic). Provider is encoded into the option
    value: OpenRouter entries stay bare (vendor/model), every other
    provider prefixes with ``<slug>:`` (e.g. ``openai-codex:gpt-5.5``).
    apply_model_setting parses the prefix back to route the switch
    to the right provider.

    In the ``local`` runtime profile the picker instead lists the local
    server's own /v1/models (LOCAL_MODE.md §1 rule 3) — the cloud catalog
    is not just wrong there, it is unreachable off-grid."""
    cfg = read_hermes_config()
    env = read_hermes_env()

    # Current model + provider — hermes stores model as scalar
    # (``model: google/gemma-4-26b-a4b-it``) or dict (``model:
    # {default: ..., provider: ...}``); handle both. Default
    # provider when unset is "openrouter" (matches hermes default).
    current_model = ""
    current_provider = "openrouter"
    model_cfg = cfg.get("model")
    if isinstance(model_cfg, dict):
        current_model = (model_cfg.get("default") or "").strip()
        current_provider = (model_cfg.get("provider") or "openrouter").strip()
    elif isinstance(model_cfg, str):
        current_model = model_cfg.strip()
    if current_provider == "openrouter" or not current_model:
        current_value = current_model
    else:
        current_value = f"{current_provider}:{current_model}"

    preferred = read_preferred_models(cfg)

    active_profile = rp.read_active_profile(cfg)
    profiles = rp.read_profiles(cfg, env)
    local_profile = profiles.get(rp.LOCAL_PROFILE) or {}
    probe = _probe_local_server(local_profile)

    if active_profile == rp.LOCAL_PROFILE:
        # The local picker's values are bare model ids (the local provider
        # slug already contains a colon and cannot be prefix-encoded), so
        # the current value has to be bare too or nothing matches and the
        # picker shows a phantom "Current" row.
        current_value = current_model
        catalog = _local_model_catalog(local_profile, probe)
    else:
        catalog = _cloud_model_catalog(cfg, preferred, current_provider, model_cfg)

    # Always include the current model in options[] so the picker
    # can show "what's set now" even if the catalog filter excluded
    # it. Use the encoded value (with provider prefix for non-
    # openrouter) so the picker matches what's stored.
    if current_value and not any(e["value"] == current_value for e in catalog):
        catalog.insert(0, {
            "value": current_value,
            "label": current_value,
            "group": "Current",
        })

    _GROUP_RANK = {"Current": 0, "Local server": 0, "OpenRouter": 1}
    catalog.sort(key=lambda e: (
        _GROUP_RANK.get(e.get("group", ""), 2),
        (e.get("group") or "").lower(),
        (e.get("label") or "").lower(),
    ))

    return [
        {
            "id": "model",
            "label": "Model",
            "description": "Answers your messages. Groups = OpenRouter plus every provider hermes is signed into.",
            "category": "Agent",
            "type": "enum",
            "value": current_value,
            "options": catalog,
        },
        {
            "id": "preferred_models",
            "label": "OpenRouter filter",
            "description": (
                "Trims the OpenRouter group above (e.g. anthropic/*). Signed-in "
                "providers always show in full. Empty = whole catalog."
            ),
            "category": "Agent",
            "type": "string-list",
            "value": preferred,
            "placeholder": "e.g. anthropic/* + Enter",
        },
        # The cron model row only in cloud profiles: the local profile runs
        # cron on its own model (parley_runtime_profiles clears cron.model).
        *([] if active_profile == rp.LOCAL_PROFILE else [_cron_model_setting(cfg, catalog, current_value)]),
        _runtime_profile_setting(active_profile, profiles, probe),
        # The two memory-model rows follow the profile they default to.
        _memory_location_setting(cfg, env),
        _embed_location_setting(env),
        *_memory_settings(cfg, env),
        *_message_filter_settings(),
    ]


CRON_MODEL_SID = "cron_model"


def _cron_option_value(provider: str, model: str) -> str:
    """A cron-model option value: the (provider, model) pair as a JSON array,
    so a provider slug that contains ":" (custom:<name>) cannot be mis-split."""
    return json.dumps([provider, model], separators=(",", ":"))


def _cron_model_value(cfg: Dict[str, Any]) -> str:
    """``cron.model`` + ``cron.model_provider`` as an option value; "" when unset."""
    cron = cfg.get("cron") if isinstance(cfg.get("cron"), dict) else {}
    model = str(cron.get("model") or "").strip()
    provider = str(cron.get("model_provider") or "").strip()
    if not provider:
        # Hermes then resolves the provider from the chat model's config
        # (cron.scheduler._resolve_job_runtime: requested=None), else OpenRouter.
        chat = cfg.get("model") if isinstance(cfg.get("model"), dict) else {}
        provider = str(chat.get("provider") or "").strip() or "openrouter"
    return _cron_option_value(provider, model) if model else ""


def _cron_model_setting(cfg: Dict[str, Any], catalog: List[Dict[str, Any]], chat_value: str) -> Dict[str, Any]:
    """Settings › Tasks › "Model for scheduled jobs" — Hermes' ``cron.model``.

    How Hermes resolves a cron run's model (cron.scheduler.
    _load_cron_job_config, re-read on EVERY tick, no cache — so a change
    applies from the next run without a restart): the job's own pin, else
    ``cron.model`` (+ ``cron.model_provider``), else the main chat model.
    Unset is therefore "same as the chat model", offered as "". A job's
    legacy ``model_snapshot`` key is not read by Hermes at all.

    Options are the chat model row's own catalog entries that carry a
    structured (provider, model) route; values are those pairs as JSON. A
    write must name one of these options exactly (apply_cron_model_setting).
    Hermes exposes no per-account entitlement list, so a choice is not
    checked against the account: a refusal shows up as the run's diagnosis."""
    value = _cron_model_value(cfg)
    chat_label = next((o.get("label") for o in catalog if o.get("value") == chat_value), chat_value) or "unset"
    options: List[Dict[str, Any]] = [{"value": "", "label": f"Same as chat model ({chat_label})", "group": "Default"}]
    for o in catalog:
        if o.get("provider") and o.get("model"):
            options.append({"value": _cron_option_value(str(o["provider"]), str(o["model"])),
                            "label": str(o.get("label") or o["model"]), "group": str(o.get("group") or "Models")})
    if value and not any(o["value"] == value for o in options):
        provider, model = json.loads(value)
        options.insert(1, {"value": value, "label": f"{model} via {provider}", "group": "Current"})
    return {
        "id": CRON_MODEL_SID,
        "label": "Model for scheduled jobs",
        "description": "Used by every job without its own model. Changes apply from each job's next run.",
        "category": "Tasks",
        "type": "enum",
        "value": value,
        "options": options,
    }


def _cron_route_text_ok(text: str) -> bool:
    return 0 < len(text) <= 256 and text.isprintable() and text == text.strip()


def apply_cron_model_setting(value: Any) -> Dict[str, Any]:
    """Write ``cron.model``/``cron.model_provider`` in ONE comment- and
    symlink-preserving config update (parley_route_jobs._write_cron_default).

    Only a value the row itself offers is accepted (400 otherwise); the pair
    is read from the value's JSON, never split on ":". Not offered in the
    local runtime profile. Per-job pins are left alone."""
    if not isinstance(value, str):
        raise SettingsValidationError("cron_model value must be a string")
    row = next((d for d in build_settings_schema() if d.get("id") == CRON_MODEL_SID), None)
    if row is None:
        raise SettingsValidationError("the scheduled-jobs model is not set here in the local runtime profile")
    if value not in {o.get("value") for o in row.get("options") or []}:
        raise SettingsValidationError("cron_model must be one of the offered models")
    if value:
        try:
            provider, model = json.loads(value)
        except (ValueError, TypeError) as err:
            raise SettingsValidationError("cron_model value not understood") from err
        if not (isinstance(provider, str) and isinstance(model, str)
                and _cron_route_text_ok(provider) and _cron_route_text_ok(model)):
            raise SettingsValidationError("cron_model value not understood")
    else:
        provider, model = "", ""
    try:
        from . import parley_route_jobs as jobs
    except ImportError:  # loaded as a top-level module (tests)
        import parley_route_jobs as jobs  # type: ignore
    try:
        jobs._write_cron_default(model, provider)
    except _hermes_config.ConfigWriteRefused:
        raise
    except Exception as err:
        logger.exception("[parley] cron model persist failed")
        raise SettingsValidationError(f"failed to write hermes config: {err}") from err
    return _updated_def(CRON_MODEL_SID, {**row, "value": value})


MESSAGE_FILTERS_SID = "message_filters"
MESSAGE_FILTERS_BUILTIN_SID = "message_filters_builtin"
MESSAGE_FILTERS_CONFIG_PATH = "parley.message_filters"


def _message_filter_settings() -> List[Dict[str, Any]]:
    """Settings → Notifications → Message filters (parley_message_filters,
    2026-11-19): the user's own hide patterns, plus a read-only line
    naming the built-in rules so nobody wonders where a notice went."""
    from . import parley_message_filters as mf
    return [
        {
            "id": MESSAGE_FILTERS_SID,
            "label": "Hide agent messages matching",
            "description": (
                "Regular expressions, case-insensitive. An agent message that matches "
                "any of them is dropped before it reaches the chat, the unread count or "
                "a notification on any device — e.g. ^💾 or recalled \\d+ memories."
            ),
            "category": "Notifications",
            "type": "string-list",
            "value": mf.user_patterns(),
            "placeholder": "regular expression + Enter",
            "advanced": True,
        },
        {
            "id": MESSAGE_FILTERS_BUILTIN_SID,
            "label": "Always hidden",
            "description": "Gateway notices Parley filters by default.",
            "category": "Notifications",
            "type": "text",
            "value": mf.describe_builtin(),
            "readonly": True,
            "advanced": True,
        },
    ]


def apply_message_filters_setting(value: Any) -> Dict[str, Any]:
    """Validate, install in-process, persist under ``parley.message_filters``."""
    from . import parley_message_filters as mf
    if not isinstance(value, list):
        raise SettingsValidationError("message_filters value must be a list of strings")
    try:
        cleaned = mf.set_user_patterns(value)
    except mf.PatternError as err:
        raise SettingsValidationError(str(err)) from err
    try:
        _write_selected_marker(MESSAGE_FILTERS_CONFIG_PATH, cleaned)
    except Exception as err:
        logger.warning("[parley] settings: persisting message_filters failed: %s", err)
    return _updated_def(MESSAGE_FILTERS_SID, {
        "id": MESSAGE_FILTERS_SID, "label": "Hide agent messages matching",
        "category": "Notifications", "type": "string-list", "value": cleaned,
    })


def apply_setting(sid: str, value: Any) -> Dict[str, Any]:
    """Apply one setting and return the updated def. Synchronous —
    called from a thread executor since switch_model + config
    write are blocking. Raises SettingsValidationError /
    SettingsNotFoundError to map to 400 / 404 respectively."""
    if sid == "model":
        return apply_model_setting(value)
    if sid == "preferred_models":
        return apply_preferred_models_setting(value)
    if sid == CRON_MODEL_SID:
        return apply_cron_model_setting(value)
    if sid == MESSAGE_FILTERS_SID:
        return apply_message_filters_setting(value)
    if sid == MESSAGE_FILTERS_BUILTIN_SID:
        raise SettingsValidationError(f"{sid} is read-only")
    if sid == "runtime_profile":
        return apply_runtime_profile_setting(value)
    if sid == MEMORY_LOCATION_SID:
        return apply_memory_location_setting(value)
    if sid == EMBED_LOCATION_SID:
        return apply_embed_location_setting(value)
    if sid in _MEMORY_TOGGLES:
        return apply_memory_toggle(sid, value)
    if sid in _HINDSIGHT_SETTINGS:
        return apply_hindsight_setting(sid, value)
    if sid in _MEMORY_READONLY:
        # Declared with ``readonly: true``; the PWA never POSTs one, but a
        # 400 beats silently accepting a write we have nowhere to put.
        raise SettingsValidationError(f"{sid} is read-only")
    raise SettingsNotFoundError(f"unknown setting: {sid}")


def _updated_def(sid: str, fallback: Dict[str, Any]) -> Dict[str, Any]:
    """Re-derive the schema and return one def — the contract's "return the
    full def so the agent can surface side-effects"."""
    for s_def in build_settings_schema():
        if s_def.get("id") == sid:
            return s_def
    return fallback


def apply_preferred_models_setting(value: Any) -> Dict[str, Any]:
    """Persist the preferred-models glob list to ~/.hermes/config.yaml
    under ``parley.preferred_models:``. The next /v1/settings/schema
    response uses the new list to filter the catalog. Already-cached
    agents are unaffected — this knob is purely a UI filter, not an
    agent-runtime setting."""
    if not isinstance(value, list):
        raise SettingsValidationError("preferred_models value must be a list of strings")
    cleaned: List[str] = []
    seen: Set[str] = set()
    for entry in value:
        if not isinstance(entry, str):
            raise SettingsValidationError(
                f"preferred_models entries must be strings; got {type(entry).__name__}"
            )
        t = entry.strip()
        if not t or t in seen:
            continue
        if any(ch in t for ch in (" ", "\t", "\n", "\r")):
            raise SettingsValidationError(
                f"preferred_models entry has whitespace: {t!r}"
            )
        seen.add(t)
        cleaned.append(t)
    try:
        import yaml
        from hermes_cli.config import get_config_path
        cfg_path = get_config_path()
        cfg: Dict[str, Any] = {}
        if cfg_path.exists():
            with open(cfg_path, encoding="utf-8") as f:
                cfg = yaml.safe_load(f) or {}
        sk = cfg.get("parley")
        if not isinstance(sk, dict):
            sk = {}
            cfg["parley"] = sk
        _hermes_config.write_keys({"parley.preferred_models": cleaned})
    except _hermes_config.ConfigWriteRefused:
        raise
    except Exception as e:
        logger.exception("[parley] preferred_models persist failed")
        raise SettingsValidationError(f"failed to write hermes config: {e}")
    new_schema = build_settings_schema()
    for s in new_schema:
        if s["id"] == "preferred_models":
            return s
    return {
        "id": "preferred_models",
        "label": "OpenRouter filter",
        "category": "Agent",
        "type": "string-list",
        "value": cleaned,
    }


def _mirror_model_into_active_profile(cfg: Dict[str, Any]) -> None:
    """Copy the just-resolved ``model:`` block into the ACTIVE profile.

    LOCAL_MODE.md §1 rule 3: "a profile switch never silently forgets a
    picker choice". The leaving-profile snapshot in apply_runtime_profile
    covers the switch itself; this covers the other order — pick a model,
    switch away, switch back — without depending on the snapshot having run.

    Seeds the whole profiles block when it is missing, from live values, so
    the mirror has somewhere to land on a box that has never switched.
    """
    try:
        env = read_hermes_env()
        # strict: refuse to invent a cloud profile out of local routing.
        profiles = rp.read_profiles(cfg, env, strict=True)
        active = rp.read_active_profile(cfg)
        if active in profiles:
            profiles[active]["model"] = dict(cfg.get("model") or {})
        rp.set_path(cfg, rp.PROFILES_PATH, profiles)
    except Exception as e:  # never fail a model switch over the mirror
        logger.warning("[parley] runtime-profile model mirror skipped: %s", e)


def _apply_local_model_setting(model_id: str, cfg: Dict[str, Any]) -> Dict[str, Any]:
    """Model switch inside the ``local`` profile.

    switch_model is deliberately bypassed. Its provider resolution is built
    around catalogs and ``<slug>:<model>`` encodings; the local endpoint has
    neither (its slug contains a colon, and its catalog is the one live
    /v1/models answer we already validated the value against). Writing the
    profile's own provider/base_url with the chosen id is both simpler and
    the only thing that can be correct here — the profile IS the authority
    for where local calls go.
    """
    profile = rp.read_profiles(cfg, read_hermes_env()).get(rp.LOCAL_PROFILE) or {}
    block = profile.get("model") if isinstance(profile.get("model"), dict) else {}
    new_model = dict(block)
    new_model["default"] = model_id
    if not new_model.get("provider"):
        raise SettingsValidationError(
            "the local runtime profile has no model.provider configured"
        )
    cfg["model"] = new_model
    _mirror_model_into_active_profile(cfg)
    try:
        _write_hermes_config(cfg)
    except Exception as e:
        logger.exception("[parley] local model persist failed")
        raise SettingsValidationError(f"failed to write hermes config: {e}")
    return _updated_def("model", {
        "id": "model", "label": "Model", "category": "Agent",
        "type": "enum", "value": model_id, "options": [],
    })


def apply_model_setting(value: Any) -> Dict[str, Any]:
    """Persist a new default model to hermes config.yaml, mirroring
    what ``/model <name> --global`` does in chat. Cached agents on
    existing sessions keep their model until evicted (typical
    case: next conversation start). New conversations pick up
    the new default immediately on next /v1/responses dispatch.

    The PWA may submit either ``<vendor>/<model>`` (OpenRouter, no
    prefix) or ``<provider-slug>:<model>`` (e.g. ``openai-codex:gpt-5.5``,
    ``copilot:gpt-5.4``). The colon prefix is the cue to route the
    switch via switch_model's ``explicit_provider`` arg so we don't
    have to detect-by-name. Provider names with colons in them
    would break this — the local profile's ``custom:local-fallback``
    is exactly such a name, which is why the ``local`` branch below
    never goes near this decoder.

    Two additions 2026-09-07 (LOCAL_MODE.md §1 rule 3):

      * in the ``local`` profile the value is a bare id from the local
        server's /v1/models and the provider comes from the profile;
      * whichever profile is active, the resolved model is mirrored into
        ``parley.runtime_profiles.<active>.model`` so a profile switch
        never silently forgets a picker choice.
    """
    # Log caller context for model-switch attribution.
    try:
        import traceback as _tb
        frames = _tb.format_stack(limit=8)
        logger.info(
            "[parley] apply_model_setting called value=%r frames=%s",
            value,
            " <- ".join(f.strip().splitlines()[0] for f in frames[:-1]),
        )
    except Exception:
        pass
    if not isinstance(value, str) or not value.strip():
        raise SettingsValidationError("model value must be a non-empty string")
    raw_value = value.strip()

    # Validate against the declared options[]. Re-derive to avoid
    # a round-trip through the schema endpoint.
    schema = build_settings_schema()
    model_def = next((s for s in schema if s["id"] == "model"), None)
    if model_def is None:
        raise SettingsNotFoundError("model setting not declared")
    valid_values = {o["value"] for o in (model_def.get("options") or [])}
    if raw_value not in valid_values:
        raise SettingsValidationError(
            f"value not in options[]: {raw_value!r}"
        )

    cfg_for_profile = read_hermes_config()
    if rp.read_active_profile(cfg_for_profile) == rp.LOCAL_PROFILE:
        return _apply_local_model_setting(raw_value, cfg_for_profile)

    # Decode ``<slug>:<model>`` if present. Bare values (no colon)
    # are treated as openrouter-routed. OpenRouter IDs CAN contain
    # colons in the suffix (e.g. ``:free``), but those always have
    # a ``/`` BEFORE the colon. Provider-slug prefixes never contain
    # ``/``. So: strip the prefix only when the part before ``:``
    # has no slash.
    #
    # explicit_provider="openrouter" for bare values is load-bearing:
    # without it switch_model defaults to current_provider, which
    # rejects the model whenever current is a non-OpenRouter
    # provider.
    if ":" in raw_value and "/" not in raw_value.split(":", 1)[0]:
        slug, _, mid = raw_value.partition(":")
        explicit_provider = slug.strip()
        new_model = mid.strip()
    else:
        explicit_provider = "openrouter"
        new_model = raw_value

    # Read current state to feed switch_model.
    try:
        import yaml
        from hermes_cli.config import get_config_path
        cfg_path = get_config_path()
        cfg: Dict[str, Any] = {}
        if cfg_path.exists():
            with open(cfg_path, encoding="utf-8") as f:
                cfg = yaml.safe_load(f) or {}
        raw_model = cfg.get("model")
        if isinstance(raw_model, dict):
            model_cfg = raw_model
        elif isinstance(raw_model, str):
            model_cfg = {"default": raw_model}
        else:
            model_cfg = {}
        current_model = (model_cfg.get("default") or "").strip()
        current_provider = (model_cfg.get("provider") or "openrouter").strip()
        current_base_url = (model_cfg.get("base_url") or "").strip()
        user_provs = cfg.get("providers")
        try:
            from hermes_cli.config import get_compatible_custom_providers
            custom_provs = get_compatible_custom_providers(cfg)
        except Exception:
            custom_provs = cfg.get("custom_providers")
    except Exception as e:
        raise SettingsValidationError(
            f"failed to read hermes config: {e}"
        )

    # Delegate provider resolution via switch_model. Despite the
    # is_global flag's name, switch_model does NOT write config
    # itself — we do that below.
    try:
        from hermes_cli.model_switch import switch_model
        result = switch_model(
            raw_input=new_model,
            current_provider=current_provider,
            current_model=current_model,
            current_base_url=current_base_url,
            current_api_key="",
            is_global=True,
            explicit_provider=explicit_provider,
            user_providers=user_provs,
            custom_providers=custom_provs,
        )
    except Exception as e:
        logger.exception("[parley] switch_model raised")
        raise SettingsValidationError(f"switch_model failed: {e}")
    if not result.success:
        raise SettingsValidationError(
            result.error_message or "model switch rejected"
        )

    # Persist resolved model+provider+base_url to config.yaml so
    # the change survives restart.
    try:
        cfg.setdefault("model", {})
        if not isinstance(cfg["model"], dict):
            cfg["model"] = {"default": cfg["model"]}
        cfg["model"]["default"] = result.new_model
        if result.target_provider:
            cfg["model"]["provider"] = result.target_provider
        if result.base_url:
            cfg["model"]["base_url"] = result.base_url
        _mirror_model_into_active_profile(cfg)
        _hermes_config.write_document(cfg)
    except _hermes_config.ConfigWriteRefused:
        raise
    except Exception as e:
        logger.warning("[parley] failed to persist model to config.yaml: %s", e)

    new_schema = build_settings_schema()
    return next((s for s in new_schema if s["id"] == "model"), schema[0])


def apply_model_connection(provider: str, model: str, *, base_url: str = "", key_env: str = "") -> Dict[str, str]:
    """Make ``provider``/``model`` the active chat model — the setup
    extension's last step (parley_setup.py), after the credential is stored.

    Unlike apply_model_setting this does not validate against the picker's
    options: on a box with no working model there is no catalog yet, and a
    self-hosted endpoint has none at all. Each key goes through hermes'
    comment-preserving single-key writer (the same one the "Where it runs"
    pins use), so an annotated config keeps its comments and a symlinked one
    stays a symlink. ``base_url`` / ``key_env`` are REMOVED when empty: a
    leftover endpoint URL under a cloud provider would send its calls to the
    old host. The active runtime profile, when the box has profiles, gets the
    same block (LOCAL_MODE.md §1 rule 3).
    """
    provider, model = str(provider or "").strip(), str(model or "").strip()
    if not provider or not model:
        raise SettingsValidationError("provider and model are required")
    block: Dict[str, str] = {"default": model, "provider": provider}
    if base_url:
        block["base_url"] = base_url.strip()
    if key_env:
        block["key_env"] = key_env.strip()
    cfg = read_hermes_config()
    if not isinstance(cfg.get("model"), dict) and cfg.get("model") is not None:
        # A scalar `model: name` cannot take sub-keys; replace it whole.
        _hermes_config.write_keys({"model": dict(block)})
    else:
        _hermes_config.write_keys({f"model.{key}": block.get(key) for key in ("default", "provider", "base_url", "key_env")})
    try:
        if rp._get_path(cfg, rp.PROFILES_PATH):
            active = rp.read_active_profile(cfg)
            profiles = rp._get_path(cfg, rp.PROFILES_PATH)
            if isinstance(profiles, dict) and isinstance(profiles.get(active), dict):
                _hermes_config.write_keys({f"{rp.PROFILES_PATH}.{active}.model": dict(block)})
    except Exception as e:  # never fail a connection over the mirror
        logger.warning("[parley] setup: runtime-profile model mirror skipped: %s", e)
    return block


# ── Memory status (Settings › Memory, LOCAL_MODE.md §3) ─────────────────

# The unit hindsight runs under, and the grep patterns that decide whether it
# is healthy. Both are lifted verbatim from the reference deployment's own
# health-check script (its `c_hindsight_server` / `c_hindsight_llm` checks)
# so the Memory section and its daily digest cannot disagree about what "an
# LLM error" is — two definitions of the same thing is how a check silently
# stops covering the failure it was written for.
_MEMORY_UNIT = "hindsight-server"
_MEMORY_ERROR_RE = re.compile(
    r"extraction failed|LLM error|refresh failed|Codex 401|AuthenticationError"
    r"|RateLimitError|APIStatusError|Failed to load",
    re.IGNORECASE,
)
_MEMORY_RETAIN_MARKER = "RETAIN_BATCH START"
_MEMORY_JOURNAL_WINDOW = "24 hours ago"
_MEMORY_PROBE_TIMEOUT = 5.0


def _run(argv: List[str], timeout: float) -> Optional[subprocess.CompletedProcess]:
    """Run a probe command. None when the binary is absent or it blew the
    timeout — i.e. "we do not know", which is a different answer from "it is
    broken" and must not be rendered as one. Tests and non-systemd hosts take
    this path."""
    try:
        return subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired) as e:
        logger.debug("[parley] memory status probe %s unavailable: %s", argv[0], e)
        return None


def _service_active(unit: str) -> Optional[bool]:
    proc = _run(["systemctl", "--user", "is-active", unit], _MEMORY_PROBE_TIMEOUT)
    if proc is None:
        return None
    return (proc.stdout or "").strip() == "active"


def _journal(unit: str, since: str) -> Optional[List[str]]:
    # -o short-iso, not health.sh's -o cat: the Memory line has to say WHEN
    # the last retain happened, and `cat` throws the timestamps away.
    proc = _run(
        ["journalctl", "--user", "-u", unit, "--since", since, "--no-pager", "-o", "short-iso"],
        _MEMORY_PROBE_TIMEOUT,
    )
    if proc is None or proc.returncode != 0:
        return None
    return (proc.stdout or "").splitlines()


def _iso_stamp(line: str) -> Optional[datetime]:
    stamp = line.split(" ", 1)[0]
    try:
        return datetime.fromisoformat(stamp)
    except ValueError:
        return None


def _ago(then: datetime, now: Optional[datetime] = None) -> str:
    now = now or datetime.now(then.tzinfo)
    secs = max(0, int((now - then).total_seconds()))
    if secs < 90:
        return f"{secs} s ago"
    if secs < 5400:
        return f"{secs // 60} min ago"
    if secs < 172800:
        return f"{secs // 3600} h ago"
    return f"{secs // 86400} d ago"


def memory_status_text(now: Optional[datetime] = None) -> str:
    """One line: ``hindsight-server active · last retain 3 min ago · 0 LLM
    errors / 24h``. Every component degrades to "unknown" on its own, so a
    host without systemd still renders a sensible row instead of a stack
    trace or a false "not active"."""
    active = _service_active(_MEMORY_UNIT)
    if active is None:
        head = f"{_MEMORY_UNIT} unknown"
    elif active:
        head = f"{_MEMORY_UNIT} active"
    else:
        head = f"{_MEMORY_UNIT} NOT active"

    lines = _journal(_MEMORY_UNIT, _MEMORY_JOURNAL_WINDOW)
    if lines is None:
        return f"{head} · last retain unknown · LLM errors unknown"

    retains = [ln for ln in lines if _MEMORY_RETAIN_MARKER in ln]
    if not retains:
        retain = "no retain in 24h"
    else:
        stamp = _iso_stamp(retains[-1])
        retain = f"last retain {_ago(stamp, now)}" if stamp else f"{len(retains)} retains / 24h"

    errors = sum(1 for ln in lines if _MEMORY_ERROR_RE.search(ln))
    return f"{head} · {retain} · {errors} LLM errors / 24h"


# ── runtime profile: the injected side effects ──────────────────────────

# Ops lives with the ops scripts (LOCAL_MODE.md §1 rule 2.4): Parley does not
# own process control. Shipped IN this repo (backends/hermes/scripts/) so a
# third-party install never needs to reach into anyone's private ops repo —
# resolved relative to this file's own directory, not a hardcoded home path.
# Overridable so tests can point at a stub — they must never restart a real
# memory server.
_DEFAULT_MEMORY_SCRIPT = str(
    Path(__file__).resolve().parent.parent / "scripts" / "apply-memory-profile.sh"
)


def _memory_profile_script() -> Path:
    return Path(
        os.environ.get("PARLEY_MEMORY_PROFILE_SCRIPT") or _DEFAULT_MEMORY_SCRIPT
    ).expanduser()


def _memory_script_timeout() -> float:
    try:
        return max(10.0, float(os.environ.get("PARLEY_MEMORY_PROFILE_TIMEOUT", "180")))
    except ValueError:
        return 180.0


def _write_hermes_config(cfg: Dict[str, Any]) -> None:
    """Persist config.yaml through hermes' own writer.

    save_config -> utils._atomic_write -> atomic_replace, which resolves a
    symlink before os.replace. That is load-bearing here: on the reference
    deployment ~/.hermes/config.yaml is a symlink into the owner's own config
    repo, and any writer that renames over the LINK turns it into a plain
    file and silently orphans the repo copy."""
    _hermes_config.write_document(cfg)


def _write_hermes_env(updates: Any) -> None:
    """Persist the HINDSIGHT_API_LLM_* keys. ``None`` removes the key.

    Same symlink story as the config (~/.hermes/.env -> the repo's .env);
    hermes' save_env_value/remove_env_value go through _write_env_lines ->
    atomic_replace, so writing through the link is safe. Done here as well as
    in the ops script so a missing/failed script still leaves .env coherent
    with what the config now says."""
    from hermes_cli.config import remove_env_value, save_env_value
    for key, value in updates.items():
        if value is None:
            remove_env_value(key)
        else:
            save_env_value(key, value)


def _restart_memory_server(spec: "rp.MemorySpec") -> None:
    """Hand hindsight's restart to the repo script and wait for it."""
    script = _memory_profile_script()
    if not script.exists():
        raise SettingsValidationError(
            f"memory profile script not found at {script}; set "
            f"PARLEY_MEMORY_PROFILE_SCRIPT or check backends/hermes/scripts/ "
            f"in this repo"
        )
    argv = [str(script)] + spec.as_args()
    started = time.time()
    try:
        proc = subprocess.run(
            argv, capture_output=True, text=True, timeout=_memory_script_timeout(),
        )
    except subprocess.TimeoutExpired:
        raise SettingsValidationError(
            f"memory profile script did not finish within {_memory_script_timeout():.0f}s"
        )
    except OSError as e:
        raise SettingsValidationError(f"could not run {script}: {e}")
    logger.info(
        "[parley] memory profile script rc=%s in %.1fs", proc.returncode, time.time() - started,
    )
    if proc.returncode != 0:
        tail = ((proc.stderr or "") + (proc.stdout or "")).strip().splitlines()
        raise SettingsValidationError(
            "memory profile switch failed: " + (tail[-1] if tail else f"exit {proc.returncode}")
        )


def _apply_memory_recall(spec: "rp.MemorySpec") -> None:
    """Hand a profile switch's recall/retain knobs to
    ``parley_hindsight_config`` directly — no subprocess, no restart:
    hindsight rereads that file fresh per new agent/session (module
    docstring). Runs whenever *spec* names ANY of the five hindsight-file
    keys; a no-op MemorySpec (LLM-routing-only switch) never reaches here
    (see ``rp.MemorySpec.has_hindsight_file_updates`` / the caller in
    ``parley_runtime_profiles.apply_runtime_profile``)."""
    updates = spec.hindsight_file_updates()
    if not updates:
        return
    cfg = hc.read_config()
    try:
        updated = hc.plan_updates(cfg, updates)
    except hc.HindsightConfigError as e:
        raise SettingsValidationError(str(e))
    try:
        hc.write_config(updated)
    except Exception as e:
        logger.exception("[parley] hindsight recall/retain persist failed")
        raise SettingsValidationError(f"failed to write hindsight config: {e}")


def _preflight_runtime_profile(target: str, profile: Dict[str, Any]) -> None:
    """Preflight through the SAME probe the schema describes with.

    rp.preflight_profile defaults to its own probe; routing it back through
    ``_probe_local_server`` means the enum option that says "ready" and the
    check that lets the switch through can never be answering from two
    different code paths (and gives tests one seam instead of two)."""
    rp.preflight_profile(
        target, profile, probe=lambda *_a, **_k: _probe_local_server(profile),
    )


def apply_runtime_profile_setting(value: Any) -> Dict[str, Any]:
    """POST /v1/settings/runtime_profile — switch every model call at once.

    All the ordering and blast-radius rules live in parley_runtime_profiles;
    this is the wiring that gives them real side effects and translates the
    module's ProfileError into the extension's 400."""
    if not isinstance(value, str) or not value.strip():
        raise SettingsValidationError("runtime_profile value must be a non-empty string")
    try:
        plan = rp.apply_runtime_profile(
            value.strip(),
            preflight=_preflight_runtime_profile,
            write_config=_write_hermes_config,
            write_env=_write_hermes_env,
            restart_memory=_restart_memory_server,
            apply_embed_mode=_apply_embed_router_mode,
            apply_memory_recall=_apply_memory_recall,
            load=lambda: (read_hermes_config(), read_hermes_env()),
        )
    except rp.ProfileError as e:
        raise SettingsValidationError(str(e))
    except SettingsValidationError:
        raise
    except Exception as e:
        logger.exception("[parley] runtime profile apply failed")
        raise SettingsValidationError(f"failed to apply runtime profile: {e}")
    logger.info("[parley] runtime profile now %s (was %s)", plan.target, plan.leaving)
    return _updated_def("runtime_profile", {
        "id": "runtime_profile", "label": "Runtime profile",
        "category": "Agent", "type": "enum", "value": plan.target, "options": [],
    })


def apply_memory_toggle(sid: str, value: Any) -> Dict[str, Any]:
    """The two writable Memory settings — plain hermes ``memory.*`` booleans.

    Not a runtime-profile concern: turning memory off is orthogonal to where
    its LLM calls go, and conflating them would make "off-grid" silently
    disable recall."""
    path = _MEMORY_TOGGLES.get(sid)
    if path is None:
        raise SettingsNotFoundError(f"unknown setting: {sid}")
    if not isinstance(value, bool):
        raise SettingsValidationError(f"{sid} value must be true or false")
    cfg = read_hermes_config()
    rp.set_path(cfg, path, value)
    try:
        _write_hermes_config(cfg)
    except Exception as e:
        logger.exception("[parley] memory toggle persist failed")
        raise SettingsValidationError(f"failed to write hermes config: {e}")
    return _updated_def(sid, {
        "id": sid, "label": sid, "category": MEMORY_CATEGORY, "group": _FILES_GROUP, "type": "toggle", "value": value,
    })


def apply_hindsight_setting(sid: str, value: Any) -> Dict[str, Any]:
    """The five writable Hindsight settings — hindsight's OWN
    recall/retain knobs, in ``~/.hermes/hindsight/config.json``
    (``parley_hindsight_config.py``), NOT hermes' config.yaml.

    Reads-modifies-writes so an unknown key already in the file (or one a
    future hindsight version adds) survives untouched. Creates the file
    cleanly on a box that has never had one — a fresh install must not
    require hand-seeding it before the first Settings-panel edit."""
    key = _HINDSIGHT_SETTINGS.get(sid)
    if key is None:
        raise SettingsNotFoundError(f"unknown setting: {sid}")
    cfg = hc.read_config()
    try:
        updated = hc.plan_update(cfg, key, value)
    except hc.HindsightConfigError as e:
        raise SettingsValidationError(str(e))
    try:
        hc.write_config(updated)
    except Exception as e:
        logger.exception("[parley] hindsight config persist failed")
        raise SettingsValidationError(f"failed to write hindsight config: {e}")
    return _updated_def(sid, {
        "id": sid, "label": sid, "category": MEMORY_CATEGORY, "group": _HINDSIGHT_GROUP, "value": value,
    })


# Advanced-mode classification (2026-10-26, "hide most of the crazy stuff
# by default"). The AGENT decides what is advanced — Parley only honours
# the flag. Basic = the model picker and the runtime profile (local/cloud,
# 2026-12-14: it is one of the few rows the native app shows up front, and
# the web app's basic tier now shows the same set); everything else from
# this plugin is advanced.
_ADVANCED_GROUPS = frozenset({_FILES_GROUP, _HINDSIGHT_GROUP, _RUNTIME_GROUP})
_ADVANCED_IDS = frozenset({"preferred_models"})
# Rows that stay basic even though their group is advanced.
_BASIC_IDS = frozenset({"model", "runtime_profile"})


def mark_advanced(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Stamp ``advanced: True`` on memory / runtime / power-user rows; the
    model picker and the runtime profile stay basic. Idempotent; never
    removes a flag a builder set itself."""
    for row in rows:
        if not isinstance(row, dict):
            continue
        if row.get("advanced"):
            continue
        if row.get("id") in _BASIC_IDS:
            continue
        if row.get("group") in _ADVANCED_GROUPS or row.get("id") in _ADVANCED_IDS:
            row["advanced"] = True
    return rows


async def handle_schema(adapter, request: "web.Request") -> "web.Response":
    """GET /v1/settings/schema — list the agent's user-facing knobs."""
    if not adapter._check_http_auth(request):
        return web.Response(status=401, text="invalid token")
    try:
        schema = await asyncio.get_running_loop().run_in_executor(
            None, build_settings_schema,
        )
    except Exception as e:
        logger.exception("[parley] settings schema build failed")
        return web.json_response(
            {"error": {"type": "server_error", "message": str(e)}},
            status=500,
        )
    return web.json_response({"object": "list", "data": mark_advanced(schema)})


async def handle_update(adapter, request: "web.Request") -> "web.Response":
    """POST /v1/settings/{id} — apply one setting."""
    if not adapter._check_http_auth(request):
        return web.Response(status=401, text="invalid token")
    sid = request.match_info.get("id", "")
    try:
        body = await request.json()
    except (ValueError, json.JSONDecodeError):
        return web.json_response(
            {"error": {"type": "invalid_request_error",
                       "message": "body is not valid JSON"}},
            status=400,
        )
    value = body.get("value")
    try:
        updated = await asyncio.get_running_loop().run_in_executor(
            None, apply_setting, sid, value,
        )
    except SettingsValidationError as e:
        return web.json_response(
            {"error": {"type": "invalid_request_error", "message": str(e)}},
            status=400,
        )
    except SettingsNotFoundError as e:
        return web.json_response(
            {"error": {"type": "invalid_request_error", "message": str(e)}},
            status=404,
        )
    except _hermes_config.ConfigWriteRefused as e:
        return web.json_response(
            {"error": {"type": "invalid_request_error", "message": str(e)}},
            status=e.status,
        )
    except Exception as e:
        logger.exception("[parley] settings apply failed: %s", sid)
        return web.json_response(
            {"error": {"type": "server_error", "message": str(e)}},
            status=500,
        )
    return web.json_response(updated)


async def handle_auxiliary_models(adapter, request: "web.Request") -> "web.Response":
    """GET /v1/parley/auxiliary-models — surface the auxiliary models
    hermes is configured to route to. Today: just ``vision``. The PWA's
    attachment-button gate uses this to enable the + button when the
    primary model is text-only but an auxiliary vision model is
    configured (hermes auto-enriches media_urls via the auxiliary
    vision pipeline; see hermes-agent gateway/run.py:_enrich_message_with_vision)."""
    if not adapter._check_http_auth(request):
        return web.Response(status=401, text="invalid token")
    cfg = read_hermes_config()
    aux = cfg.get("auxiliary") if isinstance(cfg.get("auxiliary"), dict) else {}
    vision_cfg = aux.get("vision") if isinstance(aux.get("vision"), dict) else {}
    vision_model = vision_cfg.get("model") if isinstance(vision_cfg.get("model"), str) else None
    return web.json_response({"vision": vision_model or None})


async def handle_model_capabilities(adapter, request: "web.Request") -> "web.Response":
    """GET /v1/parley/model-capabilities?provider=X&model=Y — return
    ground-truth capability metadata from the models.dev registry that
    hermes already uses for its native-vs-text image routing decision."""
    if not adapter._check_http_auth(request):
        return web.Response(status=401, text="invalid token")
    provider = (request.query.get("provider") or "").strip()
    model = (request.query.get("model") or "").strip()
    if not model:
        return web.json_response(
            {"error": "model query param required"}, status=400,
        )
    # PWA-side picker values are composite ids. Decode the
    # ``<slug>:<model>`` shape when no explicit provider is set.
    if not provider and ":" in model and "/" not in model.split(":", 1)[0]:
        slug, _, mid = model.partition(":")
        provider = slug.strip()
        model = mid.strip()
    try:
        from agent.models_dev import (
            get_model_capabilities,
            get_model_info,
            PROVIDER_TO_MODELS_DEV,
        )
        if provider:
            caps = get_model_capabilities(provider, model)
            resolved_provider = provider if caps is not None else None
        else:
            caps = None
            resolved_provider = None
            for p in PROVIDER_TO_MODELS_DEV.keys():
                candidate = get_model_capabilities(p, model)
                if candidate is not None:
                    caps = candidate
                    resolved_provider = p
                    break
    except Exception as e:
        logger.exception("[parley] model-capabilities lookup failed")
        return web.json_response(
            {"error": {"type": "server_error", "message": str(e)}},
            status=500,
        )
    if caps is None:
        return web.json_response(
            {"provider": provider or None, "model": model, "known": False},
            status=200,
        )
    # PDF intake is a separate modality from vision: a model can accept
    # images yet reject native PDF (and vice-versa). `ModelCapabilities`
    # doesn't carry it, but `ModelInfo.supports_pdf()` reads the same
    # models.dev `modalities.input` list — fetch it here so the client can
    # gate PDF attachments without a core-capability change.
    try:
        info = get_model_info(resolved_provider, model) if resolved_provider else None
        accepts_pdf = bool(info and info.supports_pdf())
    except Exception:
        accepts_pdf = False
    return web.json_response({
        "provider": resolved_provider,
        "model": model,
        "known": True,
        "supports_vision": caps.supports_vision,
        "supports_tools": caps.supports_tools,
        "supports_reasoning": caps.supports_reasoning,
        "accepts_pdf": accepts_pdf,
        "context_window": caps.context_window,
        "max_output_tokens": caps.max_output_tokens,
        "model_family": caps.model_family,
    })
