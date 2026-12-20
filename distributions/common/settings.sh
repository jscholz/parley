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
