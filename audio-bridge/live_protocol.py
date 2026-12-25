"""
Every event name and message shape of the live-voice wire protocol, in
one place. live_voice.py never spells an event type itself.

The protocol is the OpenAI Realtime API over WebSocket, in the form the
current reference documents (read 2026-12-19):

    https://developers.openai.com/api/reference/resources/realtime/client-events.md
    https://developers.openai.com/api/reference/resources/realtime/server-events.md
    https://developers.openai.com/api/docs/guides/realtime-websockets
    https://developers.openai.com/api/docs/guides/realtime-conversations

That is: ``session.type: "realtime"``, ``input_audio_buffer.append`` in,
``response.output_audio.delta`` out. The same guide page also documents
a second, different API ("GPT-Live", ``/v1/live/sessions``, with
``session.input_audio.append`` / ``session.output_audio.delta``); it is
not this protocol and is not spoken here.

Strict writer, tolerant reader: the bridge SENDS only the names in the
``C_*`` constants. It ACCEPTS the ``S_*`` names and, for servers built
against the earlier preview of the same API, the aliases in
``LEGACY_SERVER_ALIASES``. The current reference no longer lists those
older names; they are kept from the preview generation.

docs/LIVE_VOICE.md is the prose form of this module, written for someone
building a compatible server. Change them together.
"""

from __future__ import annotations

import base64
import json
import re
from typing import Any, Dict, List, Optional

PROTOCOL_NAME = "OpenAI Realtime API (session.type \"realtime\")"

# Both directions: 16-bit signed little-endian mono PCM at this rate,
# base64 in JSON text frames. "Only a 24kHz sample rate is supported."
AUDIO_FORMAT = {"type": "audio/pcm", "rate": 24000}
SAMPLE_RATE = 24000

# ── Client → server (what the bridge writes) ──────────────────────────
C_SESSION_UPDATE = "session.update"
C_AUDIO_APPEND = "input_audio_buffer.append"
C_ITEM_CREATE = "conversation.item.create"
C_ITEM_TRUNCATE = "conversation.item.truncate"
C_RESPONSE_CREATE = "response.create"
C_RESPONSE_CANCEL = "response.cancel"

C_SAGE_HANDOVER = "sage.handover"
C_SAGE_QUIET = "sage.quiet"
C_SAGE_MUTE = "sage.mute"
C_SAGE_CANCEL = "sage.cancel"
C_SAGE_INJECT = "sage.inject"
# Re-arms the server's echo warm-up; sent only if it advertised CAP_ECHO_WARMUP.
C_SAGE_INPUT_RESET = "sage.input.reset"

CLIENT_EVENTS = frozenset({
    C_SESSION_UPDATE, C_AUDIO_APPEND, C_ITEM_CREATE, C_ITEM_TRUNCATE,
    C_RESPONSE_CREATE, C_RESPONSE_CANCEL,
    # Sent only to a server that advertised the matching capability.
    "sage.frames.clear", "sage.keepalive",
    C_SAGE_HANDOVER, C_SAGE_QUIET, C_SAGE_MUTE, C_SAGE_CANCEL, C_SAGE_INJECT, C_SAGE_INPUT_RESET,
})

# ── Server → client (what the bridge reads) ───────────────────────────
S_SAGE_COMMAND = "sage.command"
S_SAGE_UNIT = "sage.unit"
S_SAGE_REPLY_DONE = "sage.reply.done"
S_SAGE_UTTERANCE = "sage.utterance"
S_PLAYBACK_CLEARED = "output_audio_buffer.cleared"
S_SESSION_CREATED = "session.created"
S_SESSION_UPDATED = "session.updated"
S_ERROR = "error"
S_INPUT_CLEANED = "input_audio_buffer.cleaned"
S_SPEECH_STARTED = "input_audio_buffer.speech_started"
S_SPEECH_STOPPED = "input_audio_buffer.speech_stopped"
S_INPUT_TRANSCRIPT_DELTA = "conversation.item.input_audio_transcription.delta"
S_INPUT_TRANSCRIPT_DONE = "conversation.item.input_audio_transcription.completed"
S_INPUT_TRANSCRIPT_FAILED = "conversation.item.input_audio_transcription.failed"
S_ITEM_ADDED = "conversation.item.added"
S_ITEM_DONE = "conversation.item.done"
S_RESPONSE_CREATED = "response.created"
S_RESPONSE_DONE = "response.done"
S_OUTPUT_ITEM_DONE = "response.output_item.done"
S_AUDIO_DELTA = "response.output_audio.delta"
S_AUDIO_DONE = "response.output_audio.done"
S_AUDIO_TRANSCRIPT_DELTA = "response.output_audio_transcript.delta"
S_AUDIO_TRANSCRIPT_DONE = "response.output_audio_transcript.done"
S_FUNCTION_ARGS_DONE = "response.function_call_arguments.done"

