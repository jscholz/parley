#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
unset PYTHONPATH
route=socket
if [[ ${1:-} == --route ]]; then
    route=${2:-}
    case "$route" in
        socket|webrtc-call|webrtc-meeting|webrtc-call-cancelled) shift 2 ;;
        *) echo "Expected socket, webrtc-call, webrtc-meeting or webrtc-call-cancelled" >&2; exit 2 ;;
    esac
fi
# Override these defaults for a separate Sage checkout or benchmark assets.
export SAGE_ROOT="${SAGE_ROOT:-$HOME/code/sage-realtime}"
export UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/uv}"
export SAGE_BENCH_TTS_COMMAND="uvx --offline --from piper-tts piper"
if [[ ! -w $UV_CACHE_DIR ]]; then
    for piper in "$UV_CACHE_DIR"/archive-v0/*/bin/piper; do
        if [[ -x $piper ]]; then export SAGE_BENCH_TTS_COMMAND="$piper"; break; fi
    done
fi
export SAGE_BENCH_TTS_VOICE="${SAGE_BENCH_TTS_VOICE:-$HOME/voices/en_US-amy-medium.onnx}"
export BENCH_IR="${BENCH_IR-$HOME/bench/iphone-echo-path.npy}"
if (($# == 0)); then
    case "$route" in
        webrtc-call) set -- echo_only double_talk_barge call_always ;;
        # A phone that cancels its own echo (input.echo cancelled, server warm-up).
        webrtc-call-cancelled) set -- audio-bridge/bench/scenarios/converging_decorrelated.json converging late_barge \
            audio-bridge/bench/scenarios/converging_restart.json audio-bridge/bench/scenarios/call_always_decorrelated.json ;;
        webrtc-meeting) set -- echo_only double_talk_barge meeting_handover followup_attention ;;
        socket) set -- echo_only double_talk_barge meeting_handover followup_attention call_always ;;
    esac
fi
status=0
echo "Scenario | Expectations | False cuts | Barges | Played/generated (s) | Answer to speech (s) | Decisions (s)"
for scenario; do
    "${BENCH_PYTHON:-python3}" -B - "$scenario" "$route" <<'PYTHON' || status=1
import asyncio
import os
import sys

sys.path.extend(["audio-bridge", os.environ["SAGE_ROOT"], os.getenv("BENCH_DEPS", "/tmp/parley-bench/deps")])
from bench.parley_transport import main

raise SystemExit(asyncio.run(main(*sys.argv[1:])))
PYTHON
done
exit "$status"
