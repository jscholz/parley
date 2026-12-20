#!/bin/bash
set -eu
. /opt/parley/settings.sh
# Exit if either service dies so Compose restarts the pair.
./service.sh proxy &
proxy=$!
./service.sh audio &
audio=$!
trap 'kill "$proxy" "$audio" 2>/dev/null || true; wait' EXIT
trap 'exit 0' TERM INT
wait -n
exit 1