# Names from the preview generation of this API → today's name.
LEGACY_SERVER_ALIASES = {
    "response.audio.delta": S_AUDIO_DELTA,
    "response.audio.done": S_AUDIO_DONE,
    "response.audio_transcript.delta": S_AUDIO_TRANSCRIPT_DELTA,
    "response.audio_transcript.done": S_AUDIO_TRANSCRIPT_DONE,
    "conversation.item.created": S_ITEM_ADDED,
}

ITEM_FUNCTION_CALL = "function_call"
ITEM_FUNCTION_OUTPUT = "function_call_output"
ITEM_MESSAGE = "message"
CONTENT_INPUT_IMAGE = "input_image"

# ── Camera frames ─────────────────────────────────────────────────────
#
# How a still image reaches the model. The ONE place that knows: change
# it here if a server wants frames another way (the owner's local duplex
# server confirmed this form on 2026-12-20; OpenAI's Realtime API
# documents the same item).
#
#   {"type": "conversation.item.create",
#    "item": {"type": "message", "role": "user",
#             "content": [{"type": "input_image",
#                          "image_url": "data:image/jpeg;base64,<…>"}]}}
#
# No ``response.create`` follows: a frame is context, not a turn. The
# server attaches the newest frame to its next unit of conversation and
# may drop frames; the bridge sends at most one per second and drops a
# frame rather than queue it when the link is backed up.
FRAME_MIME = "image/jpeg"

# ── Server extensions (advertised; used only when advertised) ─────────
#
# A server may say, in ``session.created`` / ``session.updated``, what it
# can do beyond the OpenAI protocol, under ``session.sage``:
#
#   {"capabilities": ["speak_control", "context_seed", "frames_clear",
#                     "idle_warning"],
#    "max_session_seconds": 14400, "idle_seconds": 600}
#
# Sage (github.com/jscholz/sage-realtime) does; OpenAI's server does not,
# and a server that does not advertise a capability is spoken to exactly
# as before. What each one means, from the bridge's side:
#
#   frames_clear   C: sage.frames.clear          S: sage.frames.cleared {dropped}
#   idle_warning   S: sage.idle_warning {seconds_left}   C: sage.keepalive
#                  S: sage.session_ending {reason: "idle"|"max_seconds"},
#                  then the server closes: the call is over, not dropped.
#   context_seed   C: conversation.item.create messages (user input_text,
#                  assistant text) BEFORE the first audio of a connection
#                  = earlier turns.  S: sage.context_trimmed {dropped_items,
#                  kept_items, kept_tokens} when it kept fewer.
#   speak_control  meeting session.update sets sage.speak and sage.names.
CAP_ECHO_WARMUP = "echo_warmup"
CAP_CLEANED_AUDIO = "cleaned_audio"
CAP_SPEAK_CONTROL = "speak_control"
CAP_CONTEXT_SEED = "context_seed"
CAP_FRAMES_CLEAR = "frames_clear"
CAP_IDLE_WARNING = "idle_warning"

C_SAGE_FRAMES_CLEAR = "sage.frames.clear"
C_SAGE_KEEPALIVE = "sage.keepalive"

S_SAGE_FRAMES_CLEARED = "sage.frames.cleared"
S_SAGE_IDLE_WARNING = "sage.idle_warning"
S_SAGE_SESSION_ENDING = "sage.session_ending"
S_SAGE_CONTEXT_TRIMMED = "sage.context_trimmed"
S_SAGE_REPLY_HELD = "sage.reply_held"
S_SAGE_REPLY_DROPPED = "sage.reply_dropped"

# Why a server ended the session (sage.session_ending.reason).
ENDING_REASONS = frozenset({"idle", "max_seconds"})

# What the bridge re-sends of the call on a new connection (context_seed),
# at most: the server's own limit is 2,000 tokens and it drops the oldest.
SEED_BUDGET_TOKENS = 2000


