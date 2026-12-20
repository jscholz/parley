#!/bin/sh
# Shared by the Parley services: the token Hermes and the proxy agree on, and
# where things listen inside the container. Sourced, not executed.
HOME_DIR="${HERMES_HOME:-/opt/data}"
PARLEY_PLATFORM_TOKEN="$(sed -n 's/^PARLEY_PLATFORM_TOKEN=//p' "$HOME_DIR/.env" | tail -1)"
export PARLEY_PLATFORM_TOKEN
for key in VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT; do
    value="$(sed -n "s/^$key=//p" "$HOME_DIR/.env" | tail -1)"
    [ -n "$value" ] && export "$key=$value"
done
# Ports (box.env can move every one, so two boxes can share a host): the
# Parley plugin's adapter inside Hermes, and the audio bridge.
export PARLEY_PLATFORM_PORT="${PARLEY_PLATFORM_PORT:-8645}"
export PARLEY_PLATFORM_URL="${PARLEY_PLATFORM_URL:-http://127.0.0.1:${PARLEY_PLATFORM_PORT}}"
export PARLEY_AUDIO_PORT="${PARLEY_AUDIO_PORT:-8643}"
export PARLEY_AUDIO_BRIDGE_URL="${PARLEY_AUDIO_BRIDGE_URL:-http://127.0.0.1:${PARLEY_AUDIO_PORT}}"
export PARLEY_HOME="${PARLEY_HOME:-$HOME_DIR/parley}"
export PARLEY_ENV_FILE="$PARLEY_HOME/parley.env"
# Settings saved from the browser (a speech key from the setup wizard) live in
# the proxy's env file. Load them for every Parley service; a value set on the
# container itself wins.
if [ -f "$PARLEY_ENV_FILE" ]; then
    chmod 600 "$PARLEY_ENV_FILE" 2>/dev/null || true
    while IFS= read -r line; do
        case "$line" in
            [A-Z]*=*) key="${line%%=*}"
                case "$key" in *[!A-Z0-9_]*) continue ;; esac
                eval "[ -n \"\${$key:-}\" ]" || export "$key=${line#*=}" ;;
        esac
    done < "$PARLEY_ENV_FILE"
fi
export HOST="${PARLEY_BOX_HOST:-127.0.0.1}"
export PORT="${PARLEY_BOX_PORT:-3001}"
export HOME="$HOME_DIR"
# Lets the proxy restart the audio bridge after a speech key changes in Settings.
export PARLEY_AUDIO_RESTART_CMD="${PARLEY_AUDIO_RESTART_CMD:-/command/s6-svc -r /run/service/parley-audio}"
