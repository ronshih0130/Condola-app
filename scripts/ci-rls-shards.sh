#!/bin/bash
# Shared macOS PostgreSQL startup options and guarded offline cluster cloning.
set -euo pipefail
# Base port of the primary disposable cluster; shards use base+1.. . CI keeps
# 25432 (never 5432); the local harness passes its own base so a local run can
# never take a port a CI job on the same Mac needs.
PORT_BASE="${RLS_PORT_BASE:-25432}"
case "$PORT_BASE" in ''|*[!0-9]*) echo 'RLS_PORT_BASE must be numeric' >&2; exit 2;; esac
[ "$PORT_BASE" -ge 1024 ] && [ "$PORT_BASE" -le 60000 ] && [ "$PORT_BASE" != 5432 ] || { echo 'RLS_PORT_BASE out of range' >&2; exit 2; }
source "$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/ci-mac-runner-disk.sh"

# Keep auto-ANALYZE enabled but disable ordinary VACUUM to avoid the lock
# contention documented in CI shadow's disposable PostgreSQL start step.
PG_AUTOVAC="-c autovacuum_vacuum_threshold=2147483647 -c autovacuum_vacuum_scale_factor=100 -c autovacuum_vacuum_insert_threshold=-1"

check_count() {
    case "$1" in
        ''|0*|*[!0-9]*) die 'RLS_SHARDS must be a positive integer' ;;
    esac
    [ "${#1}" -le 5 ] && [ "$1" -le 40104 ] || die 'RLS_SHARDS exceeds available port range'
}

# Bind a temporary exclusive wildcard TCP listener to detect other occupants,
# including non-PostgreSQL listeners. Never connect to or stop an unknown DB.
port_free() {
    node - "$1" <<'NODE'
const net = require('node:net');
const port = Number(process.argv[2]);
const server = net.createServer();
server.once('error', () => { process.exitCode = 1; });
server.listen({port, host: '::', exclusive: true}, () => server.close());
NODE
}

verify_cluster() {
    local data="$1" port="$2" actual
    # Use explicit connection parameters and compare the physical datadir.
    actual="$(PGCONNECT_TIMEOUT=5 psql -X -h 127.0.0.1 -p "$port" -U condola -d postgres -v ON_ERROR_STOP=1 -tAc 'SHOW data_directory' 2>/dev/null)" ||
        die "PostgreSQL port $port not accepting connections"
    [ "$actual" = "$data" ] || die "PostgreSQL port $port belongs to another datadir"
}

start_cluster() {
    local data="$1" sock="$2" port="$3"
    # postgres refuses to start ("postmaster became multithreaded") without a
    # valid locale; the runner sets one, an interactive shell may not.
    export LC_ALL="${LC_ALL:-C}"
    # pg_ctl -o is interpreted by a shell; quote the socket path safely.
    local quoted_sock
    quoted_sock="$(printf '%s' "$sock" | sed "s/'/'\\\\''/g")"
    pg_ctl -D "$data" -w -t 60 -l "$data/ci-postgres.log" \
        -o "-p $port -k '$quoted_sock' -c listen_addresses=127.0.0.1 $PG_AUTOVAC" start || {
        # Show why (port in use, locale, bad option) before the cleanup removes the datadir.
        tail -n 20 "$data/ci-postgres.log" >&2 2>/dev/null || true
        die "could not start the disposable cluster on port $port"
    }
    verify_cluster "$data" "$port"
}

clone_clusters() {
    local n="$1" data sock k port
    check_count "$n"
    init_roots
    [ -d "$TEMP_ROOT" ] || die 'RUNNER_TEMP must be an existing directory'
    data="$TEMP_ROOT/condola-pg16-data"
    sock="$TEMP_ROOT/condola-pg16-sock"
    guard_pg_path "$data"
    guard_pg_path "$sock"
    [ -d "$data" ] && [ -d "$sock" ] || die 'primary cluster missing'
    # Only the synthetic CI URL is permitted; no credentials are logged.
    [ "${DATABASE_URL:-}" = "postgres://condola:condola@127.0.0.1:${PORT_BASE}/condola" ] ||
        die 'expected the primary disposable DATABASE_URL'
    pg_ctl -D "$data" status >/dev/null || die 'primary cluster is not running'
    verify_cluster "$data" "$PORT_BASE"
    for ((k=1; k<n; k++)); do
        port=$((PORT_BASE+k))
        guard_pg_path "$data-s$k"
        guard_pg_path "$sock-s$k"
        [ ! -e "$data-s$k" ] && [ ! -e "$sock-s$k" ] ||
            die "shard $k already exists; clean up before cloning"
        port_free "$port" || die "PostgreSQL shard port $port is occupied"
    done

    if [ "$n" -gt 1 ]; then
        pg_ctl -D "$data" -w -t 60 -m fast stop
        [ ! -e "$data/postmaster.pid" ] || die 'primary did not stop cleanly'
        for ((k=1; k<n; k++)); do
            # A failed clone copy may leave a partial directory. Remove only
            # this freshly allocated guarded destination before ordinary copy.
            if ! cp -c -R "$data" "$data-s$k"; then
                guard_pg_path "$data-s$k"
                rm -rf -- "$data-s$k"
                cp -R "$data" "$data-s$k"
            fi
            mkdir "$sock-s$k"
        done
        start_cluster "$data" "$sock" "$PORT_BASE"
        for ((k=1; k<n; k++)); do
            start_cluster "$data-s$k" "$sock-s$k" "$((PORT_BASE+k))"
        done
    fi
    if [ -n "${GITHUB_ENV:-}" ]; then
        {
            printf 'RLS_SHARDS=%s\nDATABASE_URL_SHARD_0=%s\n' "$n" "$DATABASE_URL"
            for ((k=1; k<n; k++)); do
                printf 'DATABASE_URL_SHARD_%s=postgres://condola:condola@127.0.0.1:%s/condola\n' "$k" "$((PORT_BASE+k))"
            done
        } >> "$GITHUB_ENV"
    fi
}

if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi
case "${1:-}" in
    clone) [ "$#" -eq 2 ] || die 'usage: ci-rls-shards.sh clone N'; clone_clusters "$2" ;;
    stop) [ "$#" -eq 1 ] || die 'usage: ci-rls-shards.sh stop'; init_roots; cleanup_pg shards ;;
    *) die 'usage: ci-rls-shards.sh {clone N|stop}' ;;
esac
