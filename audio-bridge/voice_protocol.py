"""Client JSON frames. Provider traffic belongs to live_protocol."""
from __future__ import annotations

import math
import re
from typing import Literal, Mapping, Required, TypedDict, cast

Transport = Literal["dc", "socket", "signaling"]


class VoiceEvent(TypedDict, total=False):
    type: Required[str]
    state: str
    detail: str
    code: str
    run_id: str
    variant: str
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
    output: str
    muted: bool
    recorder_ms: int
    echoCancelled: bool
    callCues: str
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
    take_id: str
    sample_rate: int
    resume_from: int
    two_pass: bool
    words: list
    error: str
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
    id: int | str | None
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
        "offer": (dict(mode=str, sdp=str), dict(**admission, callCues=str, run_id=str, variant=str, meeting=str, chat_id=str, capture_id=str,
                                               liveCallSave=str, conv_name="nullable", voice=str, keyterms=list)),
        "answer": (dict(sdp=str, peer_id=str), dict(mode=str)),
        "ack": (dict(seq=int), {}),
        "finish": ({}, dict(two_pass=bool)),
        # words: [[text, start_s, end_s], ...] on the take's clock — only on
        # the dictation socket, only for a take that asked (start.words).
        "transcript": (dict(role=str, text=str, is_final=bool), dict(words="words") if transport == "socket" else {}),
        "dictation-final": (dict(id="nullable"), dict(text=str, error=str, words="words")),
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
        "live-audio-route": (dict(output=str), {}),
        "live-keepalive": ({}, {}),
        "barge": ({}, {}),
        "live-frame": (dict(id=int, part=int, parts=int, data=str), {}),
        "live-camera-off": ({}, {}),
        "camera-frame": (dict(jpeg=str), {}),
        "camera-off": ({}, {}),
    }.get(kind)


def _valid(rule, value) -> bool:
    if rule == "words":
        return isinstance(value, list) and all(
            isinstance(w, list) and len(w) == 3 and isinstance(w[0], str)
            and all(type(t) in (int, float) and math.isfinite(t) for t in w[1:]) and 0 <= w[1] <= w[2]
            for w in value)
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


def _offer(wire: dict) -> dict:
    # Signaling shares its route with talk and stream. Preserve defaulting,
    # error precedence and the old conversation alias on all three paths.
    mode = (wire.get("mode") or "stream").lower()
    if wire.get("captions_only"):
        raise ValueError("Meeting transcription uses recorder uploads")
    if not wire.get("sdp") or (wire.get("type") or "offer") != "offer":
        raise ValueError("missing or non-offer sdp")
    if mode not in {"stream", "talk", "live", "probe"}:
        raise ValueError(f"invalid mode {mode!r}; expected 'stream', 'talk' or 'live'")
    meeting = wire.get("meeting")
    if mode == "live" and meeting is not None and (not isinstance(meeting, str) or not meeting.strip()):
        raise ValueError("meeting requires an agent name")
    offer = dict(wire, type="offer", mode=mode)
    if not offer.get("conv_name") and offer.get("session_id"):
        offer["conv_name"] = offer["session_id"]
    return offer


def playback_fields(report: Mapping) -> dict[str, int] | None:
    """Malformed reports are ignored even on the meeting socket."""
    fields = {}
    for key in ("played_ms", "at_sample", "queued_ms"):
        if key == "queued_ms" and key not in report:
            continue
        value = report.get(key)
        if type(value) is not int or value < 0:
            return None
        fields[key] = value
    return fields


def _piece(wire: dict) -> VoiceEvent:
    # FrameAssembler counts malformed pieces and historically accepts
    # int-convertible indices. Pass an incomplete frame for rejection.
    try:
        fid, part, parts = (int(wire[key]) for key in ("id", "part", "parts"))
        if isinstance(wire.get("data"), str):
            return frame(fid, part, parts, wire["data"])
    except (KeyError, ValueError, TypeError, OverflowError):
        pass
    return {"type": "live-frame"}


