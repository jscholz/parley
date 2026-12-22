"""
Data-channel inbound listener: PWA → bridge control messages.

The PWA sends JSON envelopes over the same RTCDataChannel used for
outbound transcripts.  Schema:

    {type: 'dispatch', text: '<utterance>', user_message_id?: '<id>'}

        The client ended the user's turn.  Bridge calls
        stt_bridge.dispatch_to_agent(peer, text), which POSTs the turn to
        the parley proxy; the reply is spoken from the peer's
        /api/parley/stream subscription.  Also lifts any barge mute.

    {type: 'interrupt'}

        Reserved.  Logged and ignored — barge-in is {type: 'barge'}.

    {type: 'barge'}

        The client detected the user talking over the agent.  Bridge
        halts the outbound TTS track (drops queued audio; is_active()
        stays True for the short post-halt tail, then the mic→STT path
        reopens) and mutes the rest of the interrupted turn's replies
        until the next dispatch (reply_mute.py).  The client is the
        single source of truth for barge detection.

    {type: 'barge-vad-query'}

        Capability probe from the PWA's FallbackVadSource.  Bridge replies
        {type: 'barge-vad', available} where available is True iff
        barge_policy.attach() loaded server-side silero-vad for this peer.
        When False (fresh install with no torch), the client falls back to
        client-side Silero so realtime barge still fires.

    {type: 'live-frame', id, part, parts, data}
    {type: 'live-camera-off'}
    {type: 'live-keepalive'}

        Live calls only (live_voice.py): a piece of a camera frame,
        "the camera was turned off" — forget the frames taken so far —
        and "Keep going" on the server's idle warning.

Every well-formed message also counts as activity for the peer
registry's idle sweep.

signaling.handle_offer calls attach(peer) while building the peer; the
handler is bound when the client's data channel arrives.
"""

from __future__ import annotations

import json
import logging

import reply_mute
import stt_bridge

logger = logging.getLogger(__name__)


def attach(peer) -> None:
    """Register an on-message handler on the peer's data channel.

    Idempotent against repeated calls — only the first attach binds.
    Safe to call before the channel has been opened by the remote peer;
    aiortc's ondatachannel hook in signaling.py defers the binding until
    the channel object exists.
    """
    if peer.extra.get("dispatch_listener_attached"):
        return
    peer.extra["dispatch_listener_attached"] = True

    def _bind(channel) -> None:
        @channel.on("message")
        def _on_message(raw):  # pragma: no cover — wiring hook
            _handle_inbound(peer, raw)

    # Either the data channel already exists (signaling.handle_offer
    # may have stashed it before this attach was called) or we wait
    # for the ondatachannel hook to fire.
    dc = peer.data_channel
    if dc is not None:
        _bind(dc)
        return

    peer.extra["dispatch_listener_pending_bind"] = _bind


def bind_if_pending(peer, channel) -> None:
    """Hook called from signaling's ondatachannel handler.

    If attach() was called before the data channel existed, the bind
    closure is stashed under peer.extra; flush it now.
    """
    pending = peer.extra.pop("dispatch_listener_pending_bind", None)
    if pending is None:
        return
    pending(channel)


