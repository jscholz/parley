#!/bin/sh
# Shared by the Parley services: the token Hermes and the proxy agree on, and
# where things listen inside the container. Sourced, not executed.
HOME_DIR="${HERMES_HOME:-/opt/data}"
PARLEY_PLATFORM_TOKEN="$(sed -n 's/^PARLEY_PLATFORM_TOKEN=//p' "$HOME_DIR/.env" | tail -1)"
export PARLEY_PLATFORM_TOKEN
export PARLEY_PLATFORM_URL="${PARLEY_PLATFORM_URL:-http://127.0.0.1:8645}"
export PARLEY_HOME="${PARLEY_HOME:-$HOME_DIR/parley}"
export PARLEY_ENV_FILE="$PARLEY_HOME/parley.env"
export HOST="${PARLEY_BOX_HOST:-127.0.0.1}"
export PORT="${PARLEY_BOX_PORT:-3001}"
export HOME="$HOME_DIR"
