#!/bin/sh
# Which user the box runs as, and making its files belong to that user.
#
# By default the box's services run as the image's own user, hermes (10000:10000).
# HERMES_UID / HERMES_GID in box.env (Hermes' own setting; PUID / PGID are its aliases)
# make them run as another user instead, normally the person who owns the machine
# account the box lives in, so that folders shared with the box and the box's data
# are simply that person's files on the host. Hermes' start-up renames its user to
# those ids; this script, run before it (entrypoint.sh), does the two things Hermes
# leaves open:
#
#   * refuses ids the box must not run as (anything but a number from 1 to 65534,
#     so never 0) instead of quietly starting as 10000, and
#   * when the data folder was last used by a box running as someone else, gives
#     that user's files (owner AND group, and only theirs) to the new user, once.
#     $HERMES_HOME/.parley-box-owner records who the data belongs to ("uid:gid";
#     absent = the image's user), so every later start does nothing.
#
#   owner.sh plan     print the decision (want=, have=, action=none|migrate); changes nothing
#   owner.sh apply    act on it (root only); exit 64 = refused, nothing may start
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

HOME_DIR="${HERMES_HOME:-/opt/data}"
BUILD_OWNER_FILE="${PARLEY_BOX_BUILD_OWNER_FILE:-/etc/parley-box/build-owner}"
# What the image itself hands to the box's user (Dockerfile: COPY --chown=hermes:hermes).
APP_TREES="${PARLEY_BOX_APP_TREES-/opt/parley/backends /opt/parley/skills}"
MARKER="$HOME_DIR/.parley-box-owner"

say() { echo "[parley-box] $*"; }
valid_id() {
    case "$1" in ''|0*|*[!0-9]*) return 1 ;; esac
    [ "${#1}" -le 5 ] && [ "$1" -le 65534 ]
}
refuse() {
    echo "[parley-box] REFUSED: $1" >&2
    echo "[parley-box] Set HERMES_UID / HERMES_GID in box.env to your own \`id -u\` / \`id -g\` (numbers from 1 to 65534, never 0), or remove them to run as the image's user ($BUILD). Nothing was started." >&2
    exit 64
}

BUILD="$(head -c 32 "$BUILD_OWNER_FILE" 2>/dev/null | tr -d '[:space:]')" || BUILD=""
build_uid="${BUILD%%:*}"
build_gid="${BUILD#*:}"
if ! valid_id "$build_uid" || ! valid_id "$build_gid"; then
    echo "[parley-box] REFUSED: $BUILD_OWNER_FILE does not name the image's user (uid:gid)" >&2
    exit 64
fi

# The same precedence Hermes' own start-up uses.
ask_uid="${HERMES_UID:-${PUID:-}}"
ask_gid="${HERMES_GID:-${PGID:-}}"
if [ -n "$ask_uid" ] && ! valid_id "$ask_uid"; then refuse "user id '$ask_uid' is not one the box can run as."; fi
if [ -n "$ask_gid" ] && ! valid_id "$ask_gid"; then refuse "group id '$ask_gid' is not one the box can run as."; fi
want_uid="${ask_uid:-$build_uid}"
want_gid="${ask_gid:-$build_gid}"

# Who the data belongs to now: the record, else the image's user. Only a regular file is read.
have_uid="$build_uid"
have_gid="$build_gid"
if [ -f "$MARKER" ] && [ ! -L "$MARKER" ]; then
    rec="$(head -c 32 "$MARKER" 2>/dev/null | tr -d '[:space:]')" || rec=""
    if valid_id "${rec%%:*}" && valid_id "${rec#*:}" && [ "$rec" = "${rec%%:*}:${rec#*:}" ]; then
        have_uid="${rec%%:*}"
        have_gid="${rec#*:}"
    fi
fi

action=none
[ "$have_uid:$have_gid" = "$want_uid:$want_gid" ] || action=migrate

# reown DIR FROM_UID FROM_GID: files of that user or group under DIR (this filesystem only,
# symlinks never followed) go to the wanted ids. Prints one dot per file that was theirs.
reown() {
    find "$1" -xdev \( -user "$2" -o -group "$3" \) \
        -exec chown -h --from="$2" "$want_uid" {} + \
        -exec chown -h --from=":$3" ":$want_gid" {} + -printf .
}

case "${1:-}" in
plan)
    echo "want=$want_uid:$want_gid have=$have_uid:$have_gid action=$action"
    ;;
apply)
    if [ "$(id -u)" != 0 ]; then
        # Started with --user: Hermes' own start-up explains why that cannot work.
        exit 0
    fi
    if [ "$action" = migrate ] && [ -d "$HOME_DIR" ] && [ ! -L "$HOME_DIR" ]; then
        say "the data in $HOME_DIR belongs to $have_uid:$have_gid and the box now runs as $want_uid:$want_gid: giving that user's files to the new one (one time)"
        t0="$(date +%s)"
        if dots="$(reown "$HOME_DIR" "$have_uid" "$have_gid")"; then
            rm -f "$MARKER"
            if [ "$want_uid:$want_gid" != "$BUILD" ]; then
                { ( set -C; echo "$want_uid:$want_gid" > "$MARKER" ) && chown -h "$want_uid:$want_gid" "$MARKER"; } \
                    || say "WARNING: could not write $MARKER; the next start looks again"
            fi
            others="$(find "$HOME_DIR" -xdev ! -user "$want_uid" -printf . | wc -c)"
            say "done: ${#dots} files re-owned in $(( $(date +%s) - t0 )) s; $others files of other users left as they are"
        else
            say "WARNING: could not re-own everything under $HOME_DIR (rootless container, read-only files?); not recorded, the next start tries again"
        fi
    fi
    if [ "$want_uid:$want_gid" != "$BUILD" ]; then
        for tree in $APP_TREES; do
            [ -d "$tree" ] && [ ! -L "$tree" ] || continue
            reown "$tree" "$build_uid" "$build_gid" >/dev/null || say "WARNING: could not re-own $tree"
        done
    fi
    ;;
*)
    echo "usage: owner.sh plan|apply" >&2
    exit 2
    ;;
esac