class ServerExtensions:
    """What a server advertised under ``session.sage`` (empty = nothing)."""

    __slots__ = ("capabilities", "max_session_seconds", "idle_seconds")

    def __init__(self, capabilities=(), max_session_seconds: Optional[int] = None,
                 idle_seconds: Optional[int] = None) -> None:
        self.capabilities = frozenset(str(c) for c in capabilities)
        self.max_session_seconds = max_session_seconds
        self.idle_seconds = idle_seconds

    def has(self, cap: str) -> bool:
        return cap in self.capabilities

    def __bool__(self) -> bool:
        return bool(self.capabilities)

    def __repr__(self) -> str:
        return (f"ServerExtensions({sorted(self.capabilities)}, max_session_seconds={self.max_session_seconds}, "
                f"idle_seconds={self.idle_seconds})")


def _int_or_none(v: Any) -> Optional[int]:
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0 else None


def server_extensions(event: Dict[str, Any]) -> Optional[ServerExtensions]:
    """The extensions a ``session.created`` / ``session.updated`` carries,
    or None when it carries none (any non-Sage server)."""
    session = event.get("session")
    if not isinstance(session, dict):
        return None
    sage = session.get("sage")
    if not isinstance(sage, dict):
        return None
    caps = sage.get("capabilities")
    caps = [c for c in caps if isinstance(c, str)] if isinstance(caps, list) else []
    return ServerExtensions(caps, _int_or_none(sage.get("max_session_seconds")), _int_or_none(sage.get("idle_seconds")))


# response.done → response.status
STATUS_COMPLETED = "completed"
STATUS_CANCELLED = "cancelled"
STATUS_FAILED = "failed"
STATUS_INCOMPLETE = "incomplete"


def canonical(event_type: Any) -> str:
    """Today's name for a server event type (unknown names pass through)."""
    name = str(event_type or "")
    return LEGACY_SERVER_ALIASES.get(name, name)


def parse(raw: Any) -> Optional[Dict[str, Any]]:
    """One WebSocket text frame → event dict with a canonical ``type``."""
    if isinstance(raw, (bytes, bytearray)):
        return None  # the protocol has no binary frames
    try:
        event = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(event, dict):
        return None
    event["type"] = canonical(event.get("type"))
    return event


def function_tool(name: str, description: str, parameters: Dict[str, Any]) -> Dict[str, Any]:
    return {"type": "function", "name": name, "description": description, "parameters": parameters}


def session_update(
    *,
    instructions: str,
    tools: List[Dict[str, Any]],
    voice: Optional[str] = None,
    transcription_model: Optional[str] = None,
    sage: Optional[Dict[str, Any]] = None,
    echo: Optional[str] = None,
    cleaned_audio: bool = False,
    echo_warmup_ms: Optional[int] = None,
) -> Dict[str, Any]:
    """The one configuration message, sent right after the socket opens.

    ``model`` is not here: it travels in the connection URL and cannot be
    changed by ``session.update``.
    """
    audio_in: Dict[str, Any] = {
        "format": dict(AUDIO_FORMAT),
        # The server decides when the user has finished and when they
        # interrupt; it answers on its own and stops when spoken over.
        "turn_detection": {"type": "server_vad", "create_response": True, "interrupt_response": True},
    }
    if transcription_model:
        audio_in["transcription"] = {"model": transcription_model}
    audio_out: Dict[str, Any] = {"format": dict(AUDIO_FORMAT)}
    if voice:
        audio_out["voice"] = voice
    settings = dict(sage or {})
    if echo:
        settings["input"] = {"echo": echo}
        if echo == "cancelled" and echo_warmup_ms is not None:
            settings["input"]["echo_warmup_ms"] = echo_warmup_ms
        if echo == "raw" and cleaned_audio:
            settings["input"]["cleaned_audio"] = True
    return {
        "type": C_SESSION_UPDATE,
        "session": {
            "type": "realtime",
            **({"sage": settings} if settings else {}),
            "instructions": instructions,
            "output_modalities": ["audio"],
            "audio": {"input": audio_in, "output": audio_out},
            "tools": tools,
            "tool_choice": "auto",
        },
    }


def audio_append(pcm: bytes) -> Dict[str, Any]:
    return {"type": C_AUDIO_APPEND, "audio": base64.b64encode(pcm).decode("ascii")}


def decode_audio(event: Dict[str, Any]) -> bytes:
    """PCM bytes of an audio delta (empty when the payload is unusable)."""
    try:
        return base64.b64decode(event.get("delta") or "", validate=False)
    except (ValueError, TypeError):
        return b""


