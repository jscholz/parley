"""
What every speech provider shares: declared capabilities, the catalogue
record a setup screen renders, key lookup, and one error type.

Capabilities are DECLARED, not probed. A caller that needs one a
provider lacks refuses up front (HTTP 501 from signaling.py) instead of
letting the call degrade: a batch-only transcriber selected for live
calls would otherwise connect and then never hear anything.
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Dict, FrozenSet, List, Mapping, Optional, Tuple

from config import ProviderSpec

# ── Speech-to-text capabilities ───────────────────────────────────────
STT_LIVE = "live"            # stream(): transcripts while audio is still arriving
STT_INTERIM = "interim"      # stream() yields partial text before each final
STT_BATCH = "batch"          # transcribe(): one finished recording -> text
STT_DIARIZE = "diarize"      # transcribe_diarized(): speaker-labelled meeting pass
STT_KEYTERMS = "keyterms"    # vocabulary biasing from the user's keyterm list

# ── Text-to-speech capabilities ───────────────────────────────────────
TTS_STREAMING = "streaming"  # synth() yields audio while the provider is still generating

ALL_CAPABILITIES = frozenset({
    STT_LIVE, STT_INTERIM, STT_BATCH, STT_DIARIZE, STT_KEYTERMS, TTS_STREAMING,
})


class ProviderError(RuntimeError):
    """A provider refused or failed a request.

    ``kind`` is one of ``auth`` (bad or missing key), ``rate_limit``
    (quota or throttling), ``bad_request``, ``unavailable`` (5xx, network,
    dropped stream). The message never contains a key.
    """

    def __init__(self, provider: str, kind: str, message: str, status: Optional[int] = None) -> None:
        super().__init__(f"{provider}: {message}")
        self.provider = provider
        self.kind = kind
        self.status = status


def error_kind_for_status(status: int) -> str:
    if status in (401, 403):
        return "auth"
    if status == 429:
        return "rate_limit"
    if 400 <= status < 500:
        return "bad_request"
    return "unavailable"


class CapabilityMissing(NotImplementedError):
    """The selected provider does not have a capability the caller needs.

    Subclasses NotImplementedError so the existing 501 handlers in
    signaling.py treat it exactly like a placeholder provider.
    """

    def __init__(self, provider: str, capability: str, detail: str = "") -> None:
        self.provider = provider
        self.capability = capability
        msg = f"speech provider {provider!r} does not support {capability!r}"
        if detail:
            msg += f" ({detail})"
        super().__init__(msg)


@dataclass(frozen=True)
class ProviderField:
    """One input a setup screen asks for. ``name`` is the env var it fills."""

    name: str
    label: str
    type: str = "secret"  # "secret" | "text" | "url"
    required: bool = True
    placeholder: Optional[str] = None
    help_url: Optional[str] = None

    def to_json(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "name": self.name, "label": self.label,
            "type": self.type, "required": self.required,
        }
        if self.placeholder:
            out["placeholder"] = self.placeholder
        if self.help_url:
            out["help_url"] = self.help_url
        return out


@dataclass(frozen=True)
class ProviderInfo:
    """Catalogue record for one provider (GET /v1/providers)."""

    id: str
    label: str
    description: str
    capabilities: FrozenSet[str]
    kind: str = "api-key"  # "api-key" | "endpoint"
    fields: Tuple[ProviderField, ...] = ()
    # Env vars that can hold the credential, in lookup order. The first
    # one set wins. For kind "endpoint" these are the vars that make the
    # option configured (its URL).
    key_env: Tuple[str, ...] = ()
    # Further env vars the provider reads (model, voice, base URL).
    extra_env: Tuple[str, ...] = ()
    available: bool = True
    note: Optional[str] = None
    # Test/smoke providers are registered but never offered to a user.
    hidden: bool = False
    presets: Tuple[Mapping[str, Any], ...] = field(default_factory=tuple)
    # Text to speech: the voices a user can pick, as (id, label) pairs, in
    # the order to offer them. None = the provider has no fixed list (voice
    # ids are per-account, or free-form) and a setup screen shows no picker.
    voices: Optional[Tuple[Tuple[str, str], ...]] = None

    def env_names(self) -> List[str]:
        seen: List[str] = []
        for name in (*self.key_env, *(f.name for f in self.fields), *self.extra_env):
            if name not in seen:
                seen.append(name)
        return seen

    def configured(self, environ: Optional[Mapping[str, str]] = None) -> bool:
        env = os.environ if environ is None else environ
        if not self.key_env:
            return self.available
        return any((env.get(name) or "").strip() for name in self.key_env)

    def to_json(self, environ: Optional[Mapping[str, str]] = None) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "id": self.id,
            "label": self.label,
            "description": self.description,
            "kind": self.kind,
            "fields": [f.to_json() for f in self.fields],
            "env": self.env_names(),
            "capabilities": sorted(self.capabilities),
            "available": self.available,
            "configured": self.available and self.configured(environ),
        }
        if self.note:
            out["note"] = self.note
        if self.presets:
            out["presets"] = [dict(p) for p in self.presets]
        if self.voices is not None:
            out["voices"] = [{"id": vid, "label": label} for vid, label in self.voices]
        return out


def resolve_api_key(
    spec: ProviderSpec,
    default_envs: Tuple[str, ...],
    environ: Optional[Mapping[str, str]] = None,
) -> Optional[str]:
    """The provider's key: ``spec.api_key_env`` when the config names one,
    otherwise the first of ``default_envs`` that is set. Read once, at
    provider construction; callers must never log the result."""
    env = os.environ if environ is None else environ
    if spec.api_key_env:
        return (env.get(spec.api_key_env) or "").strip() or None
    for name in default_envs:
        value = (env.get(name) or "").strip()
        if value:
            return value
    return None


def safe_error_text(body: str, *secrets: Optional[str], limit: int = 200) -> str:
    """An upstream error body, shortened, with any of ``secrets`` removed.

    Providers do sometimes echo the offending credential back in a 401."""
    text = (body or "")[: limit * 4]
    for secret in secrets:
        if secret:
            text = text.replace(secret, "[redacted]")
    return " ".join(text.split())[:limit]


_WHITESPACE_RE = re.compile(r"\s+")
# Same policy as deepgram_aura.py: synthesize a sentence at a time (good
# prosody, first audio after the first sentence), and never hold more
# than this many characters waiting for punctuation.
_SENTENCE_SPLIT = re.compile(r"(?<=[\.!?])\s+|\n+")
_MAX_BUFFER_CHARS = 240


def normalize_transcript(text: Optional[str]) -> str:
    """Single-spaced inline text, the shape every STT path hands the client."""
    return _WHITESPACE_RE.sub(" ", text or "").strip()


async def sentence_chunks(text_iter: AsyncIterator[str]) -> AsyncIterator[str]:
    """Regroup a reply's text deltas into sentence-sized pieces."""
    buf = ""
    async for piece in text_iter:
        if not piece:
            continue
        buf += piece
        while True:
            match = _SENTENCE_SPLIT.search(buf)
            if match:
                chunk, buf = buf[: match.end()].strip(), buf[match.end():]
                if chunk:
                    yield chunk
                continue
            if len(buf) >= _MAX_BUFFER_CHARS:
                chunk, buf = buf.strip(), ""
                if chunk:
                    yield chunk
            break
    tail = buf.strip()
    if tail:
        yield tail


