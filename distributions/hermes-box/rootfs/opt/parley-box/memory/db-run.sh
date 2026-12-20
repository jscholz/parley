#!/bin/sh
# PostgreSQL for the memory server, in the foreground under s6 (as hermes).
# First start: initdb + the hindsight database. Every start: postgres with a
# small, fixed memory budget on loopback only. Environment from memory/env.sh.
set -eu
: "${PGDATA:?}" "${PGBIN:?}" "${PARLEY_MEMORY_DIR:?}" "${PARLEY_MEMORY_DB_PORT:?}"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
    echo "[memory-db] first start: creating the database in $PGDATA"
    install -d -m 700 "$PGDATA"
    pwfile="$PARLEY_MEMORY_DIR/db-password"
    "$PGBIN/initdb" -D "$PGDATA" -U hindsight --pwfile="$pwfile" --auth=scram-sha-256 \
        -E UTF8 --no-locale --text-search-config=english >/dev/null
    echo "CREATE DATABASE hindsight;" | "$PGBIN/postgres" --single -D "$PGDATA" -j postgres >/dev/null
fi
want="$("$PGBIN/postgres" --version | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p')"
have="$(cat "$PGDATA/PG_VERSION")"
if [ "$want" != "$have" ]; then
    echo "[memory-db] $PGDATA was made by PostgreSQL $have, this image has $want — refusing to start (see distributions/hermes-box/README.md, Memory > Upgrades)"
    exec sleep infinity
fi

exec "$PGBIN/postgres" -D "$PGDATA" \
    -c listen_addresses=127.0.0.1 -c port="$PARLEY_MEMORY_DB_PORT" -c unix_socket_directories= \
    -c shared_buffers="${PARLEY_MEMORY_DB_SHARED_BUFFERS:-128MB}" \
    -c effective_cache_size=512MB -c work_mem=8MB -c maintenance_work_mem=128MB \
    -c max_connections=40 -c max_parallel_workers_per_gather=1 -c dynamic_shared_memory_type=mmap \
    -c max_wal_size=512MB -c min_wal_size=80MB \
    -c log_destination=stderr -c logging_collector=off -c log_min_messages=warning -c log_line_prefix='[memory-db] '
