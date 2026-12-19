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

from typing import AsyncIterator, Callable, Dict, FrozenSet, List, Optional, Protocol

from config import ProviderSpec
from .base import CapabilityMissing, ProviderInfo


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


def require_tts_capability(name: str, capability: str, detail: str = "") -> None:
    """Raise :class:`CapabilityMissing` when *name* declares its
    capabilities and *capability* is not among them."""
    caps = tts_capabilities(name)
    if caps is not None and capability not in caps:
        raise CapabilityMissing(name, capability, detail)


__all__ = [
    "TTSProvider",
    "register_tts_provider",
    "get_tts_provider",
    "tts_provider_info",
    "list_tts_provider_info",
    "tts_capabilities",
    "require_tts_capability",
]
