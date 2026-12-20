"""
TTS provider Protocol + registry.

Contract:

    text_iter yields ``str`` reply chunks (a sentence, a clause, or a
    full reply — the provider decides how aggressively to flush).  The
    provider yields ``bytes`` of 16 kHz mono signed-int16 little-endian
    PCM, suitable for the Opus encoder on the outbound RTC track.

    Most providers want full sentences for prosody.  tts_bridge will
    optionally buffer until punctuation before flushing a chunk to the
    provider — the buffering policy lives in the bridge, not here, so a
    "tts.local_streaming" provider that prefers fragments doesn't have
    to fight the bridge.
"""

from __future__ import annotations

import logging

from typing import AsyncIterator, Callable, Dict, FrozenSet, List, Optional, Protocol

from config import ProviderSpec
from .base import CapabilityMissing, ProviderInfo

logger = logging.getLogger(__name__)


class TTSProvider(Protocol):
    """Streaming text-to-speech contract."""

    async def synth(self, text_iter: AsyncIterator[str]) -> AsyncIterator[bytes]:
        """Consume text chunks; yield 16 kHz mono int16 PCM frames."""
        ...

    async def aclose(self) -> None:  # pragma: no cover — providers may no-op
        """Release any upstream sockets / sessions."""
        ...


# ----------------------------------------------------------------------
# Registry — same shape as the STT registry.
# ----------------------------------------------------------------------

_TTS_FACTORIES: Dict[str, Callable[[ProviderSpec], TTSProvider]] = {}
_TTS_INFO: Dict[str, ProviderInfo] = {}


def register_tts_provider(
    name: str,
    factory: Callable[[ProviderSpec], TTSProvider],
    info: Optional[ProviderInfo] = None,
) -> None:
    """Register a TTS provider factory under *name*.  Idempotent."""
    _TTS_FACTORIES[name] = factory
    if info is not None:
        _TTS_INFO[name] = info
    else:
        _TTS_INFO.pop(name, None)


def get_tts_provider(spec: ProviderSpec) -> TTSProvider:
    """Instantiate a TTS provider from its config record."""
    try:
        factory = _TTS_FACTORIES[spec.provider]
    except KeyError as exc:
        registered = sorted(_TTS_FACTORIES.keys()) or ["<none registered>"]
        raise KeyError(
            f"Unknown TTS provider {spec.provider!r}. Registered: {registered}"
        ) from exc
    return factory(spec)


def tts_provider_info(name: str) -> Optional[ProviderInfo]:
    """The catalogue record *name* registered, or None (a provider
    registered without one declares nothing and is never refused)."""
    return _TTS_INFO.get(name)


def list_tts_provider_info() -> List[ProviderInfo]:
    return list(_TTS_INFO.values())


def tts_capabilities(name: str) -> Optional[FrozenSet[str]]:
    info = _TTS_INFO.get(name)
    return info.capabilities if info is not None else None


_FOREIGN_VOICE_LOGGED: set = set()


def acceptable_voice(name: str, voice: Optional[str]) -> Optional[str]:
    """``voice`` if provider ``name`` can be asked for it, else None (the
    provider then speaks in its own default).

    A client keeps one voice setting per provider, but an older client, a
    per-chat voice assignment or a stale tab can still send another
    provider's voice id. That is dropped here — logged once per pair, never
    an error: a call must not fail over a picker value. A voice NO provider
    declares is passed through (new voices appear before this list does,
    and some providers have per-account voice ids).
    """
    v = (voice or "").strip()
    if not v:
        return None
    mine = tts_provider_info(name)
    if mine is not None and mine.voices is not None and any(v == vid for vid, _ in mine.voices):
        return v
    for other in list_tts_provider_info():
        if other.id != name and other.voices and any(v == vid for vid, _ in other.voices):
            if (name, v) not in _FOREIGN_VOICE_LOGGED:
                _FOREIGN_VOICE_LOGGED.add((name, v))
                logger.info("[tts] ignoring voice %r for provider %r: it is a %s voice", v, name, other.label)
            return None
    return v


def require_tts_capability(name: str, capability: str, detail: str = "") -> None:
    """Raise :class:`CapabilityMissing` when *name* declares its
    capabilities and *capability* is not among them."""
    caps = tts_capabilities(name)
    if caps is not None and capability not in caps:
        raise CapabilityMissing(name, capability, detail)


__all__ = [
    "acceptable_voice",
    "TTSProvider",
    "register_tts_provider",
    "get_tts_provider",
    "tts_provider_info",
    "list_tts_provider_info",
    "tts_capabilities",
    "require_tts_capability",
]
