#!/bin/sh
set -eu
cd /opt/parley
export PARLEY_AUDIO_PORT="${PARLEY_AUDIO_PORT:-8643}"
export PARLEY_AUDIO_BRIDGE_URL="${PARLEY_AUDIO_BRIDGE_URL:-http://127.0.0.1:$PARLEY_AUDIO_PORT}"
case "$1" in
    proxy) exec node --disable-warning=ExperimentalWarning server.ts ;;
    audio)
        export PARLEY_AUDIO_HOST=127.0.0.1
        export PARLEY_PROXY_URL="http://127.0.0.1:${PORT:-3001}"
        cd audio-bridge
        exec .venv/bin/python bridge.py ;;
    *) exit 2 ;;
esac
