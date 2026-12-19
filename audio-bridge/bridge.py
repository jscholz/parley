"""
Parley audio bridge — standalone aiohttp service.

This is the reference Python/aiortc implementation of the parley
audio bridge contract (see ``docs/PARLEY_AUDIO_PROTOCOL.md`` in this
repo for the wire format). It owns:

  - WebRTC peer connection lifecycle (offer / answer / ICE / close)
  - Opus → 16 kHz PCM resampling
  - STT provider stream (Deepgram nova-3 default)
  - DataChannel events (transcripts, future control messages)
  - (Talk mode) TTS provider PCM → outbound RTP track

The bridge does NOT talk to the agent backend directly. All parley
→ agent traffic flows through the parley proxy, which is the sole
gateway. The bridge POSTs utterances to
``<PARLEY_PROXY_URL>/api/<backend>/responses`` (the active backend is
configured on the proxy) and streams the SSE reply back over the data
channel as transcript envelopes.

Environment variables:

    PARLEY_AUDIO_HOST   bind host (default 127.0.0.1)
    PARLEY_AUDIO_PORT   bind port (default 8643)
    PARLEY_PROXY_URL    parley proxy base URL (default http://127.0.0.1:3001)
    PARLEY_BACKEND      active backend slug for the proxy responses
                          endpoint (default ``hermes``). The bridge POSTs
                          utterances to ``<proxy>/api/<be>/responses``;
                          ``<be>`` is this value. Set to whatever slug
                          the proxy is wired to dispatch.
    PARLEY_AUDIO_LOG_FILE  optional path to a log file. Falls back to
                          ``/tmp/parley-audio.log`` if the bridge is
                          launched under systemd (so logs are still
                          tailable when journald isn't capturing this
                          unit for whatever reason). Set to empty
                          string to disable file logging.
    DEEPGRAM_API_KEY      required for the default deepgram STT provider
    PARLEY_AUDIO_STT_PROVIDER / PARLEY_AUDIO_TTS_PROVIDER
                          select another speech provider (config.py
                          ``voice_config_from_env``; keys per provider in
                          providers/, catalogue at GET /v1/providers)
"""

from __future__ import annotations

import logging
import os
from parley_env import env_get
import sys

from aiohttp import web

from config import voice_config_from_env
from signaling import register_routes


def main() -> None:
    level = env_get("PARLEY_AUDIO_LOG_LEVEL", "INFO").upper()
    fmt = "%(asctime)s %(levelname)s %(name)s: %(message)s"
    handlers: list[logging.Handler] = [logging.StreamHandler(sys.stderr)]

    # File handler — defaults to /tmp/parley-audio.log so logs are
    # tailable even when user-level journald isn't capturing this unit.
    # `tail -f` works regardless of journald state.
    log_file = env_get("PARLEY_AUDIO_LOG_FILE", "/tmp/parley-audio.log")
    if log_file:
        try:
            handlers.append(logging.FileHandler(log_file))
        except Exception as e:
            print(f"[bridge] couldn't open {log_file}: {e}", file=sys.stderr)

    logging.basicConfig(level=level, format=fmt, handlers=handlers, force=True)

    host = env_get("PARLEY_AUDIO_HOST", "127.0.0.1")
    port = int(env_get("PARLEY_AUDIO_PORT", "8643"))
    proxy_url = env_get("PARLEY_PROXY_URL", "http://127.0.0.1:3001")
    backend = env_get("PARLEY_BACKEND", "hermes")

    # Deepgram unless PARLEY_AUDIO_{STT,TTS}_PROVIDER says otherwise
    # (config.voice_config_from_env lists the variables). The smoke rig
    # uses the same switch to select the noop/fixture providers.
    voice_config = voice_config_from_env()

    # aiohttp's default body limit is 1MB. /v1/transcribe receives raw
    # webm blobs from the PWA via the parley proxy (a 3-minute memo is
    # ~6MB), and /v1/transcribe-diarized receives a WHOLE MEETING's
    # stitched mono AAC from the capture pipeline — ~22MB/hour, so a
    # 3-hour meeting is ~65MB. The old 25MB cap silently rejected the
    # diarize pass for any long meeting (capture audit 2026-07-09 #5:
    # 413 before the handler ran, silent fallback to the plain
    # transcript — short test recordings hid it). 256MB gives 10+ hours
    # of headroom; this is a loopback single-user service, not an
    # internet edge.
    app = web.Application(client_max_size=256 * 1024 * 1024)
    register_routes(app, voice_config=voice_config, proxy_url=proxy_url, backend=backend)

    logging.getLogger(__name__).info(
        "starting parley audio bridge host=%s port=%d proxy=%s backend=%s",
        host, port, proxy_url, backend,
    )
    web.run_app(app, host=host, port=port, access_log=None)


if __name__ == "__main__":
    main()