def decode(wire: object, transport: Transport,
           policy: Literal["strict", "receiving", "bridge"] = "strict") -> VoiceEvent | None:
    """Bridge admission preserves the original transport-specific rejection rules."""
    if policy == "bridge" and transport == "signaling":
        # The HTTP reader supplies a mapping. Keep its original failure
        # path for non-object JSON, outside the offer validation errors.
        wire = _offer(cast(dict, wire))
    if not isinstance(wire, dict) or not isinstance(wire.get("type"), str):
        raise ValueError("invalid")
    kind = wire["type"]
    if policy == "bridge":
        if kind == "live-playback":
            # Do not round float groups into real ones. Preserve dump extensions.
            expected = int if transport == "socket" else str
            if type(wire.get("reply_id")) is not expected or playback_fields(wire) is None:
                return None
            return cast(VoiceEvent, wire.copy())
        if transport == "dc":
            if kind == "live-frame":
                return _piece(wire)
            if kind not in ("agent-profile", "meeting-mute", "live-keepalive", "live-camera-off", "live-audio-route", "barge"):
                # Only the discriminator is shared with turn-based commands.
                return {"type": kind}
        if transport == "socket":
            if kind == "start":
                if (not all(isinstance(wire.get(k), str) and wire[k].strip()
                            for k in ("meeting", "chat_id", "capture_id"))
                        or not re.fullmatch(r"cap_[0-9]+_[0-9a-f]{6}", wire["capture_id"])):
                    raise ValueError("invalid")
            elif kind not in ("agent-profile", "meeting-mute", "camera-frame", "camera-off"):
                raise ValueError("invalid")
    fields = _fields(kind, transport)
    if fields is None:
        return None
    version = wire.get("version", 1)
    if policy == "strict" and (type(version) not in (int, float) or version != 1):
        raise ValueError("version")
    if kind == "offer" and policy != "bridge":
        if not _valid("nullable", wire.get("conv_name")) or not isinstance(wire.get("session_id", ""), str):
            raise ValueError("invalid")
        if not wire.get("conv_name") and wire.get("session_id"):
            wire = dict(wire, conv_name=wire["session_id"])
    if kind == "start" and "sample_rate" in wire and policy != "bridge":
        fields = (dict(chat_id=str, take_id=str, sample_rate=int, keyterms=list), dict(resume_from=int, words=bool))
    elif kind == "start" and (wire.get("mode") != "live" or wire.get("liveCallSave") != "off"):
        raise ValueError("invalid")
    result = {"type": kind}
    required, optional = fields
    for key, rule in (required | optional).items():
        if key not in wire and key in optional:
            continue
        value = wire.get(key)
        if policy == "bridge":
            if key == "agentAliases" and isinstance(value, list):
                # Identity counts the first eight slots before filtering.
                value = [a for a in value[:8] if isinstance(a, str)]
            if key == "recorder_ms":
                # StartContext accepts Python ints (including bool), never floats.
                result[key] = value if isinstance(value, int) and 0 <= value < 2**53 else 0
                continue
            if kind == "offer" and key in ("sdp", "conv_name", "chat_id", "keyterms", "voice"):
                # Signaling handles legacy values, including numeric vocabulary.
                result[key] = value
                continue
        if not _valid(rule, value):
            if policy != "strict" and key in optional:
                continue
            raise ValueError("invalid")
        result[key] = int(value) if rule in (int, "uint32") else value
    if kind == "live-audio-route" and result["output"] not in ("speaker", "receiver", "headphones", "bluetooth"):
        result["output"] = "other"
    return cast(VoiceEvent, result)


def encode(event: VoiceEvent, transport: Transport) -> dict:
    wire = decode(event, transport)
    if wire is None:
        raise ValueError("invalid")
    return dict(wire)


def kind(event: VoiceEvent) -> str:
    return event["type"]


# Construct in wire order. encode() canonicalizes fixture fields and would
# reorder transcripts and strip provider extensions on forwarded holds.
def state(state: str, detail: str = "") -> VoiceEvent:
    event: VoiceEvent = {"type": "live-state", "state": state}
    if detail:
        event["detail"] = detail
    return event


def listening() -> VoiceEvent:
    return {"type": "listening"}


def stt_down() -> VoiceEvent:
    return {"type": "stt-down"}


def stt_up() -> VoiceEvent:
    return {"type": "stt-up"}


def link_quality(state: str, stalled_s: float | None = None) -> VoiceEvent:
    event: VoiceEvent = {"type": "link-quality", "state": state}
    if stalled_s is not None:
        event["stalled_s"] = stalled_s
    return event


def recording(state: str, *, capture_id: str | None = None, detail: str | None = None) -> VoiceEvent:
    event: VoiceEvent = {"type": "live-recording", "state": state}
    if capture_id is not None:
        event["capture_id"] = capture_id
    if detail is not None:
        event["detail"] = detail
    return event


