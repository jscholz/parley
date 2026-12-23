"""
HTTP signaling endpoints for the WebRTC voice transport.

Registered on the audio bridge's aiohttp Application by
:func:`register_routes` (bridge.py).  Clients do not call these
directly: the parley proxy forwards ``/api/rtc/*`` here.

Routes:

    POST /v1/rtc/offer
        Body: { "sdp": "<offer SDP>", "type": "offer", "mode": "stream"|"talk"|"live",
                "chat_id": "<parley chat id>",        # optional; routes turns
                                                      # via /api/parley/messages
                "conv_name": "<conversation name>",   # optional; legacy route
                                                      # (old name: session_id)
                "keyterms": ["..."],                  # optional STT vocabulary
                "voice": "<tts voice id>" }           # optional TTS voice
        Returns: { "peer_id": "...", "sdp": "<answer SDP>", "type": "answer",
                   "mode": "stream"|"talk"|"live" }
        mode "live" (live_voice.py) needs PARLEY_LIVE_URL (else 501
        live_not_configured); without a chat_id it cannot delegate.

    POST /v1/rtc/ice
        Body: { "peer_id": "...", "candidate": {sdp..., sdpMid, sdpMLineIndex} }
        Returns: { "ok": true }

    POST /v1/rtc/close
        Body: { "peer_id": "..." }
        Returns: { "ok": true }

    GET  /v1/rtc/health
        Returns: { "ok": true, "peers": <count>, "providers": {...} }

    POST /v1/transcribe
        Body: raw audio bytes; Content-Type indicates the mime
        Returns: { "transcript": "..." }

        Batch transcription path (one-shot voice memos).  Routes through
        the same STTProvider as the streaming WebRTC path so swapping
        provider in voice config affects both.

    POST /v1/transcribe-diarized
        Body: one contiguous audio file
        Returns: { "ok": true, "utterances": [{speaker, start, text}], ... }

    GET  /v1/providers
        Returns: the provider catalogue (catalogue.py). Names of
        environment variables only, never a value.

A request that needs something the selected provider has not declared
(providers/base.py capabilities) is answered 501 before any work starts.

Trickle ICE: the client may post candidates after the answer is
received.  Empty candidate string ("end of candidates") is a no-op.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

try:
    from aiohttp import web  # type: ignore
    AIOHTTP_AVAILABLE = True
except ImportError:  # pragma: no cover
    web = None  # type: ignore
    AIOHTTP_AVAILABLE = False

from config import VoiceConfig
from peer import (
    AIORTC_AVAILABLE,
    REGISTRY,
    PeerSession,
    create_peer_connection,
    make_peer_id,
    parse_ice_candidate,
)

# Filled in by register_routes(); used by the request handlers.
_VOICE_CONFIG: Optional[VoiceConfig] = None
_API_SERVER_REF: Any = None  # legacy: reference to in-process APIServerAdapter
_PROXY_URL: Optional[str] = None  # parley proxy URL, e.g. http://127.0.0.1:3001
                                  # — bridge dispatches to <proxy>/api/<backend>/responses
_BACKEND: str = "hermes"  # active backend slug for the proxy responses endpoint


def _err(message: str, status: int = 400, code: str = "rtc_error") -> "web.Response":
    return web.json_response(
        {"error": {"message": message, "type": code}}, status=status,
    )


async def _read_json(request: "web.Request", max_bytes: int = 64 * 1024) -> Dict[str, Any]:
    """Best-effort JSON parse with a hard size cap."""
    try:
        body = await request.read()
    except Exception as e:
        raise ValueError(f"could not read body: {e}") from e
    if len(body) > max_bytes:
        raise ValueError(f"body too large ({len(body)} > {max_bytes})")
    if not body:
        return {}
    try:
        return json.loads(body)
    except json.JSONDecodeError as e:
        raise ValueError(f"invalid JSON: {e}") from e


async def handle_meeting(request):
    import meeting_socket
    return await meeting_socket.handle(request, _PROXY_URL, getattr(_VOICE_CONFIG, "stt", None))


async def handle_offer(request: "web.Request") -> "web.Response":
    """POST /v1/rtc/offer — create a new peer connection and return the answer."""
    if not AIORTC_AVAILABLE:
        return _err(
            "aiortc not installed on the server (pip install hermes-agent[webrtc])",
            status=501, code="not_installed",
        )

    try:
        payload = await _read_json(request)
    except ValueError as e:
        return _err(str(e))

    sdp = payload.get("sdp") or ""
    sdp_type = payload.get("type") or "offer"
    mode = (payload.get("mode") or "stream").lower()
    if payload.get("captions_only"):
        return _err("Meeting transcription uses recorder uploads")
    if not sdp or sdp_type != "offer":
        return _err("missing or non-offer sdp")
    if mode not in {"stream", "talk", "live"}:
        return _err(f"invalid mode {mode!r}; expected 'stream', 'talk' or 'live'")
    live_config = None
    if mode == "live":
        # Live voice: a speech-to-speech model holds the call (live_voice.py).
        # It needs its server configured. Without a chat_id (a call opened
        # before any chat exists) the call still works; ask_agent then
        # answers that there is no chat to ask in.
        import live_voice
        meeting = payload.get("meeting")
        if meeting is not None and (not isinstance(meeting, str) or not meeting.strip()):
            return _err("meeting requires an agent name")
        live_config = live_voice.LiveConfig.from_env(save=payload.get("liveCallSave"), meeting=meeting)
        if not live_config.configured:
            return _err(
                "live voice is not configured on this server (set PARLEY_LIVE_URL)",
                status=501, code="live_not_configured",
            )
    # stream and talk transcribe the mic as it arrives; talk also speaks.
    # Refuse here rather than connect a call that can never hear or speak.
    elif _VOICE_CONFIG is not None:
        from providers import CapabilityMissing, require_stt_capability, require_tts_capability
        from providers.base import STT_LIVE, TTS_STREAMING
        try:
            require_stt_capability(_VOICE_CONFIG.stt.provider, STT_LIVE, "needed for calls and live dictation")
            if mode == "talk":
                require_tts_capability(_VOICE_CONFIG.tts.provider, TTS_STREAMING, "needed for spoken replies")
        except CapabilityMissing as e:
            return _err(str(e), status=501, code="capability_missing")

    # conv_name is parley's stable conversation identifier
    # (parley-<slug>), the same key the classic-mode chat path sends.
    # Backwards-compat: an older client using `session_id` is read but
    # treated as conv_name; the bridge passes it through as
    # body["conversation"] when dispatching to /api/<backend>/responses,
    # so voice and text turns chain through one session row.
    conv_name = (
        payload.get("conv_name")
        or payload.get("session_id")
        or ""
    ).strip() or None

    # chat_id is the hermes-gateway path's session-routing primitive,
    # opaque UUID minted PWA-side per conversation (see
    # src/conversations.ts). When present, the bridge dispatches user
    # transcripts to <proxy>/api/parley/messages with {chat_id, text}
    # instead of <proxy>/api/<backend>/responses with {input,
    # conversation}. The two routing paths coexist so legacy
    # `backend.type: hermes` deployments keep working unchanged — the
    # PWA only sets chat_id when its active backend is hermes-gateway.
    chat_id = (payload.get("chat_id") or "").strip() or None

    # Build the PeerConnection and accept the offer.
    from aiortc import RTCSessionDescription  # local for lazy import

    pc = create_peer_connection()
    peer_id = make_peer_id()
    # [ice-trace] instrumentation: captures every connection and ICE
    # state transition with monotonic timing to diagnose Mac Chrome
    # ICE hangs. print() to stderr so it bypasses the logger.
    import time as _ice_time
    import sys as _ice_sys
    _ice_t0 = _ice_time.monotonic()
    def _ice_trace(event: str, extra: str = "") -> None:
        ms = int((_ice_time.monotonic() - _ice_t0) * 1000)
        print(f"[ice-trace {peer_id[:8]}] +{ms}ms {event}{' ' + extra if extra else ''}", flush=True, file=_ice_sys.stderr)
    _ice_trace("offer-received", f"mode={mode}")
    peer = PeerSession(peer_id=peer_id, mode=mode, pc=pc)
    peer.extra["conv_name"] = conv_name
    peer.extra["chat_id"] = chat_id
    # Bridge dispatches to <proxy>/api/<be>/responses, NOT directly to the
    # agent backend. The parley proxy is the sole gateway between
    # parley-land and agent-land. <be> is the active backend slug
    # configured at startup (default 'hermes'). When peer.extra["chat_id"]
    # is set, dispatch routes through /api/parley/messages instead.
    peer.extra["proxy_url"] = _PROXY_URL
    peer.extra["backend"] = _BACKEND
    # Per-peer STT vocabulary biasing. The PWA owns the canonical list
    # (per-user IndexedDB) and ships it in the offer payload; we stash
    # it on the peer so stt_bridge._run_stt can clone the configured
    # ProviderSpec with peer-specific options. Empty / missing list →
    # bridge falls back to whatever options were resolved at startup.
    peer_keyterms = payload.get("keyterms") or []
    if isinstance(peer_keyterms, list):
        peer.extra["keyterms"] = [
            str(t).strip() for t in peer_keyterms if isinstance(t, (str, int, float)) and str(t).strip()
        ]
    else:
        peer.extra["keyterms"] = []
    # Vocabulary biasing is a provider feature: a list sent for a provider
    # without it is dropped (logged once), never a reason to fail the call.
    from providers import acceptable_voice, supported_keyterms
    peer.extra["keyterms"] = supported_keyterms(_VOICE_CONFIG.stt.provider, peer.extra["keyterms"], "call")
    # Log count unconditionally so an empty offer is visible too — the
    # only signal we have for "PWA didn't send anything." Without this,
    # an empty list silently slips through and STT runs un-biased.
    logger.info(
        "[signaling] peer %s offer keyterms=%d %s",
        peer_id, len(peer.extra["keyterms"]),
        f"first={peer.extra['keyterms'][0]!r}" if peer.extra["keyterms"] else "(empty)",
    )
    # Per-peer TTS voice, forwarded by the PWA the same way keyterms
    # are (Voice-output picker / per-session identity override); the
    # YAML tts options voice stays the fallback. Before this the offer
    # never carried voice, so calls ignored the picker entirely.
    # Sanitized to a bare model-id shape so a malformed payload can't
    # smuggle query params into the provider's TTS URL.
    peer_voice = payload.get("voice")
    if isinstance(peer_voice, str) and re.fullmatch(r"[A-Za-z0-9._-]{1,64}", peer_voice.strip()):
        # Another provider's voice id (a stale picker value) is ignored in
        # favour of this provider's default.
        peer.extra["voice"] = acceptable_voice(_VOICE_CONFIG.tts.provider, peer_voice.strip())
    else:
        peer.extra["voice"] = None
        if peer_voice:
            logger.warning("[signaling] peer %s offer voice rejected: %r", peer_id, peer_voice)

    # Barge is a split design: the bridge may run server-side Silero VAD
    # (barge_policy, onnxruntime by default) and stream {type:'speech-active'}
    # envelopes, but the *halt decision* stays client-side — the PWA's
    # BargeDetector fires and sends {type:'barge'} on the data channel.
    # The client picks its VAD source via a capability handshake
    # ({type:'barge-vad-query'} → {type:'barge-vad', available}); if this
    # bridge has no VAD, the PWA falls back to client-side Silero. The
    # legacy server-side RMS VAD (and the old offer fields `barge_enabled`,
    # `barge_threshold`, `client_owns_barge`) are gone / silently ignored.

    # Defer to bridge modules to install ontrack / outbound track wiring.
    # The dispatch listener handles inbound DataChannel control messages
    # ({type:'dispatch'|'barge'|'barge-vad-query'} from the client).
    import stt_bridge
    import tts_bridge
    import dispatch_listener
    import barge_policy

    if live_config and live_config.meeting and _PROXY_URL:
        capture = payload.get("capture_id")
        if isinstance(capture, str) and re.fullmatch(r"cap_[0-9]+_[0-9a-f]{6}", capture):
            peer.extra["meeting_url"] = f"{_PROXY_URL.rstrip('/')}/api/parley/captures/{capture}/transcript"

    if mode == "live":
        import live_voice
        from live_assist import configure_profile
        peer.extra["echo_cancelled"] = payload.get("echoCancelled") is True
        configure_profile(peer, payload)
        live_voice.attach(peer, live_config, proxy_url=_PROXY_URL, stt_spec=getattr(_VOICE_CONFIG, "stt", None))
    else:
        stt_bridge.attach(peer, voice_config=_VOICE_CONFIG, api_server=_API_SERVER_REF)
    if mode == "talk":
        tts_bridge.attach(peer, voice_config=_VOICE_CONFIG, api_server=_API_SERVER_REF)
        # Bridge-side BargePolicy emits {type:'speech-active'} envelopes
        # consumed by the PWA's BridgeVadSource. No-op when silero-vad
        # isn't installed (peer.extra['barge_policy'] = None and the
        # stt_bridge feed_frame call falls through harmlessly). Stream
        # mode skips this entirely — there's no TTS to barge against.
        barge_policy.attach(peer, voice_config=_VOICE_CONFIG)
        # Peer-scoped persistent subscriber to /api/parley/stream.
        # No-op when chat_id is missing (legacy /v1/responses route
        # owns its own per-POST SSE inside _dispatch_to_agent).
        stt_bridge.start_parley_stream(peer)
    dispatch_listener.attach(peer)

    # Lifecycle logging — useful for postmortems.
    @pc.on("connectionstatechange")
    async def _on_state_change():  # pragma: no cover — logging hook
        state = pc.connectionState
        _ice_trace("connection-state", state)
        logger.info("[peer %s] connection state -> %s", peer_id, state)
        if state in ("failed", "closed"):
            await REGISTRY.evict(peer_id)

    @pc.on("iceconnectionstatechange")
    async def _on_ice_state():  # pragma: no cover
        _ice_trace("ice-state", pc.iceConnectionState)
        logger.info("[peer %s] ICE state -> %s", peer_id, pc.iceConnectionState)

    @pc.on("icegatheringstatechange")
    async def _on_ice_gather():  # pragma: no cover
        _ice_trace("ice-gathering", pc.iceGatheringState)

    @pc.on("datachannel")
    def _on_datachannel(channel):  # pragma: no cover — wiring hook
        # The browser opens an 'events' channel inside the offer SDP for
        # transcript + reply-delta text events. Stash it on the peer so
        # the STT bridge can push JSON envelopes when transcripts arrive,
        # and bind the dispatch listener so PWA-initiated control
        # messages ({type:'dispatch', text}) reach the bridge.
        peer.data_channel = channel
        logger.info(
            "[peer %s] data channel opened: label=%s id=%s",
            peer_id, channel.label, channel.id,
        )
        dispatch_listener.bind_if_pending(peer, channel)
        live = peer.extra.get("live_session")
        if live is not None:
            live.on_data_channel_open()

        @channel.on("close")
        def _on_dc_close():  # pragma: no cover
            logger.info("[peer %s] data channel closed", peer_id)
            if peer.data_channel is channel:
                peer.data_channel = None

    try:
        _ice_trace("setRemoteDescription-start")
        await pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type=sdp_type))
        _ice_trace("setRemoteDescription-end")
        _ice_trace("createAnswer-start")
        answer = await pc.createAnswer()
        _ice_trace("createAnswer-end")
        _ice_trace("setLocalDescription-start")
        await pc.setLocalDescription(answer)
        _ice_trace("setLocalDescription-end")
    except Exception as e:
        _ice_trace("setup-failed", str(e)[:80])
        logger.exception("[peer %s] offer/answer setup failed", peer_id)
        try:
            await pc.close()
        except Exception:
            pass
        return _err(f"setup failed: {e}", status=500, code="rtc_setup_failed")

    # Earlier experiment: munged the answer SDP to add voice-call-style
    # Opus fmtp params (useinbandfec=1, usedtx=0, stereo=0,
    # sprop-stereo=0) + transport-cc rtcp-fb. Hypothesis was that iOS
    # Safari's voiceChat AEC engagement keys on those signals. It did
    # NOT engage AEC (confirmed empirically) AND a TTS garble symptom
    # appeared ~5-6s into agent replies — likely the stereo=0 fmtp
    # contradicting the rtpmap's `/2` channel count, leaving the
    # decoder interpreting frames inconsistently. The bridge-side
    # mic→Deepgram gate (stt_bridge.py is_active() check) now solves
    # the loop deterministically without touching codec negotiation,
    # so the munge is reverted. Keeping the helper in case we want it
    # for some future-proofing experiment.
    munged_sdp = pc.localDescription.sdp

    await REGISTRY.add(peer)

    logger.info(
        "[peer %s] offer accepted, mode=%s conv=%s chat_id=%s",
        peer_id, mode, conv_name or "<none>", chat_id or "<none>",
    )

    return web.json_response({
        "peer_id": peer_id,
        "type": pc.localDescription.type,
        "sdp": munged_sdp,
        "mode": mode,
    })


_OPUS_FMTP_PARAMS = (
    "minptime=10;useinbandfec=1;usedtx=0;stereo=0;sprop-stereo=0"
)


def _add_opus_voice_params(sdp: str) -> str:
    """Inject voice-call-friendly fmtp + rtcp-fb lines for the Opus codec.

    Walks the SDP line-by-line looking for ``a=rtpmap:<pt> opus/48000/...``,
    captures the payload type, and inserts the missing fmtp + feedback
    lines immediately after it. Idempotent: skips insertion if the lines
    are already present for that payload type. Leaves unrelated codecs
    alone.
    """
    import re

    lines = sdp.split("\r\n") if "\r\n" in sdp else sdp.split("\n")
    sep = "\r\n" if "\r\n" in sdp else "\n"

    rtpmap_re = re.compile(r"^a=rtpmap:(\d+)\s+opus/", re.IGNORECASE)
    out: list[str] = []
    seen_pts_with_fmtp: set[str] = set()
    seen_pts_with_transportcc: set[str] = set()
    seen_pts_with_nack: set[str] = set()

    # First pass: note which payload types already have fmtp / rtcp-fb.
    for ln in lines:
        m = re.match(r"^a=fmtp:(\d+)\s+", ln)
        if m:
            seen_pts_with_fmtp.add(m.group(1))
        m = re.match(r"^a=rtcp-fb:(\d+)\s+transport-cc\b", ln)
        if m:
            seen_pts_with_transportcc.add(m.group(1))
        m = re.match(r"^a=rtcp-fb:(\d+)\s+nack\b", ln)
        if m:
            seen_pts_with_nack.add(m.group(1))

    # Second pass: emit lines, inserting voice-call params after each
    # opus rtpmap line that's missing them.
    for ln in lines:
        out.append(ln)
        m = rtpmap_re.match(ln)
        if not m:
            continue
        pt = m.group(1)
        if pt not in seen_pts_with_fmtp:
            out.append(f"a=fmtp:{pt} {_OPUS_FMTP_PARAMS}")
        if pt not in seen_pts_with_transportcc:
            out.append(f"a=rtcp-fb:{pt} transport-cc")
        if pt not in seen_pts_with_nack:
            out.append(f"a=rtcp-fb:{pt} nack")

    return sep.join(out)


async def handle_ice(request: "web.Request") -> "web.Response":
    """POST /v1/rtc/ice — trickle a remote ICE candidate."""
    if not AIORTC_AVAILABLE:
        return _err("aiortc not installed", status=501, code="not_installed")

    try:
        payload = await _read_json(request)
    except ValueError as e:
        return _err(str(e))

    peer_id = (payload.get("peer_id") or "").strip()
    if not peer_id:
        return _err("missing peer_id")

    peer = await REGISTRY.get(peer_id)
    if peer is None or peer.closed:
        return _err("unknown peer", status=404, code="peer_not_found")

    candidate_payload = payload.get("candidate")
    # End-of-candidates sentinel: { "candidate": "" } or { "candidate": null }
    if not candidate_payload or not (candidate_payload or {}).get("candidate"):
        # [ice-trace] hint: end-of-candidates from PWA. This rarely
        # arrives (PWA filters out null candidates) but log when it does.
        import sys as _sys
        print(f"[ice-trace {peer_id[:8]}] end-of-candidates", flush=True, file=_sys.stderr)
        logger.debug("[peer %s] end-of-candidates", peer_id)
        return web.json_response({"ok": True, "end_of_candidates": True})

    cand = parse_ice_candidate(candidate_payload)
    # [ice-trace] log every remote candidate add — reveals timing
    # between client offering candidates and bridge processing them.
    # Note: addIceCandidate is await'd downstream; if a candidate is
    # an mDNS host, aioice will attempt resolution (1s timeout per
    # mdns.py:122) which may explain part of the 8s wait.
    import sys as _ice_sys
    _cand_str = candidate_payload.get("candidate", "")[:80]
    print(f"[ice-trace {peer_id[:8]}] candidate-recv {_cand_str}", flush=True, file=_ice_sys.stderr)
    if cand is None:
        return _err("could not parse ICE candidate")

    try:
        # Wrap with timing — if mDNS resolution is the wait, addIceCandidate
        # for an mDNS host will block 1s+ per candidate before aioice gives up.
        import time as _t
        _add_t0 = _t.monotonic()
        await peer.pc.addIceCandidate(cand)
        _add_ms = int((_t.monotonic() - _add_t0) * 1000)
        if _add_ms > 50:
            print(f"[ice-trace {peer_id[:8]}] addIceCandidate slow={_add_ms}ms", flush=True, file=_ice_sys.stderr)
    except Exception as e:
        print(f"[ice-trace {peer_id[:8]}] addIceCandidate-failed {e}", flush=True, file=_ice_sys.stderr)
        logger.warning("[peer %s] addIceCandidate failed: %s", peer_id, e)
        return _err(f"addIceCandidate failed: {e}", status=500, code="ice_failed")

    return web.json_response({"ok": True})


async def handle_close(request: "web.Request") -> "web.Response":
    """POST /v1/rtc/close — explicitly tear down a peer connection."""
    try:
        payload = await _read_json(request)
    except ValueError as e:
        return _err(str(e))

    peer_id = (payload.get("peer_id") or "").strip()
    if not peer_id:
        return _err("missing peer_id")

    evicted = await REGISTRY.evict(peer_id)
    if evicted:
        logger.info("[peer %s] closed by client", peer_id)
    return web.json_response({"ok": True, "closed": evicted})


async def handle_transcribe(request: "web.Request") -> "web.Response":
    """POST /v1/transcribe — batch-transcribe a blob via the configured STT provider.

    Body is the raw audio (the parley proxy forwards what the browser
    POSTs to /transcribe verbatim — no multipart wrapping).  Content-Type
    must indicate the mime so providers can decode appropriately; we
    default to ``audio/webm`` to match what the PWA records.

    Per-request keyterms: the PWA may send `?keyterms=foo&keyterms=bar`
    (or repeated `keyterms` form values) in the query string. We merge
    them into the configured provider spec the same way the streaming
    path merges `peer.extra["keyterms"]` in `stt_bridge._run_stt`, so
    memos and dictate-batch get the same vocabulary biasing as call mode.
    Empty / missing list → falls back to the configured base spec.

    On NotImplementedError (placeholder providers like local_whisper)
    we return 501 so callers can surface a clear "this provider doesn't
    support batch yet" message.
    """
    if _VOICE_CONFIG is None:
        return _err("not initialized", status=503, code="not_ready")

    mime = request.headers.get("Content-Type", "audio/webm")
    try:
        audio = await request.read()
    except Exception as e:
        return _err(f"could not read body: {e}", status=400)

    if not audio:
        return _err("empty body", status=400, code="empty_body")

    # Per-request keyterm biasing — accepts repeated `?keyterms=…&keyterms=…`
    # so the PWA can ship the same IDB list it sends with the WebRTC offer
    # without re-encoding into a single param. Stripped + dedup'd
    # case-insensitive to match signaling.handle_offer's normalization.
    req_keyterms_raw = request.query.getall("keyterms", [])
    seen_kt: set[str] = set()
    req_keyterms: list[str] = []
    for t in req_keyterms_raw:
        s = str(t).strip()
        if s and s.lower() not in seen_kt:
            seen_kt.add(s.lower())
            req_keyterms.append(s)

    # Lazy import so a config without webrtc deps still serves /v1/rtc/health.
    # Importing the package (not just the module) triggers self-registration
    # of the bundled deepgram adapter via providers/__init__.py.
    from providers import get_stt_provider, supported_keyterms

    base_spec = _VOICE_CONFIG.stt
    req_keyterms = supported_keyterms(base_spec.provider, req_keyterms, "transcribe")
    if req_keyterms:
        from dataclasses import replace
        merged_options = dict(base_spec.options)
        existing_lc = {str(t).strip().lower() for t in merged_options.get("keyterms", []) or []}
        existing = list(merged_options.get("keyterms", []) or [])
        for t in req_keyterms:
            if t.lower() not in existing_lc:
                existing.append(t)
                existing_lc.add(t.lower())
        merged_options["keyterms"] = existing
        spec = replace(base_spec, options=merged_options)
        logger.info(
            "[transcribe] keyterms=%d (req=%d, base=%d)",
            len(existing), len(req_keyterms),
            len(base_spec.options.get("keyterms", []) or []),
        )
    else:
        spec = base_spec

    try:
        provider = get_stt_provider(spec)
    except KeyError as e:
        return _err(str(e), status=500, code="unknown_provider")

    try:
        from providers import require_stt_capability
        from providers.base import STT_BATCH
        require_stt_capability(spec.provider, STT_BATCH)
        text = await provider.transcribe(audio, mime)
    except NotImplementedError as e:
        return web.json_response(
            {"error": f"provider does not support batch: {e}"},
            status=501,
        )
    except Exception as e:
        logger.exception("[transcribe] failed")
        return _err(str(e), status=500, code="transcribe_failed")
    finally:
        try:
            await provider.aclose()
        except Exception:  # pragma: no cover
            pass

    return web.json_response({"transcript": text or ""})


async def handle_transcribe_diarized(request: "web.Request") -> "web.Response":
    """POST /v1/transcribe-diarized — full-audio batch pass with speaker
    labels (meeting-capture canonical pass; capture plan §3.3 Phase 3).

    Body is ONE contiguous audio file (the parley proxy stitches the
    capture's segments first — diarize_model=v2 is batch-only and
    speaker ids can't be correlated across separate calls). Returns
    ``{ok, utterances: [{speaker, start, text}]}``.

    Providers that don't implement ``transcribe_diarized`` → 501, same
    contract as batch-less providers on /v1/transcribe.
    """
    if _VOICE_CONFIG is None:
        return _err("not initialized", status=503, code="not_ready")
    mime = request.headers.get("Content-Type", "audio/wav")
    try:
        audio = await request.read()
    except Exception as e:
        return _err(f"could not read body: {e}", status=400)
    if not audio:
        return _err("empty body", status=400, code="empty_body")

    # Per-request keyterms — same merge handle_transcribe does, so the
    # diarize pass gets the same vocabulary biasing as the rolling pass
    # (without this, capture keyterms silently applied to only one of
    # the two transcription paths).
    req_keyterms = []
    seen_kt: set[str] = set()
    for t in request.query.getall("keyterms", []):
        s = str(t).strip()
        if s and s.lower() not in seen_kt:
            seen_kt.add(s.lower())
            req_keyterms.append(s)
    spec = _VOICE_CONFIG.stt
    from providers import supported_keyterms
    req_keyterms = supported_keyterms(spec.provider, req_keyterms, "meeting")
    if req_keyterms:
        from dataclasses import replace
        merged_options = dict(spec.options)
        existing_lc = {str(t).strip().lower() for t in merged_options.get("keyterms", []) or []}
        existing = list(merged_options.get("keyterms", []) or [])
        for t in req_keyterms:
            if t.lower() not in existing_lc:
                existing.append(t)
                existing_lc.add(t.lower())
        merged_options["keyterms"] = existing
        spec = replace(spec, options=merged_options)

    from providers import get_stt_provider
    try:
        provider = get_stt_provider(spec)
    except KeyError as e:
        return _err(str(e), status=500, code="unknown_provider")
    from providers import stt_capabilities
    from providers.base import STT_DIARIZE
    declared = stt_capabilities(spec.provider)
    diarize_fn = getattr(provider, "transcribe_diarized", None)
    if diarize_fn is None or (declared is not None and STT_DIARIZE not in declared):
        try:
            await provider.aclose()
        except Exception:  # pragma: no cover
            pass
        return web.json_response(
            {"error": f"provider does not support diarized batch: {spec.provider}",
             "provider": spec.provider, "capability": STT_DIARIZE},
            status=501,
        )
    try:
        utterances = await diarize_fn(audio, mime)
    except NotImplementedError as e:
        return web.json_response(
            {"error": f"provider does not support diarized batch: {e}"},
            status=501,
        )
    except Exception as e:
        logger.exception("[transcribe-diarized] failed")
        return _err(str(e), status=500, code="transcribe_failed")
    finally:
        try:
            await provider.aclose()
        except Exception:  # pragma: no cover
            pass
    return web.json_response({
        "ok": True,
        "utterances": utterances,
        "speakers": len({u.get("speaker") for u in utterances}),
        "diarizer": getattr(provider, "last_diarizer", None),
    })


async def handle_health(request: "web.Request") -> "web.Response":
    """GET /v1/rtc/health — diagnostic endpoint."""
    if not AIORTC_AVAILABLE:
        return web.json_response({
            "ok": False, "reason": "aiortc not installed",
        }, status=501)
    if _VOICE_CONFIG is None:
        return web.json_response({"ok": False, "reason": "not initialized"}, status=503)
    # Don't grab the lock here; the count is informational.
    peer_count = len(REGISTRY._peers)  # noqa: SLF001 — info only
    return web.json_response({
        "ok": True,
        "peers": peer_count,
        "providers": {
            "stt": _VOICE_CONFIG.stt.provider,
            "tts": _VOICE_CONFIG.tts.provider,
        },
    })


async def handle_providers(request: "web.Request") -> "web.Response":
    """GET /v1/providers — the speech provider catalogue (catalogue.py)."""
    if _VOICE_CONFIG is None:
        return _err("not initialized", status=503, code="not_ready")
    import providers  # noqa: F401 — registers the adapters the catalogue lists
    import live_voice  # noqa: F401 — fills the catalogue's "live" slot
    from catalogue import build_catalogue
    return web.json_response(build_catalogue(_VOICE_CONFIG))


def clean_meeting_lines(lines, spans):
    from sage_assist import SelfSpeechFilter

    # Use milliseconds as the sample clock. Sage models a unit as one
    # second. Place the turn's text at the nearest second of its playout
    # span for each mic line, leaving skew and all matching to Sage.
    cleaned = []
    for line in lines:
        start, end = line["t_ms"], line["end_ms"]
        speech = SelfSpeechFilter(rate=1000)
        for seq, span in enumerate(spans, 1):
            if span["t_ms"] > end + 1000:
                break
            if span["end_ms"] < start - 1000:
                continue
            when = max(span["t_ms"], min(start, span["end_ms"] - 1000))
            speech.observe(dict(type="sage.unit", input_seq=seq, action="speak", reply_id=str(seq),
                                client_samples=[when, when], text=span["text"]))
        speech.observe(dict(type="sage.unit", input_seq=0, client_samples=[start, end]))
        cleaned.append(speech.clean(line["text"], 0, 0))
    return cleaned


async def handle_self_speech(request):
    import asyncio
    import ipaddress

    if not request.remote or not ipaddress.ip_address(request.remote).is_loopback:
        raise web.HTTPForbidden()
    try:
        body = await request.json()
        lines, spans = body["lines"], body["spans"]
        for rows in (lines, spans):
            if not isinstance(rows, list) or any(
                not isinstance(row["text"], str) or type(row["t_ms"]) is not int
                or type(row["end_ms"]) is not int or not 0 <= row["t_ms"] < row["end_ms"]
                for row in rows
            ):
                raise ValueError()
        spans.sort(key=lambda row: row["t_ms"])
        return web.json_response(dict(lines=await asyncio.to_thread(clean_meeting_lines, lines, spans)))
    except (KeyError, TypeError, ValueError):
        raise web.HTTPBadRequest()


async def handle_live_test(request: "web.Request") -> "web.Response":
    """POST /v1/live/test — "Test connection" for the live-voice slot,
    run from here because the bridge is what must reach the server
    (live_test.py). Body: ``{values: {PARLEY_LIVE_URL, ...}}`` (env names,
    from the proxy); no URL = test what the bridge was started with."""
    try:
        payload = await _read_json(request)
    except ValueError as e:
        return _err(str(e))
    import live_test
    import live_voice

    values = payload.get("values") if isinstance(payload.get("values"), dict) else {}
    typed = str(values.get("PARLEY_LIVE_URL") or "").strip()
    if typed and not live_test.url_allowed(typed):
        return _err("only http, https, ws and wss addresses can be tested", status=400, code="live_test_bad_url")
    if live_test.TEST_LOCK.locked():
        # One at a time: each test holds a connection (and on a server
        # like Sage, a call slot) for up to ~15 s.
        return _err("another connection test is running", status=429, code="live_test_busy")
    async with live_test.TEST_LOCK:
        config = live_test.config_from_request(payload)
        result = await live_test.run_test(config, instructions=live_voice.INSTRUCTIONS, tools=[live_voice.TOOL])
    return web.json_response(result)


def register_routes(
    app: "web.Application",
    *,
    voice_config: Optional[VoiceConfig] = None,
    proxy_url: Optional[str] = None,
    backend: str = "hermes",
    api_server: Any = None,
) -> None:
    """Register the /v1/rtc/* routes onto an aiohttp Application.

    *proxy_url* is the parley proxy base URL (e.g. http://127.0.0.1:3001).
    The bridge dispatches utterances to ``<proxy_url>/api/<backend>/responses``
    rather than POSTing directly to the agent backend. Routing through the
    proxy keeps the proxy as the sole parley→agent gateway and lets
    bridge implementations (aiortc / node-webrtc / future) stay agent-agnostic.

    *backend* is the active backend slug whose responses endpoint the
    proxy routes (default ``hermes``). Override per deployment so the
    bridge can target whichever agent backend the proxy is wired to.

    *api_server* is the legacy in-process APIServerAdapter reference, kept
    for backwards compatibility while embedded bridges existed.
    Standalone callers should leave it None and pass *proxy_url* instead.
    """
    if not AIOHTTP_AVAILABLE:
        logger.error("[webrtc-signaling] aiohttp missing; skipping route mount")
        return

    if voice_config is None:
        # Bridge invocation path: load defaults so the routes can answer.
        voice_config = VoiceConfig.defaults()

    if not voice_config.enabled:
        logger.info("[webrtc-signaling] disabled in config; skipping route mount")
        return

    if not AIORTC_AVAILABLE:
        # We still mount the routes so clients get a 501 instead of 404
        # — the error surface is more discoverable.
        logger.warning(
            "[webrtc-signaling] aiortc not installed; routes will return 501",
        )

    global _VOICE_CONFIG, _API_SERVER_REF, _PROXY_URL, _BACKEND
    _VOICE_CONFIG = voice_config
    _API_SERVER_REF = api_server
    _PROXY_URL = proxy_url
    _BACKEND = backend

    app.router.add_post("/v1/rtc/offer", handle_offer)
    app.router.add_get("/v1/rtc/meeting", handle_meeting)
    app.router.add_post("/v1/rtc/ice", handle_ice)
    app.router.add_post("/v1/rtc/close", handle_close)
    app.router.add_get("/v1/rtc/health", handle_health)
    # Batch transcription — same STT provider as the streaming path,
    # so swapping providers in voice config affects live + memo together.
    app.router.add_post("/v1/self-speech", handle_self_speech)
    app.router.add_post("/v1/transcribe", handle_transcribe)
    app.router.add_post("/v1/transcribe-diarized", handle_transcribe_diarized)
    app.router.add_get("/v1/providers", handle_providers)
    app.router.add_post("/v1/live/test", handle_live_test)

    # Defer the registry sweep loop until the event loop is running.
    # When mounted in-process by an existing aiohttp app (the legacy
    # hermes path), the loop is already alive and start_sweep is safe
    # to call directly; for the standalone bridge the app's on_startup
    # hook runs after the loop is up.
    async def _start_sweep(_app: "web.Application") -> None:  # pragma: no cover
        REGISTRY.start_sweep()
    app.on_startup.append(_start_sweep)

    async def _cleanup(_app):
        import live_voice
        await REGISTRY.stop()  # peer teardown schedules the last recording writes
        await live_voice.drain_closing()

    app.on_cleanup.append(_cleanup)

    logger.info(
        "[webrtc-signaling] mounted /v1/rtc/{offer,ice,close,health} + /v1/transcribe "
        "(stt=%s, tts=%s, proxy=%s)",
        voice_config.stt.provider, voice_config.tts.provider, proxy_url or "<none>",
    )


# Backwards-compatible alias for older callers (api_server.py used this name).
mount_routes = register_routes


__all__ = [
    "register_routes",
    "mount_routes",
    "handle_offer",
    "handle_ice",
    "handle_close",
    "handle_health",
    "handle_transcribe",
    "handle_providers",
]
