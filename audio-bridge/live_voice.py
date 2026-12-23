"""Compatibility imports and provider catalogue registration for live voice."""
from typing import Any, Dict, Mapping, Optional

from catalogue import register_live_options
from live_context import DEFAULT_TRANSCRIBE_MODEL, LiveConfig, StartContext
from live_io import (
    FRAME_BYTES, FRAME_MS, MAX_PLAYBACK_FRAMES, _pump_mic, attach, make_mic_resampler, mic_frame_to_pcm,
)
from live_session import (
    BUSY_STATUSES, CONNECT_TIMEOUT_S, DIGEST_LINES, DIGEST_MAX_CHARS, HELD_AUDIO_MAX_CHUNKS,
    INSTRUCTIONS, MAX_CONNECT_FAILURES, MAX_SPOKEN_RESULT_CHARS, MEETING_PREAMBLE, PRIVATE_INSTRUCTIONS,
    RECONNECT_BASE_S, RECONNECT_MAX_S, RECONNECT_WINDOW_S, RESULT_WAIT_FOR_IDLE_S, SEED_LINES,
    SEED_WAIT_S, TERMINAL_GRACE_S, TOOL, TOOL_NAME, VoiceSession, meeting_public, plain_text, spoken,
    spoken_tool_output, with_digest,
)
from live_sinks import _CLOSING, drain_closing, make_recorder
from providers.base import ProviderField, ProviderInfo

LiveSession = VoiceSession

OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime"
OPENAI_REALTIME_MODEL = "gpt-realtime-2.1"
SAGE_URL_PLACEHOLDER = "wss://your-gpu-host:10443/v1/realtime"

REALTIME_INFO = ProviderInfo(
    id="realtime",
    label="Realtime-compatible server",
    description="A speech-to-speech model that holds the call and hands work to your agent. "
                "Any server that speaks the OpenAI Realtime protocol: OpenAI's, or your own.",
    capabilities=frozenset({"speech-to-speech", "interruption", "delegation", "transcripts"}),
    kind="endpoint",
    fields=(
        ProviderField(name="PARLEY_LIVE_URL", label="Server URL", type="url", required=True,
                      placeholder="ws://127.0.0.1:8000/v1/realtime"),
        ProviderField(name="PARLEY_LIVE_API_KEY", label="API key", type="secret", required=False),
        ProviderField(name="PARLEY_LIVE_MODEL", label="Model", type="text", required=False,
                      placeholder=OPENAI_REALTIME_MODEL),
        ProviderField(name="PARLEY_LIVE_VOICE", label="Voice", type="text", required=False,
                      placeholder="marin"),
    ),
    key_env=("PARLEY_LIVE_URL",),
    extra_env=("PARLEY_LIVE_TRANSCRIBE_MODEL", "PARLEY_LIVE_AGENT_TIMEOUT_S"),
    presets=(
        {"id": "openai", "label": "OpenAI",
         "values": {"PARLEY_LIVE_URL": OPENAI_REALTIME_URL, "PARLEY_LIVE_MODEL": OPENAI_REALTIME_MODEL},
         "requires": ["PARLEY_LIVE_API_KEY"],
         "help_url": "https://developers.openai.com/api/docs/guides/realtime-websockets"},
        # Sage (github.com/jredacted/sage-realtime): a full-duplex model the
        # user runs on their own GPU. Its address is theirs, so the preset
        # only shows the shape of one; no key, no model; its voices.
        {"id": "sage", "label": "Sage",
         "values": {"PARLEY_LIVE_URL": "", "PARLEY_LIVE_MODEL": "", "PARLEY_LIVE_VOICE": ""},
         "placeholders": {"PARLEY_LIVE_URL": SAGE_URL_PLACEHOLDER, "PARLEY_LIVE_API_KEY": "not needed",
                          "PARLEY_LIVE_MODEL": "not needed"},
         "choices": {"PARLEY_LIVE_VOICE": [
             {"id": "", "label": "Server default"},
             {"id": "redacted", "label": "redacted"},
             {"id": "thalia", "label": "Thalia"},
         ]},
         "requires": [],
         "help_url": "https://github.com/jredacted/sage-realtime"},
    ),
)

GEMINI_INFO = ProviderInfo(
    id="gemini-live",
    label="Gemini Live",
    description="Google's live speech model. It speaks a different protocol.",
    capabilities=frozenset(),
    kind="endpoint",
    available=False,
    note="via a Realtime-compatible gateway",
)


def _catalogue_current(environ: Mapping[str, str]) -> Optional[Dict[str, Any]]:
    return {"provider": "realtime", "configured": True} if LiveConfig.from_env(environ).configured else None


register_live_options([REALTIME_INFO, GEMINI_INFO], _catalogue_current)