async def ws_connect(url: str, headers: Mapping[str, str], **kwargs: Any):
    """Open a client WebSocket with request headers, on any websockets
    version (the keyword was renamed), and turn a refused handshake into
    a :class:`ProviderError` whose message carries the status only."""
    import websockets  # type: ignore

    try:
        try:
            return await websockets.connect(url, additional_headers=dict(headers), **kwargs)
        except TypeError:
            return await websockets.connect(url, extra_headers=dict(headers), **kwargs)
    except Exception as exc:
        status = handshake_status(exc)
        if status is None:
            raise
        raise ProviderError(
            "websocket", error_kind_for_status(status),
            f"handshake refused with HTTP {status}", status,
        ) from None


def handshake_status(exc: BaseException) -> Optional[int]:
    """HTTP status of a rejected WebSocket handshake, or None."""
    response = getattr(exc, "response", None)
    status = getattr(response, "status_code", None)
    if status is None:
        status = getattr(exc, "status_code", None)
    return int(status) if isinstance(status, int) else None


AUDIO_FILE_EXTENSIONS = {
    "audio/webm": "webm", "video/webm": "webm", "audio/wav": "wav",
    "audio/x-wav": "wav", "audio/wave": "wav", "audio/mp4": "m4a",
    "audio/m4a": "m4a", "audio/x-m4a": "m4a", "audio/aac": "m4a",
    "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg",
    "audio/flac": "flac", "video/mp4": "mp4",
}


def upload_filename(mime: Optional[str]) -> str:
    """A file name for a multipart upload; providers that sniff the
    container by extension need the right one."""
    base = (mime or "").split(";")[0].strip().lower()
    return "audio." + AUDIO_FILE_EXTENSIONS.get(base, "webm")


_SENSITIVE_HEADERS = {"authorization", "xi-api-key", "api-key", "sec-websocket-protocol"}


class _HandshakeHeaderFilter(logging.Filter):
    """The websockets library logs every handshake header at DEBUG
    (``"> %s: %s", name, value``), so a bridge run with
    PARLEY_AUDIO_LOG_LEVEL=DEBUG wrote provider keys to its log file.
    Keep the line, drop the value."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) == 2 and str(args[0]).lower() in _SENSITIVE_HEADERS:
            record.args = (args[0], "[redacted]")
        return True


def install_handshake_log_filter() -> None:
    """Idempotent; called when the providers package is imported."""
    for name in ("websockets.client", "websockets.server"):
        log = logging.getLogger(name)
        if not any(isinstance(f, _HandshakeHeaderFilter) for f in log.filters):
            log.addFilter(_HandshakeHeaderFilter())


__all__ = [
    "ALL_CAPABILITIES",
    "CapabilityMissing",
    "ProviderError",
    "ProviderField",
    "ProviderInfo",
    "STT_BATCH", "STT_DIARIZE", "STT_INTERIM", "STT_KEYTERMS", "STT_LIVE",
    "TTS_STREAMING",
    "error_kind_for_status",
    "handshake_status",
    "install_handshake_log_filter",
    "normalize_transcript",
    "resolve_api_key",
    "safe_error_text",
    "sentence_chunks",
    "upload_filename",
    "ws_connect",
]
