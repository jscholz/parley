"""
Provider registry for the WebRTC voice transport.

This package defines the narrow STT / TTS Protocol classes plus a tiny
in-process registry.  The point of the abstraction is single-axis: when a
new provider lands you implement the protocol once and register a factory
function — no surgery on peer.py, stt_bridge.py, or tts_bridge.py.

Providers:

    stt.deepgram        — Deepgram nova-3 (live, batch, diarized batch)
    tts.deepgram_aura   — Deepgram Aura HTTP (chunked PCM)
    stt.elevenlabs      — ElevenLabs Scribe (live, batch, diarized batch)
    tts.elevenlabs      — ElevenLabs streaming speech
    stt.openai          — OpenAI transcription (live, batch)
    tts.openai          — OpenAI speech

Each registers a ``ProviderInfo`` (base.py) declaring what it can do;
callers check it instead of finding out mid-call, and GET /v1/providers
(catalogue.py) renders the same records for a setup screen.

Two more are intentionally stubbed (commented stub modules) so the next
contributor sees the contract:

    stt.local_whisper   — faster-whisper or whisper.cpp on the Pi
    tts.local_piper     — piper TTS

Importing this package never instantiates a provider; resolution happens
on demand inside peer.py at peer-connection setup time.
"""

from .base import CapabilityMissing, ProviderError, ProviderInfo, install_handshake_log_filter
from .stt import (
    STTProvider, Transcript, get_stt_provider, register_stt_provider,
    require_stt_capability, stt_capabilities, supported_keyterms,
)
from .tts import (
    TTSProvider, get_tts_provider, register_tts_provider,
    acceptable_voice, require_tts_capability, tts_capabilities,
)

# Before any adapter opens a socket: keys must not reach a DEBUG log.
install_handshake_log_filter()

# Pull built-in adapters in for their side-effect of self-registering.
# Do NOT import the local_* placeholders — they raise at import-time on
# purpose so that selecting them in config makes the cause obvious.
from . import deepgram as _deepgram_stt  # noqa: F401
from . import deepgram_aura as _deepgram_tts  # noqa: F401
from . import elevenlabs as _elevenlabs  # noqa: F401
from . import openai_speech as _openai_speech  # noqa: F401
from . import fixture as _fixture_tts  # noqa: F401  # smoke-test provider
from . import noop_stt as _noop_stt  # noqa: F401  # smoke-test provider

__all__ = [
    "CapabilityMissing",
    "ProviderError",
    "ProviderInfo",
    "require_stt_capability",
    "supported_keyterms",
    "acceptable_voice",
    "require_tts_capability",
    "stt_capabilities",
    "tts_capabilities",
    "STTProvider",
    "TTSProvider",
    "Transcript",
    "get_stt_provider",
    "get_tts_provider",
    "register_stt_provider",
    "register_tts_provider",
]
