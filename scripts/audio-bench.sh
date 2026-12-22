#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
umask 077
export PYTHONPATH="$PWD/audio-bridge:/home/jredacted/code/sage-realtime:/tmp/parley-bench/deps"
export UV_CACHE_DIR=/home/jredacted/redacted/.uv-cache
export SAGE_BENCH_TTS_COMMAND="uvx --offline --from piper-tts piper"
if [[ ! -w $UV_CACHE_DIR ]]; then
    for piper in "$UV_CACHE_DIR"/archive-v0/*/bin/piper; do
        if [[ -x $piper ]]; then export SAGE_BENCH_TTS_COMMAND="$piper"; break; fi
    done
fi
export SAGE_BENCH_TTS_VOICE=/home/jredacted/redacted/media/voices/en_US-amy-medium.onnx
export BENCH_IR=/home/jredacted/redacted/cases/echo-iphone-meeting/iphone-echo-path.npy
if (($# == 0)); then set -- echo_only double_talk_barge meeting_handover followup_attention call_always; fi
status=0
echo "Scenario | Expectations | False cuts | Barges | Played/generated (s) | Answer to speech (s) | Decisions (s)"
for scenario; do
    /tmp/parley-worktrees/vp-venv-pinned/bin/python audio-bridge/bench/parley_transport.py "$scenario" || status=1
done
exit "$status"