def _handle_inbound(peer, raw) -> None:
    """Parse one inbound DataChannel message from the PWA."""
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = raw.decode("utf-8", errors="replace")
        except Exception:
            logger.debug("[dispatch-listener] peer %s non-utf8 binary message", peer.peer_id)
            return
    if not isinstance(raw, str):
        return
    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        logger.debug("[dispatch-listener] peer %s bad json: %r", peer.peer_id, raw[:80])
        return
    if not isinstance(payload, dict):
        return

    # Any well-formed message from the client is proof of a live call;
    # keep the registry's idle sweep (peer.PEER_TTL_SECONDS) off it.
    touch = getattr(peer, "touch", None)
    if touch is not None:
        touch()

    msg_type = payload.get("type")
    if msg_type == "dispatch":
        text = (payload.get("text") or "").strip()
        if not text:
            logger.debug("[dispatch-listener] peer %s empty dispatch ignored", peer.peer_id)
            return
        # PWA-minted user_message_id rides through so the upstream's
        # user_message echo collapses idempotently into the same
        # bubble (no dupe). Optional — falls back to server-minted if
        # absent (older PWA builds, future tooling, manual debugging).
        user_message_id = payload.get("user_message_id") or None
        logger.info(
            "[dispatch-listener] peer %s dispatch: %s%s",
            peer.peer_id,
            text[:120] + ("..." if len(text) > 120 else ""),
            f" (umsg={user_message_id})" if user_message_id else "",
        )
        # A new user turn: replies that start from here on are spoken
        # again, whatever an earlier barge silenced (reply_mute.py).
        reply_mute.for_peer(peer).on_dispatch()
        import asyncio
        asyncio.create_task(
            stt_bridge.dispatch_to_agent(peer, text, user_message_id=user_message_id),
            name=f"dispatch-listener-{peer.peer_id[:8]}",
        )
    elif msg_type == "dictation-finish":
        # Two-pass live dictation: the kept audio, transcribed in one pass (dictation_final.py).
        import asyncio
        import dictation_final
        asyncio.create_task(
            dictation_final.finish(peer, payload.get("id"), stt_bridge._send_data_channel),
            name=f"dictation-final-{peer.peer_id[:8]}",
        )
    elif msg_type == "dictation-reset":
        import dictation_final
        dictation_final.reset(peer)
    elif msg_type == "barge-vad-query":
        # Capability probe — reply whether server-side VAD is live for this
        # peer. barge_policy.attach() sets peer.extra['barge_policy'] to the
        # policy when silero-vad/torch loaded, or None when it didn't; the
        # key is absent entirely in stream mode (no TTS to barge against).
        # Either non-policy case → available False, and the client falls
        # back to client-side Silero.
        available = peer.extra.get("barge_policy") is not None
        try:
            stt_bridge._send_data_channel(
                peer, {"type": "barge-vad", "available": available}
            )
            logger.info(
                "[dispatch-listener] peer %s barge-vad-query -> available=%s",
                peer.peer_id, available,
            )
        except Exception as e:  # pragma: no cover
            logger.warning(
                "[dispatch-listener] peer %s barge-vad reply failed: %s",
                peer.peer_id, e,
            )
    elif msg_type == "live-frame":
        # A piece of a camera frame in a live call (live_frames.py).
        live = peer.extra.get("live_session")
        if live is not None:
            live.on_frame_message(payload)
    elif msg_type == "live-camera-off":
        # The user turned the camera off in a live call: no earlier frame
        # may reach the agent after this (live_voice.on_camera_off).
        live = peer.extra.get("live_session")
        if live is not None:
            live.on_camera_off()
    elif msg_type == "agent-profile":
        import asyncio
        from live_assist import update_profile
        if live := peer.extra.get("live_session"):
            asyncio.create_task(update_profile(live, payload))
    elif msg_type == "live-playback":
        import asyncio
        if live := peer.extra.get("live_session"):
            asyncio.create_task(live.playback(payload))
    elif msg_type == "meeting-mute":
        import asyncio
        live = peer.extra.get("live_session")
        if live is not None and isinstance(payload.get("muted"), bool):
            asyncio.create_task(live.set_meeting_mute(payload["muted"]))
    elif msg_type == "live-keepalive":
        # "Keep going" on a live call's idle warning (live_voice.on_keepalive).
        live = peer.extra.get("live_session")
        if live is not None:
            live.on_keepalive()
    elif msg_type == "interrupt":
        # Reserved for future barge-in support.
        logger.info("[dispatch-listener] peer %s interrupt (ignored in V1)", peer.peer_id)
    elif msg_type == "barge":
        # Client-side BargeWindow fired during TTS playback. Halt the
        # outbound TTS track exactly as the (now-removed) bridge-side
        # VAD path did: track.halt() drains the queued PCM frames so no
        # further TTS is originated. is_active() then reports the
        # post-halt SPEAKER TAIL (tts_bridge.HALT_TAIL_GRACE_S) before
        # going False, so stt_bridge keeps the mic→Deepgram path shut
        # while the already-in-flight audio plays out of the phone and
        # reopens it once the echo can no longer be in the room.
        # Idempotent: a second barge envelope after the track has
        # already halted is a cheap no-op (it just re-stamps the tail).
        live = peer.extra.get("live_session")
        if live is not None:
            # Live voice: the session flushes playback AND tells the
            # model server how much was heard and to stop (live_voice.py).
            import asyncio
            asyncio.create_task(
                live.interrupt("the client reported a barge"),
                name=f"live-barge-{peer.peer_id[:8]}",
            )
            return
        tts_track = peer.extra.get("tts_track")
        if tts_track is None:
            # talk-mode-only path; in stream mode there's no TTS to
            # halt and the envelope is moot. Log debug so a stray
            # client send is visible without alarming.
            logger.debug(
                "[dispatch-listener] peer %s barge ignored (no tts_track)",
                peer.peer_id,
            )
            return
        # Halting stops what is queued; this stops what the agent has
        # not sent yet. Without it the rest of a still-streaming reply
        # started a new TTS round right after the interruption.
        reply_mute.for_peer(peer).on_barge()
        try:
            tts_track.halt()
            logger.info("[dispatch-listener] peer %s barge halted TTS", peer.peer_id)
        except Exception as e:  # pragma: no cover
            logger.warning(
                "[dispatch-listener] peer %s tts_track.halt() raised: %s",
                peer.peer_id, e,
            )
    else:
        logger.debug("[dispatch-listener] peer %s unknown type %r", peer.peer_id, msg_type)


__all__ = ["attach", "bind_if_pending"]