def idle_cleared() -> VoiceEvent:
    return {"type": "live-idle-cleared"}


def idle_warning(seconds_left: float) -> VoiceEvent:
    return {"type": "live-idle-warning", "seconds_left": seconds_left}


def camera(dropped: int) -> VoiceEvent:
    return {"type": "live-camera", "state": "dropped", "dropped": dropped}


def reply_held(provider: dict[str, object]) -> VoiceEvent:
    return cast(VoiceEvent, {**provider, "type": "live-reply-held"})


def reply_dropped(provider: dict[str, object]) -> VoiceEvent:
    return cast(VoiceEvent, {**provider, "type": "live-reply-dropped"})


def interrupted(reply_id: int | None = None) -> VoiceEvent:
    event: VoiceEvent = {"type": "live-interrupted"}
    if reply_id is not None:
        event["reply_id"] = reply_id
    return event


def transcript(role: str, text: str, is_final: bool, item_id: str, *,
               live_ask: dict | None = None, interrupted: bool = False) -> VoiceEvent:
    event: VoiceEvent = {"type": "live-transcript", "role": role, "text": text,
                         "is_final": is_final, "item_id": item_id}
    if live_ask is not None:
        event["live_ask"] = live_ask
    if interrupted:
        event["interrupted"] = True
    return event


def delegation(state: str, *, request: str = "", detail: str = "") -> VoiceEvent:
    """A hand-over to the agent: ``started`` (asked), ``finished`` /
    ``failed`` (answered or not), ``cancelled`` (withdrawn on the call: the
    user took it back or changed it), and ``answering`` (its answer is about
    to be spoken on the call; clients cue it). Readers ignore states they do
    not know."""
    event: VoiceEvent = {"type": "live-delegation", "state": state}
    if state == "started":
        event["request"] = request
    elif state == "failed":
        event["detail"] = detail
    return event


def playout(reply_id: str, sent_ms: int, at_sample: int) -> VoiceEvent:
    return {"type": "live-playout", "reply_id": reply_id, "sent_ms": sent_ms, "at_sample": at_sample}


def ready() -> VoiceEvent:
    return {"type": "ready", "speak_control": True}


def reply(reply_id: int, playback_ack: bool) -> VoiceEvent:
    event: VoiceEvent = {"type": "live-reply", "reply_id": reply_id}
    if playback_ack:
        event["playback_ack"] = True
    return event


def reply_end(reply_id: int) -> VoiceEvent:
    return {"type": "live-reply-end", "reply_id": reply_id}


def error(code: str) -> VoiceEvent:
    return {"type": "error", "code": code}


def answer(peer_id: str, sdp: str, mode: str, description_type: str = "answer") -> VoiceEvent:
    return {"peer_id": peer_id, "type": description_type, "sdp": sdp, "mode": mode}


def frame(fid: int, part: int, parts: int, data: str) -> VoiceEvent:
    return {"type": "live-frame", "id": fid, "part": part, "parts": parts, "data": data}


def dictation_start(chat: str, take: str, terms: list[str], resume: int = 1, words: bool = False) -> VoiceEvent:
    start: VoiceEvent = dict(type="start", chat_id=chat, take_id=take, keyterms=terms, sample_rate=16000, resume_from=resume)
    if words:
        start["words"] = True
    return start


def ack(seq: int) -> VoiceEvent:
    return dict(type="ack", seq=seq)


def finish(two_pass: bool = True) -> VoiceEvent:
    return dict(type="finish", two_pass=two_pass)


def stream_words(text: str, final: bool, role: str = "user", words: list | None = None) -> VoiceEvent:
    event: VoiceEvent = dict(type="transcript", text=text, is_final=final, role=role)
    if words is not None:
        event["words"] = words
    return event


def take_words(words, offset_s: float) -> list:
    """Provider word times ([(text, start, end)] on its stream's clock) moved
    onto the take's clock and rounded to the millisecond; words without text
    or with impossible times are left out one by one."""
    out = []
    for w in words or ():
        try:
            text, start, end = w
            start, end = float(start) + offset_s, float(end) + offset_s
        except (TypeError, ValueError):
            continue
        if isinstance(text, str) and text and math.isfinite(start) and math.isfinite(end) and 0 <= start <= end:
            out.append([text, round(start, 3), round(end, 3)])
    return out


def dictation_result(request_id, **fields):
    return dict(type="dictation-final", id=request_id, **fields)
