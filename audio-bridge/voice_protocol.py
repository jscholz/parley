"""Client JSON frames. Provider traffic belongs to live_protocol."""
from __future__ import annotations

import math
from typing import Literal, Required, TypedDict, cast

Transport = Literal["dc", "socket", "signaling"]


class VoiceEvent(TypedDict, total=False):
    type: Required[str]
    state: str
    detail: str
    code: str
    mode: str
    meeting: str
    capture_id: str
    chat_id: str
    peer_id: str
    sdp: str
    conv_name: str | None
    keyterms: list[str]
    voice: str
    liveCallSave: str
    muted: bool
    recorder_ms: int
    echoCancelled: bool
    continuous_pcm: bool
    agentLabel: str
    agentAliases: list[str]
    agentAbout: str
    meetingAgentSpeak: str
    speak_control: bool
    role: str
    text: str
    item_id: str
    is_final: bool
    interrupted: bool
    live_ask: dict
    request: str
    dropped: int
    seconds_left: float
    stalled_s: float
    held_id: str
    held_seq: int
    seq: int
    expires_ms: int
    utterance_id: str | None
    reason: str
    reply_id: int | str
    playback_ack: bool
    sent_ms: int
    at_sample: int
    played_ms: int
    queued_ms: int
    id: int
    part: int
    parts: int
    data: str
    jpeg: str


def _fields(kind: str, transport: Transport):
    profile = dict(agentLabel=str, agentAliases=list, agentAbout=str, meetingAgentSpeak=str)
    admission = dict(**profile, echoCancelled=bool, recorder_ms=int)
    group = "uint32"
    # Required and optional fields, respectively. Preserve absence for UI defaults.
    return {
        "start": (dict(mode=str, meeting=str, capture_id=str, chat_id=str, liveCallSave=str, muted=bool),
                  dict(**admission, continuous_pcm=bool)),
        "offer": (dict(mode=str, sdp=str), dict(**admission, meeting=str, chat_id=str, capture_id=str,
                                               liveCallSave=str, conv_name="nullable", voice=str, keyterms=list)),
        "answer": (dict(sdp=str, peer_id=str), dict(mode=str)),
        "ready": ({}, dict(speak_control=bool)),
        "error": ({}, dict(code=str)),
        "live-state": (dict(state=str), dict(detail=str)),
        "stt-down": ({}, {}),
        "stt-up": ({}, {}),
        "listening": ({}, {}),
        "live-transcript": (dict(role=str, text=str, item_id=str, is_final=bool), dict(interrupted=bool, live_ask=dict)),
        "live-delegation": (dict(state=str), dict(request=str, detail=str)),
        "live-recording": ({}, dict(state=str, capture_id=str, detail=str)),
        "live-camera": (dict(state=str), dict(dropped=int)),
        "live-idle-warning": ({}, dict(seconds_left=float)),
        "live-idle-cleared": ({}, {}),
        "link-quality": (dict(state=str), dict(stalled_s=float)),
        "live-reply-held": ({}, dict(held_id=str, held_seq=int, seq=int, expires_ms=int, utterance_id="nullable")),
        "live-reply-dropped": ({}, dict(held_id=str, reason=str, seq=int)),
        "live-reply": (dict(reply_id=group), dict(playback_ack=bool)),
        "live-reply-end": (dict(reply_id=group), {}),
        "live-interrupted": (dict(reply_id=group), {}) if transport == "socket" else ({}, dict(reply_id=group)),
        "live-playout": (dict(reply_id=str, sent_ms=int, at_sample=int), {}),
        "live-playback": (dict(reply_id=group if transport == "socket" else str, played_ms=int, at_sample=int),
                          dict(queued_ms=int)),
        "meeting-mute": (dict(muted=bool), {}),
        "agent-profile": ({}, profile),
        "live-keepalive": ({}, {}),
        "live-frame": (dict(id=int, part=int, parts=int, data=str), {}),
        "live-camera-off": ({}, {}),
        "camera-frame": (dict(jpeg=str), {}),
        "camera-off": ({}, {}),
    }.get(kind)


def _valid(rule, value) -> bool:
    if rule == "nullable":
        return value is None or isinstance(value, str)
    if rule is list:
        return isinstance(value, list) and all(isinstance(s, str) for s in value)
    if rule is float:
        return type(value) in (int, float) and math.isfinite(value)
    if rule in (int, "uint32"):
        limit = 2**32 if rule == "uint32" else 2**53
        return type(value) in (int, float) and (1 if rule == "uint32" else 0) <= value < limit and int(value) == value
    return type(value) is rule


def decode(wire: object, transport: Transport, policy: Literal["strict", "receiving"] = "strict") -> VoiceEvent | None:
    if not isinstance(wire, dict) or not isinstance(wire.get("type"), str):
        raise ValueError("invalid")
    kind = wire["type"]
    fields = _fields(kind, transport)
    if fields is None:
        return None
    version = wire.get("version", 1)
    if policy == "strict" and (type(version) not in (int, float) or version != 1):
        raise ValueError("version")
    if kind == "offer":
        if not _valid("nullable", wire.get("conv_name")) or not isinstance(wire.get("session_id", ""), str):
            raise ValueError("invalid")
        if not wire.get("conv_name") and wire.get("session_id"):
            wire = dict(wire, conv_name=wire["session_id"])
    if kind == "start" and (wire.get("mode") != "live" or wire.get("liveCallSave") != "off"):
        raise ValueError("invalid")
    result = {"type": kind}
    required, optional = fields
    for key, rule in (required | optional).items():
        if key not in wire and key in optional:
            continue
        value = wire.get(key)
        if not _valid(rule, value):
            if policy == "receiving" and key in optional:
                continue
            raise ValueError("invalid")
        result[key] = int(value) if rule in (int, "uint32") else value
    return cast(VoiceEvent, result)


def encode(event: VoiceEvent, transport: Transport) -> dict:
    wire = decode(event, transport)
    if wire is None:
        raise ValueError("invalid")
    return dict(wire)
