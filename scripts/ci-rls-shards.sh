#!/bin/bash
# Shared macOS PostgreSQL startup options and guarded offline cluster cloning.
set -euo pipefail
# Base port of the primary disposable cluster; shards use base+1.. . CI keeps
# 25432 (never 5432 or 55432); the local harness passes its own base so a local run can
# never take a port a CI job on the same Mac needs.
PORT_BASE="${RLS_PORT_BASE:-25432}"
case "$PORT_BASE" in ''|0*|*[!0-9]*) echo 'RLS_PORT_BASE must be numeric' >&2; exit 2;; esac
[ "${#PORT_BASE}" -le 5 ] && [ "$PORT_BASE" -ge 1024 ] && [ "$PORT_BASE" -le 60000 ] || { echo 'RLS_PORT_BASE out of range' >&2; exit 2; }
RESERVED_PORTS=(5432 55432)
for reserved in "${RESERVED_PORTS[@]}"; do
    [ "$PORT_BASE" != "$reserved" ] || { echo 'RLS_PORT_BASE is reserved' >&2; exit 2; }
done
source "$(cd -- "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/ci-mac-runner-disk.sh"

# Keep auto-ANALYZE enabled but disable ordinary VACUUM to avoid the lock
# contention documented in CI shadow's disposable PostgreSQL start step.
PG_AUTOVAC="-c autovacuum_vacuum_threshold=2147483647 -c autovacuum_vacuum_scale_factor=100 -c autovacuum_vacuum_insert_threshold=-1"

check_count() {
    case "$1" in
        ''|0*|*[!0-9]*) die 'RLS_SHARDS must be a positive integer' ;;
    esac
    [ "${#1}" -le 5 ] && [ "$1" -le 40104 ] && [ "$((PORT_BASE+$1-1))" -le 65535 ] ||
        die 'RLS_SHARDS exceeds available port range'
    local reserved
    for reserved in "${RESERVED_PORTS[@]}"; do
        if [ "$reserved" -ge "$PORT_BASE" ] && [ "$reserved" -lt "$((PORT_BASE+$1))" ]; then
            die "shard port range includes reserved port $reserved"
        fi
    done
}

# macOS has no GNU timeout. Bash 3 job control gives the child its own
# process group. Never wait indefinitely after SIGKILL (e.g. kernel I/O wait).
bounded_command() (
    local seconds="$1" pid deadline
    shift
    set -m
    SECONDS=0
    "$@" &
    pid=$!
    # SECONDS ticks in whole seconds; round up to avoid firing early.
    deadline=$((seconds + 1))
    while kill -0 "$pid" 2>/dev/null; do
        if [ "$SECONDS" -ge "$deadline" ]; then
            kill -KILL -- "-$pid" 2>/dev/null || true
            deadline=$((SECONDS + 2))
            while kill -0 "$pid" 2>/dev/null; do
                [ "$SECONDS" -lt "$deadline" ] || return 124
                sleep 0.1
            done
            wait "$pid" 2>/dev/null || true
            return 124
        fi
        sleep 0.1
    done
    wait "$pid"
)

# PostgreSQL uses IPv4 loopback. A TCP handshake (no protocol data sent)
# detects a listener without relying on SO_REUSEADDR bind semantics.
port_free() {
    node - "$1" <<'NODE' || return 1
const net = require('node:net');
const socket = net.createConnection({port: Number(process.argv[2]), host: '127.0.0.1', family: 4});
socket.setTimeout(3000);
socket.once('connect', () => { process.exitCode = 1; socket.destroy(); });
socket.once('timeout', () => { process.exitCode = 1; socket.destroy(); });
socket.once('error', error => { process.exitCode = error.code === 'ECONNREFUSED' ? 0 : 1; });
NODE
    if command -v lsof >/dev/null 2>&1; then
        local rc=0
        bounded_command 5 lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1 || rc=$?
        [ "$rc" -eq 1 ] || return 1
    fi
}

# macOS sockaddr_un.sun_path holds 103 bytes plus the terminating NUL.
check_socket_path() {
    local LC_ALL=C
    local path="$1/.s.PGSQL.$2"
    [ "${#path}" -le 103 ] || die "PostgreSQL socket path exceeds 103 bytes: $path"
}

check_socket_paths() {
    local n="$1" k sock="$TEMP_ROOT/condola-pg16-sock"
    check_socket_path "$sock" "$PORT_BASE"
    for ((k=1; k<n; k++)); do
        check_socket_path "$sock-s$k" "$((PORT_BASE+k))"
    done
}

verify_cluster() {
    local data="$1" port="$2" actual
    # Use explicit connection parameters and compare the physical datadir.
    actual="$(PGCONNECT_TIMEOUT=10 env -u PGHOST -u PGHOSTADDR -u PGPORT -u PGSERVICE -u PGSERVICEFILE \
        -u PGOPTIONS -u PGDATABASE -u PGUSER -u PGPASSWORD psql -X -h 127.0.0.1 -p "$port" -U condola -d postgres -v ON_ERROR_STOP=1 -tAc 'SHOW data_directory' 2>/dev/null)" ||
        die "PostgreSQL port $port not accepting connections"
    [ "$actual" = "$data" ] || die "PostgreSQL port $port belongs to another datadir"
}

start_cluster() {
    local data="$1" sock="$2" port="$3"
    check_socket_path "$sock" "$port"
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
    check_socket_paths "$n"
    data="$TEMP_ROOT/condola-pg16-data"
    sock="$TEMP_ROOT/condola-pg16-sock"
    guard_pg_path "$data"
    guard_pg_path "$sock"
    [ -d "$data" ] && [ -d "$sock" ] || die 'primary cluster missing'
    # Only the synthetic CI URL is permitted; no credentials are logged.
    [ "${DATABASE_URL:-}" = "postgres://condola:condola@127.0.0.1:${PORT_BASE}/condola" ] ||
        die 'expected the primary disposable DATABASE_URL'
    pg_ctl -D "$data" -t 60 status >/dev/null || die 'primary cluster is not running'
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
        matches_postmaster "$data" || die 'primary postmaster identity could not be confirmed'
        pg_ctl -D "$data" -w -t 60 -m fast stop
        [ ! -e "$data/postmaster.pid" ] || die 'primary did not stop cleanly'
        for ((k=1; k<n; k++)); do
            # A failed clone copy may leave a partial directory. Remove only
            # this freshly allocated guarded destination before ordinary copy.
            if ! cp -c -R -p "$data" "$data-s$k"; then
                guard_pg_path "$data-s$k"
                rm -rf -- "$data-s$k"
                cp -R -p "$data" "$data-s$k"
            fi
            rm -f -- "$data-s$k/postmaster.opts" "$data-s$k/ci-postgres.log"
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

shard_main() {
    case "${1:-}" in
        clone) [ "$#" -eq 2 ] || die 'usage: ci-rls-shards.sh clone N'; clone_clusters "$2" ;;
        stop) [ "$#" -eq 1 ] || die 'usage: ci-rls-shards.sh stop'; init_roots; cleanup_pg shards ;;
        *) die 'usage: ci-rls-shards.sh {clone N|stop}' ;;
    esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then shard_main "$@"; fi
