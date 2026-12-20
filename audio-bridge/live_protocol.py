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

CLIENT_EVENTS = frozenset({
    C_SESSION_UPDATE, C_AUDIO_APPEND, C_ITEM_CREATE, C_ITEM_TRUNCATE,
    C_RESPONSE_CREATE, C_RESPONSE_CANCEL,
})

# ── Server → client (what the bridge reads) ───────────────────────────
S_SESSION_CREATED = "session.created"
S_SESSION_UPDATED = "session.updated"
S_ERROR = "error"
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
    return {
        "type": C_SESSION_UPDATE,
        "session": {
            "type": "realtime",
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


def frames_forget() -> Optional[Dict[str, Any]]:
    """The message that asks the server to forget the camera frames it has
    kept (the user turned the camera off), or None while the protocol has
    no such message — the case today: the OpenAI Realtime API has no event
    for it, and conversation items cannot be deleted by type.

    TODO(server): a compatible server (Sage, first) is adding a way to drop
    retained frames. When its event is agreed, return it here; the bridge
    sends whatever this returns (live_voice.LiveSession.on_camera_off) and
    nothing else needs to change. Keep docs/LIVE_VOICE.md §9 in step."""
    return None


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


def error_summary(event: Dict[str, Any]) -> Dict[str, str]:
    err = event.get("error") if isinstance(event.get("error"), dict) else {}
    return {
        "type": str(err.get("type") or ""),
        "code": str(err.get("code") or ""),
        "message": str(err.get("message") or ""),
    }


__all__ = [n for n in dir() if n.startswith(("C_", "S_", "STATUS_", "ITEM_"))] + [
    "AUDIO_FORMAT", "CLIENT_EVENTS", "CONTENT_INPUT_IMAGE", "FRAME_MIME", "LEGACY_SERVER_ALIASES",
    "PROTOCOL_NAME", "SAMPLE_RATE", "audio_append", "input_image_item", "canonical", "decode_audio", "error_summary", "function_calls",
    "function_output", "function_tool", "item_truncate", "parse", "response_cancel",
    "response_create", "session_update",
]