def response_cancel(response_id: Optional[str] = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {"type": C_RESPONSE_CANCEL}
    if response_id:
        out["response_id"] = response_id
    return out


def item_truncate(item_id: str, audio_end_ms: int) -> Dict[str, Any]:
    return {
        "type": C_ITEM_TRUNCATE, "item_id": item_id,
        "content_index": 0, "audio_end_ms": max(0, int(audio_end_ms)),
    }


def function_output(call_id: str, output: Dict[str, Any]) -> Dict[str, Any]:
    """A function's result; ``output`` is sent as a JSON string."""
    return {
        "type": C_ITEM_CREATE,
        "item": {
            "type": ITEM_FUNCTION_OUTPUT, "call_id": call_id,
            "output": json.dumps(output, ensure_ascii=False),
        },
    }


def input_image_item(jpeg_b64: str, mime: str = FRAME_MIME) -> Dict[str, Any]:
    """One camera frame for the model (see "Camera frames" above).
    ``jpeg_b64`` is the image already base64-encoded (it arrives that way
    from the client; re-encoding a second of video is wasted work)."""
    return {
        "type": C_ITEM_CREATE,
        "item": {
            "type": ITEM_MESSAGE, "role": "user",
            "content": [{"type": CONTENT_INPUT_IMAGE, "image_url": f"data:{mime};base64,{jpeg_b64}"}],
        },
    }


def frames_forget(caps: "ServerExtensions | None" = None) -> Optional[Dict[str, Any]]:
    """The message that asks the server to forget the camera frames it has
    kept (the user turned the camera off), or None when this server has no
    such message. The OpenAI Realtime API has none (conversation items
    cannot be deleted by type); a server that advertises ``frames_clear``
    (Sage) takes ``sage.frames.clear`` and answers ``sage.frames.cleared``.
    The bridge sends whatever this returns (live_voice.LiveSession
    .on_camera_off) and nothing else. Keep docs/LIVE_VOICE.md §9 in step."""
    if caps is not None and caps.has(CAP_FRAMES_CLEAR):
        return {"type": C_SAGE_FRAMES_CLEAR}
    return None


def keepalive(caps: "ServerExtensions | None" = None) -> Optional[Dict[str, Any]]:
    """"Someone is still here": resets the server's idle clock. Only for a
    server that advertises ``idle_warning`` (Sage: ``sage.keepalive``);
    None for every other server, which has no idle close to put off."""
    if caps is not None and caps.has(CAP_IDLE_WARNING):
        return {"type": C_SAGE_KEEPALIVE}
    return None


def estimate_tokens(text: str) -> int:
    """A conservative token estimate for budgeting (~4 characters a token,
    rounded up, plus a few for the item's own framing)."""
    return (len(text or "") + 3) // 4 + 4


def context_seed(caps: "ServerExtensions | None", lines, *, budget_tokens: int = SEED_BUDGET_TOKENS) -> List[Dict[str, Any]]:
    """The call so far as conversation items, for a NEW connection of the
    same call, sent before its first audio (``context_seed``): a server
    that advertises it reads them as earlier turns. ``lines`` are
    ``(role, text)``, oldest first; the newest that fit ``budget_tokens``
    are kept, and sent oldest first. User lines are ``input_text``,
    the model's own lines ``text``. Empty for a server without it (it would
    read a user item as a new typed message and answer it)."""
    if caps is None or not caps.has(CAP_CONTEXT_SEED):
        return []
    picked: List[Dict[str, Any]] = []
    used = 0
    for role, text in reversed(list(lines or [])):
        text = " ".join(str(text or "").split())
        if not text or role not in ("user", "assistant"):
            continue
        cost = estimate_tokens(text)
        if used + cost > budget_tokens:
            break
        used += cost
        part = {"type": "input_text" if role == "user" else "text", "text": text}
        picked.append({"type": C_ITEM_CREATE, "item": {"type": ITEM_MESSAGE, "role": role, "content": [part]}})
    picked.reverse()
    return picked


def response_create() -> Dict[str, Any]:
    return {"type": C_RESPONSE_CREATE}


def function_calls(event: Dict[str, Any]) -> List[Dict[str, str]]:
    """Every function call an event carries, as ``{call_id, name, arguments}``.

    A call is announced in up to four places (arguments done, output item
    done, conversation item done, response done); callers dedupe on
    ``call_id``.
    """
    kind = event.get("type")
    found: List[Dict[str, Any]] = []
    if kind == S_FUNCTION_ARGS_DONE:
        found.append(event)
    elif kind in (S_OUTPUT_ITEM_DONE, S_ITEM_DONE):
        found.append(event.get("item") or {})
    elif kind == S_RESPONSE_DONE:
        found.extend((event.get("response") or {}).get("output") or [])
    calls: List[Dict[str, str]] = []
    for item in found:
        if not isinstance(item, dict):
            continue
        if kind != S_FUNCTION_ARGS_DONE and item.get("type") != ITEM_FUNCTION_CALL:
            continue
        call_id, name = item.get("call_id"), item.get("name")
        if not call_id or not name:
            continue
        calls.append({"call_id": str(call_id), "name": str(name), "arguments": str(item.get("arguments") or "")})
    return calls


# Known error codes/types → words we control. A provider's own message is
# never passed on (it can echo the credential it was given).
_ERROR_WORDS = {
    "invalid_api_key": "the server refused the key",
    "authentication_error": "the server refused the key",
    "unauthorized": "the server refused the key",
    "permission_denied": "the key is not allowed to use this model",
    "model_not_found": "the server does not have that model",
    "invalid_model": "the server does not have that model",
    "insufficient_quota": "the account behind the key is out of quota",
    "rate_limit_exceeded": "the server is rate-limiting this key",
    "session_expired": "the session expired",
    "invalid_request_error": "the server did not accept the session setup",
    "server_error": "the server had an internal error",
}
_CODE_RE = re.compile(r"^[A-Za-z0-9_.\-]{1,64}$")


def safe_error_detail(err: Optional[Dict[str, str]], *secrets: Optional[str]) -> str:
    """Words for a server ``error`` (an ``error_summary``) that are safe to
    show anyone: a known code becomes a fixed sentence, an unknown one is
    named by its code alone (when it is a plain identifier and not one of
    ``secrets``). The provider's free-text message is never included."""
    err = err or {}
    for key in (err.get("code") or "", err.get("type") or ""):
        if key in _ERROR_WORDS:
            return _ERROR_WORDS[key]
    for key in (err.get("code") or "", err.get("type") or ""):
        if key and _CODE_RE.match(key) and not any(sec and sec in key for sec in secrets):
            return f"the server reported an error ({key})"
    return "the server reported an error"


def error_summary(event: Dict[str, Any]) -> Dict[str, str]:
    err = event.get("error") if isinstance(event.get("error"), dict) else {}
    return {
        "type": str(err.get("type") or ""),
        "code": str(err.get("code") or ""),
        "message": str(err.get("message") or ""),
    }


SAGE2_CAPS = {"commands", "handover", "quiet", "mute", "inject", "units", "replies", "utterances"}


def sage_settings(hello, client, meeting):
    sage = hello.get("session", {}).get("sage") or {}
    if sage.get("protocol") != "sage.2":
        if client:
            raise ValueError("client assists require sage.2")
        return None
    owner = "client" if client else "server"
    if owner not in sage.get("assists", []) or (client and not SAGE2_CAPS.issubset(sage.get("capabilities", []))):
        raise ValueError("unsupported Sage assists")
    settings = {"assists": owner, "units": True, "speak": "always"}
    if meeting:
        settings.update({"speak": meeting["speak"]} if client else meeting)
    return settings


def sage_echo(event, client, meeting, initial, expected=None):
    echo = event.get("session", {}).get("sage", {})
    expected = expected or (("never" if client else "when_addressed") if meeting else "always")
    if (echo.get("protocol") != "sage.2"
            or echo.get("assists") != ("client" if client else "server")
            or ((meeting or initial) and echo.get("speak") != expected)
            or not all(isinstance(echo.get(k), bool) for k in ("mute", "quiet", "units"))
            or (client and not echo["units"])):
        raise ValueError("unexpected Sage settings")
    return dict(echo)


__all__ = [n for n in dir() if n.startswith(("C_", "S_", "STATUS_", "ITEM_", "CAP_"))] + [
    "ENDING_REASONS", "SEED_BUDGET_TOKENS", "ServerExtensions", "context_seed", "estimate_tokens",
    "frames_forget", "keepalive", "server_extensions", "safe_error_detail",
    "AUDIO_FORMAT", "CLIENT_EVENTS", "CONTENT_INPUT_IMAGE", "FRAME_MIME", "LEGACY_SERVER_ALIASES",
    "PROTOCOL_NAME", "SAMPLE_RATE", "audio_append", "input_image_item", "canonical", "decode_audio", "error_summary", "function_calls",
    "function_output", "function_tool", "item_truncate", "parse", "response_cancel",
    "response_create", "session_update", "sage_settings", "sage_echo",
]
