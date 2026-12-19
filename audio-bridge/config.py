"""
WebRTC voice configuration.

Reads the ``voice:`` block from ``~/.hermes/config.yaml``::

    voice:
      stt:
        provider: deepgram          # or elevenlabs, openai (providers/)
        api_key_env: DEEPGRAM_API_KEY
        # provider-specific options under model/extras keys
        model: nova-3
        language: en-US
      tts:
        provider: deepgram_aura
        api_key_env: DEEPGRAM_API_KEY
        voice: aura-2-thalia-en

If the section is absent we default to Deepgram nova-3 + Aura — the same
defaults used by the classic parley pipeline today, so the WebRTC mode
behaves identically out of the box.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

DEFAULT_STT_PROVIDER = "deepgram"
DEFAULT_TTS_PROVIDER = "deepgram_aura"

DEFAULT_STT_MODEL = "nova-3"
DEFAULT_STT_LANGUAGE = "en-US"
DEFAULT_TTS_VOICE = "aura-2-thalia-en"


@dataclass
class ProviderSpec:
    """Selection record for one STT/TTS provider."""

    provider: str
    api_key_env: Optional[str] = None
    options: Dict[str, Any] = field(default_factory=dict)

    def get_api_key(self) -> Optional[str]:
        """Resolve the API key from the configured env var, if any."""
        if not self.api_key_env:
            return None
        return os.environ.get(self.api_key_env) or None


@dataclass
class VoiceConfig:
    """Resolved WebRTC voice settings."""

    stt: ProviderSpec
    tts: ProviderSpec
    bind_host: str = "0.0.0.0"
    # Whether the gateway should advertise the rtc routes at all.  Disabling
    # this lets you take the routes off the API surface without uninstalling
    # aiortc.
    enabled: bool = True

    @classmethod
    def defaults(cls) -> "VoiceConfig":
        return cls(
            stt=ProviderSpec(
                provider=DEFAULT_STT_PROVIDER,
                api_key_env="DEEPGRAM_API_KEY",
                options={"model": DEFAULT_STT_MODEL, "language": DEFAULT_STT_LANGUAGE},
            ),
            tts=ProviderSpec(
                provider=DEFAULT_TTS_PROVIDER,
                api_key_env="DEEPGRAM_API_KEY",
                options={"voice": DEFAULT_TTS_VOICE},
            ),
        )


def _build_provider_spec(
    raw: Dict[str, Any] | None,
    *,
    default_provider: str,
    default_api_key_env: Optional[str],
    default_options: Dict[str, Any],
) -> ProviderSpec:
    raw = dict(raw or {})
    provider = str(raw.pop("provider", default_provider) or default_provider)
    api_key_env = raw.pop("api_key_env", default_api_key_env)
    if api_key_env is not None:
        api_key_env = str(api_key_env) or None

    # Whatever's left is provider-specific options, merged on top of defaults.
    options = dict(default_options)
    options.update(raw)

    return ProviderSpec(
        provider=provider,
        api_key_env=api_key_env,
        options=options,
    )


def load_voice_config(raw: Dict[str, Any] | None) -> VoiceConfig:
    """Build a VoiceConfig from the ``voice:`` slice of config.yaml.

    Tolerates a missing or partial section by falling back to defaults.
    Pass the parsed YAML dict directly (the value of the ``voice`` key, or
    ``None`` if absent).
    """
    base = VoiceConfig.defaults()
    if not raw:
        return base

    if not isinstance(raw, dict):
        logger.warning("voice config not a mapping: %r — using defaults", type(raw))
        return base

    bind_host = str(raw.get("bind_host", base.bind_host) or base.bind_host)
    enabled = bool(raw.get("enabled", True))

    stt = _build_provider_spec(
        raw.get("stt"),
        default_provider=base.stt.provider,
        default_api_key_env=base.stt.api_key_env,
        default_options=base.stt.options,
    )
    tts = _build_provider_spec(
        raw.get("tts"),
        default_provider=base.tts.provider,
        default_api_key_env=base.tts.api_key_env,
        default_options=base.tts.options,
    )

    return VoiceConfig(stt=stt, tts=tts, bind_host=bind_host, enabled=enabled)


def voice_config_from_env(environ: Optional[Dict[str, str]] = None) -> VoiceConfig:
    """The bridge's boot-time selection (bridge.py).

    Nothing set → the Deepgram defaults, unchanged. Otherwise:

        PARLEY_AUDIO_STT_PROVIDER   deepgram | elevenlabs | openai | noop
        PARLEY_AUDIO_STT_MODEL      provider model id (optional)
        PARLEY_AUDIO_STT_LANGUAGE   language code (optional)
        PARLEY_AUDIO_TTS_PROVIDER   deepgram_aura | elevenlabs | openai | fixture
        PARLEY_AUDIO_TTS_VOICE      provider voice id (optional)
        PARLEY_AUDIO_TTS_MODEL      provider model id (optional)
        PARLEY_AUDIO_TTS_WAV_PATH   fixture provider only

    Keys are NOT read here: each provider resolves its own at
    construction (providers/base.py ``resolve_api_key``), so a spec
    built from env carries no ``api_key_env`` unless it is the default
    provider's.
    """
    env = os.environ if environ is None else environ

    def _get(name: str) -> Optional[str]:
        value = env.get(name)
        return value.strip() if isinstance(value, str) and value.strip() else None

    base = VoiceConfig.defaults()

    def _spec(default: ProviderSpec, provider: Optional[str], extra: Dict[str, Any]) -> ProviderSpec:
        if not provider or provider == default.provider:
            if not extra:
                return default
            return ProviderSpec(
                provider=default.provider,
                api_key_env=default.api_key_env,
                options={**default.options, **extra},
            )
        return ProviderSpec(provider=provider, options=dict(extra))

    stt_extra: Dict[str, Any] = {}
    if _get("PARLEY_AUDIO_STT_MODEL"):
        stt_extra["model"] = _get("PARLEY_AUDIO_STT_MODEL")
    if _get("PARLEY_AUDIO_STT_LANGUAGE"):
        stt_extra["language"] = _get("PARLEY_AUDIO_STT_LANGUAGE")
    tts_extra: Dict[str, Any] = {}
    if _get("PARLEY_AUDIO_TTS_VOICE"):
        tts_extra["voice"] = _get("PARLEY_AUDIO_TTS_VOICE")
    if _get("PARLEY_AUDIO_TTS_MODEL"):
        tts_extra["model"] = _get("PARLEY_AUDIO_TTS_MODEL")
    if _get("PARLEY_AUDIO_TTS_WAV_PATH"):
        tts_extra["wav_path"] = _get("PARLEY_AUDIO_TTS_WAV_PATH")

    return VoiceConfig(
        stt=_spec(base.stt, _get("PARLEY_AUDIO_STT_PROVIDER"), stt_extra),
        tts=_spec(base.tts, _get("PARLEY_AUDIO_TTS_PROVIDER"), tts_extra),
        bind_host=base.bind_host,
        enabled=base.enabled,
    )
