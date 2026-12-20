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
            "note"?: "...", "caveats"?: ["..."], "presets"?: [...]
        } ]
        "usage"?: "..."
    } ] }

The document also carries ``effective``: what speech can do RIGHT NOW,
for a client deciding which of its own settings apply::

    "effective": {
        "stt":  { "provider", "label", "capabilities": [...] } | null,
        "tts":  { "provider", "label", "capabilities": [...],
                  "voices": [ {id, label} ] | null } | null,
        "live": { "configured": true|false }
    }

``stt`` / ``tts`` are null when the selected provider is not configured
(no key): nothing a setting could act on. ``voices`` null means the
provider has no fixed list of voices to pick from.

``caveats`` are plain sentences derived from the capabilities an option
does NOT declare (a transcriber without ``diarize``: "No speaker labels in
meeting transcripts."). They are written here, once, so every setup screen
says the same thing and none has to interpret capability names. ``usage``
is one line on how to use a slot once it is configured.

A field's ``name`` is the environment variable it fills. To select an
option, set the slot's ``select_env`` to the option's ``id`` (the live
slot has none: it is on when its URL is set). The bridge reads all of
this once at boot, so a change shows here after a restart.
"""

from __future__ import annotations

import os
from typing import Any, Callable, Dict, List, Mapping, Optional

from config import ProviderSpec, VoiceConfig
from providers.base import STT_BATCH, STT_DIARIZE, STT_LIVE, ProviderInfo
from providers.stt import list_stt_provider_info
from providers.tts import list_tts_provider_info

# What a speech-to-text option cannot do, said the way a user would notice
# it. Keyed by the capability that is missing.
_STT_CAVEATS = (
    (STT_LIVE, "Not for calls or dictation: it only transcribes finished recordings."),
    (STT_BATCH, "Cannot transcribe recordings (meetings, voice memos)."),
    (STT_DIARIZE, "No speaker labels in meeting transcripts."),
)

LIVE_USAGE = "To use it, pick Duplex in the call button’s options (the arrow beside it)."


def stt_caveats(capabilities) -> List[str]:
    """The sentences for a speech-to-text option's missing capabilities."""
    caps = set(capabilities or ())
    return [text for cap, text in _STT_CAVEATS if cap not in caps]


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

    def _options(infos: List[ProviderInfo], caveats=None) -> List[Dict[str, Any]]:
        out = []
        for i in infos:
            if i.hidden:
                continue
            row = i.to_json(env)
            notes = caveats(i.capabilities) if caveats and i.available else []
            if notes:
                row["caveats"] = notes
            out.append(row)
        return out

    def _effective(spec: ProviderSpec, infos: List[ProviderInfo], with_voices: bool) -> Optional[Dict[str, Any]]:
        if not _current(spec, infos, env)["configured"]:
            return None
        info = next((i for i in infos if i.id == spec.provider), None)
        out: Dict[str, Any] = {
            "provider": spec.provider,
            "label": info.label if info is not None else spec.provider,
            "capabilities": sorted(info.capabilities) if info is not None else [],
        }
        if with_voices:
            voices = info.voices if info is not None else None
            out["voices"] = None if voices is None else [{"id": vid, "label": label} for vid, label in voices]
        return out

    live_current = _LIVE_CURRENT(env) if _LIVE_CURRENT is not None else None
    effective = {
        "stt": _effective(voice_config.stt, stt, False),
        "tts": _effective(voice_config.tts, tts, True),
        "live": {"configured": bool(live_current and live_current.get("configured"))},
    }

    return {"effective": effective, "slots": [
        {
            "id": "stt", "label": "Speech to text",
            "select_env": "PARLEY_AUDIO_STT_PROVIDER",
            "current": _current(voice_config.stt, stt, env),
            "options": _options(stt, stt_caveats),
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
            "usage": LIVE_USAGE,
            "options": _options(_LIVE_OPTIONS),
        },
    ]}


__all__ = ["build_catalogue", "register_live_options", "stt_caveats", "LIVE_USAGE"]
