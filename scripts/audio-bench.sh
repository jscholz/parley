#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
unset PYTHONPATH
route=socket
if [[ ${1:-} == --route ]]; then
    route=${2:-}
    case "$route" in
        socket|webrtc-call|webrtc-meeting) shift 2 ;;
        *) echo "Expected socket, webrtc-call or webrtc-meeting" >&2; exit 2 ;;
    esac
fi
export UV_CACHE_DIR=/home/jredacted/redacted/.uv-cache
export SAGE_BENCH_TTS_COMMAND="uvx --offline --from piper-tts piper"
if [[ ! -w $UV_CACHE_DIR ]]; then
    for piper in "$UV_CACHE_DIR"/archive-v0/*/bin/piper; do
        if [[ -x $piper ]]; then export SAGE_BENCH_TTS_COMMAND="$piper"; break; fi
    done
fi
export SAGE_BENCH_TTS_VOICE=/home/jredacted/redacted/media/voices/en_US-amy-medium.onnx
export BENCH_IR="${BENCH_IR-/home/jredacted/redacted/cases/echo-iphone-meeting/iphone-echo-path.npy}"
if (($# == 0)); then
    case "$route" in
        webrtc-call) set -- echo_only double_talk_barge call_always ;;
        webrtc-meeting) set -- echo_only double_talk_barge meeting_handover followup_attention ;;
        socket) set -- echo_only double_talk_barge meeting_handover followup_attention call_always ;;
    esac
fi
status=0
echo "Scenario | Expectations | False cuts | Barges | Played/generated (s) | Answer to speech (s) | Decisions (s)"
for scenario; do
    /tmp/parley-worktrees/vp-venv-pinned/bin/python -B - "$scenario" "$route" <<'PYTHON' || status=1
import asyncio
import sys

sys.path.extend(["audio-bridge", "/home/jredacted/code/sage-realtime", "/tmp/parley-bench/deps"])
from bench.parley_transport import main

raise SystemExit(asyncio.run(main(*sys.argv[1:])))
PYTHON
done
exit "$status"
