"""
STT provider Protocol + registry.

Contract (kept narrow on purpose):

    pcm_iter yields ``bytes`` of 16 kHz mono signed-int16 little-endian
    PCM frames.  Frame size is provider-flexible — most providers buffer
    upstream — but stt_bridge will deliver in 20 ms chunks (640 bytes).

    The provider yields :class:`Transcript` records.  ``is_final=True``
    marks an utterance boundary.  ``confidence`` is optional.

Providers are awaitable async generators so the caller can iterate them
with ``async for`` and abort by cancelling the consuming task.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import AsyncIterator, Awaitable, Callable, Dict, FrozenSet, List, Optional, Protocol

from config import ProviderSpec
from .base import STT_KEYTERMS, CapabilityMissing, ProviderInfo

logger = logging.getLogger(__name__)


@dataclass
class Transcript:
    """One STT result (interim or final)."""

    text: str
    is_final: bool
    confidence: Optional[float] = None
    # Optional speaker diarization label; Deepgram populates this when
    # ``diarize=true``.  Absent in providers that don't support it.
    speaker: Optional[str] = None
    start: Optional[float] = None
    duration: Optional[float] = None
    speech_span: Optional[tuple[float, float]] = None
    # Per-word (text, start, end) in seconds on the stream's clock, when the
    # provider reports them. Text keeps the provider's punctuation.
    words: Optional[list] = None


class STTProvider(Protocol):
    """Speech-to-text contract — streaming + batch.

    Both modes are obligatory on the Protocol so the bridge can serve
    live mic (``stream``) and one-shot voice memos (``transcribe``)
    through the same provider config.  Providers that genuinely cannot
    do batch should raise :class:`NotImplementedError` from
    ``transcribe`` with a helpful message; the signaling handler
    surfaces that as HTTP 501 to the caller.
    """

    async def stream(
        self, pcm_iter: AsyncIterator[bytes]
    ) -> AsyncIterator[Transcript]:
        """Consume PCM frames; yield Transcripts."""
        ...

    async def transcribe(self, audio: bytes, mime: str) -> str:
        """Batch-transcribe a complete audio blob; return the final text.

        ``mime`` is the Content-Type of the blob (e.g. ``audio/webm``,
        ``audio/wav``); providers that need a specific container format
        should validate or transcode upstream.  Returns whitespace-
        normalized text matching the streaming path's formatting so
        live + memo paths produce identical bubbles.
        """
        ...

    async def aclose(self) -> None:  # pragma: no cover — providers may no-op
        """Release any upstream sockets / threads."""
        ...


# ----------------------------------------------------------------------
# Registry — provider name -> factory(spec) -> STTProvider instance.
# Factories are sync; constructing a provider should be cheap (open the
# upstream socket lazily inside ``stream``).
# ----------------------------------------------------------------------

_STT_FACTORIES: Dict[str, Callable[[ProviderSpec], STTProvider]] = {}
_STT_INFO: Dict[str, ProviderInfo] = {}


def register_stt_provider(
    name: str,
    factory: Callable[[ProviderSpec], STTProvider],
    info: Optional[ProviderInfo] = None,
) -> None:
    """Register an STT provider factory under *name*.

    Idempotent: re-registering the same name silently overwrites — useful
    for tests and for hot-reload during development.
    """
    _STT_FACTORIES[name] = factory
    if info is not None:
        _STT_INFO[name] = info
    else:
        _STT_INFO.pop(name, None)


def get_stt_provider(spec: ProviderSpec) -> STTProvider:
    """Instantiate an STT provider from its config record.

    Raises ``KeyError`` with a helpful message listing the registered
    providers if *spec.provider* is unknown.
    """
    try:
        factory = _STT_FACTORIES[spec.provider]
    except KeyError as exc:
        registered = sorted(_STT_FACTORIES.keys()) or ["<none registered>"]
        raise KeyError(
            f"Unknown STT provider {spec.provider!r}. Registered: {registered}"
        ) from exc
    return factory(spec)


def stt_provider_info(name: str) -> Optional[ProviderInfo]:
    """The catalogue record *name* registered, or None (a provider
    registered without one declares nothing and is never refused)."""
    return _STT_INFO.get(name)


def list_stt_provider_info() -> List[ProviderInfo]:
    return list(_STT_INFO.values())


def stt_capabilities(name: str) -> Optional[FrozenSet[str]]:
    info = _STT_INFO.get(name)
    return info.capabilities if info is not None else None


_KEYTERMS_LOGGED: set = set()


def supported_keyterms(name: str, terms: List[str], where: str = "") -> List[str]:
    """``terms`` if provider ``name`` does vocabulary biasing, else [].

    Key terms are a provider feature (the ``keyterms`` capability). A client
    hides the setting for a provider without it, but its stored list can
    still arrive (an older tab, the proxy's seed list). Dropped here, logged
    once per provider, never an error. A provider registered without a
    record declares nothing and is left alone.
    """
    caps = stt_capabilities(name)
    if not terms or caps is None or STT_KEYTERMS in caps:
        return list(terms or [])
    if name not in _KEYTERMS_LOGGED:
        _KEYTERMS_LOGGED.add(name)
        logger.info("[stt] ignoring %d key term(s)%s: provider %r has no vocabulary biasing",
                    len(terms), f" ({where})" if where else "", name)
    return []


def require_stt_capability(name: str, capability: str, detail: str = "") -> None:
    """Raise :class:`CapabilityMissing` when *name* declares its
    capabilities and *capability* is not among them."""
    caps = stt_capabilities(name)
    if caps is not None and capability not in caps:
        raise CapabilityMissing(name, capability, detail)


__all__ = [
    "supported_keyterms",
    "STTProvider",
    "Transcript",
    "register_stt_provider",
    "get_stt_provider",
    "stt_provider_info",
    "list_stt_provider_info",
    "stt_capabilities",
    "require_stt_capability",
]
