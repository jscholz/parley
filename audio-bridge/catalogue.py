"""
GET /v1/providers: what speech providers this bridge can use, what each
needs, and which one is selected. The one description a setup screen
renders; it holds names of environment variables and never a value.

    { "slots": [ {
        "id": "stt" | "tts" | "live",
        "label": "...",
        "select_env": "PARLEY_AUDIO_STT_PROVIDER" | null,
        "current": { "provider": "...", "configured": true|false } | null,
        "options": [ {
            "id", "label", "description",
            "kind": "api-key" | "endpoint",
            "fields": [ {name, label, type: "secret"|"text"|"url", required,
                         placeholder?, help_url?} ],
            "env": ["NAME", ...],
            "capabilities": ["..."],
            "available": true|false,
            "configured": true|false,
            "note"?: "...", "presets"?: [...]
        } ]
    } ] }

A field's ``name`` is the environment variable it fills. To select an
option, set the slot's ``select_env`` to the option's ``id`` (the live
slot has none: it is on when its URL is set). The bridge reads all of
this once at boot, so a change shows here after a restart.
"""

from __future__ import annotations

import os
from typing import Any, Callable, Dict, List, Mapping, Optional

from config import ProviderSpec, VoiceConfig
from providers.base import ProviderInfo
from providers.stt import list_stt_provider_info
from providers.tts import list_tts_provider_info

# The live-voice slot is filled by live_voice.py when it is imported.
_LIVE_OPTIONS: List[ProviderInfo] = []
_LIVE_CURRENT: Optional[Callable[[Mapping[str, str]], Optional[Dict[str, Any]]]] = None


def register_live_options(
    options: List[ProviderInfo],
    current: Callable[[Mapping[str, str]], Optional[Dict[str, Any]]],
) -> None:
    global _LIVE_CURRENT
    _LIVE_OPTIONS[:] = list(options)
    _LIVE_CURRENT = current


def _current(spec: ProviderSpec, infos: List[ProviderInfo], env: Mapping[str, str]) -> Dict[str, Any]:
    info = next((i for i in infos if i.id == spec.provider), None)
    if spec.api_key_env:
        configured = bool((env.get(spec.api_key_env) or "").strip())
    elif info is not None:
        configured = info.configured(env)
    else:
        configured = False
    return {"provider": spec.provider, "configured": configured}


def build_catalogue(
    voice_config: VoiceConfig, environ: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    env = os.environ if environ is None else environ
    stt = list_stt_provider_info()
    tts = list_tts_provider_info()

    def _options(infos: List[ProviderInfo]) -> List[Dict[str, Any]]:
        return [i.to_json(env) for i in infos if not i.hidden]

    return {"slots": [
        {
            "id": "stt", "label": "Speech to text",
            "select_env": "PARLEY_AUDIO_STT_PROVIDER",
            "current": _current(voice_config.stt, stt, env),
            "options": _options(stt),
        },
        {
            "id": "tts", "label": "Text to speech",
            "select_env": "PARLEY_AUDIO_TTS_PROVIDER",
            "current": _current(voice_config.tts, tts, env),
            "options": _options(tts),
        },
        {
            "id": "live", "label": "Live voice",
            "select_env": None,
            "current": _LIVE_CURRENT(env) if _LIVE_CURRENT is not None else None,
            "options": _options(_LIVE_OPTIONS),
        },
    ]}


__all__ = ["build_catalogue", "register_live_options"]
