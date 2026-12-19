#!/bin/bash
# Integrator harness; no installs and no existing DB or temp tree is reused.
# Example: RUNNER_TEMP="$(mktemp -d /tmp/condola-rls.XXXXXX)" RLS_SHARDS=3 PG_BIN=/path/to/pg17/bin bash scripts/ci-rls-shards-local.sh
set -euo pipefail
# Local runs use their own ports (default 45432..) so they never collide with a
# CI job's disposable cluster on 25432 on this same Mac.
export RLS_PORT_BASE="${RLS_PORT_BASE:-45432}"
export LC_ALL="${LC_ALL:-C}"
cd -- "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/ci-rls-shards.sh

[ -n "${RUNNER_TEMP:-}" ] && [ -d "$RUNNER_TEMP" ] && [ ! -L "$RUNNER_TEMP" ] ||
    die 'RUNNER_TEMP must be an empty non-symlink directory under system temp'
# Use physical OS temp roots, not a caller-controlled TMPDIR.
RUNNER_TEMP="$(resolve_path "$RUNNER_TEMP")"
export RUNNER_TEMP
unset GITHUB_WORKSPACE GITHUB_ENV
# Avoid libpq connection overrides inherited from the interactive shell.
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD
init_roots
system_tmp="$(resolve_path /tmp)"
darwin_tmp="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
if [ -n "$darwin_tmp" ] && [ -d "$darwin_tmp" ]; then
    darwin_tmp="$(resolve_path "$darwin_tmp")"
else
    darwin_tmp=
fi
if ! within "$TEMP_ROOT" "$system_tmp" && ! within "$TEMP_ROOT" "$darwin_tmp"; then
    die 'RUNNER_TEMP must be strictly inside system temp'
fi
[ -z "$(find "$TEMP_ROOT" -mindepth 1 -maxdepth 1 -print)" ] || die 'RUNNER_TEMP must be empty'
# db:reset sources .env.local if present, which could override DATABASE_URL.
[ ! -e .env.local ] && [ ! -L .env.local ] || die 'Refusing .env.local: use a checkout without DB overrides'

RLS_SHARDS="${RLS_SHARDS:-3}"
check_count "$RLS_SHARDS"
check_socket_paths "$RLS_SHARDS"
export RLS_SHARDS CONDOLA_RLS_DISPOSABLE=YES DEMO_MODE=true
if [ -n "${PG_BIN:-}" ]; then export PATH="$PG_BIN:$PATH"; fi
for tool in initdb pg_ctl psql; do
    pg_out="$("$tool" --version)" || die "PostgreSQL 17 required on PATH (or PG_BIN): $tool --version failed"
    version="$(printf '%s' "$pg_out" | grep -oE '[0-9]+(\.[0-9]+)+' | head -1 || true)"
    [ "${version%%.*}" = "17" ] || die "PostgreSQL 17 required on PATH (or PG_BIN): $tool reported $pg_out"
done
for ((k=0; k<RLS_SHARDS; k++)); do
    port_free "$((RLS_PORT_BASE+k))" || die "Port $((RLS_PORT_BASE+k)) is occupied"
done

runner_pid=
cleanup_local() {
    local rc=$?
    trap - EXIT
    trap '' INT TERM
    if [ -n "$runner_pid" ]; then
        kill -TERM "$runner_pid" 2>/dev/null || true
        wait "$runner_pid" || true
    fi
    # Run in a subprocess so a guard refusal cannot skip the exit status.
    bash scripts/ci-mac-runner-disk.sh stop-all || rc=1
    exit "$rc"
}
trap cleanup_local EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PGDATA="$TEMP_ROOT/condola-pg16-data"
PGSOCK="$TEMP_ROOT/condola-pg16-sock"
guard_pg_path "$PGDATA"
guard_pg_path "$PGSOCK"
mkdir "$PGSOCK"
initdb -D "$PGDATA" -U condola --auth=trust --encoding=UTF8 --no-locale >/dev/null
start_cluster "$PGDATA" "$PGSOCK" "$RLS_PORT_BASE"
psql -X -h 127.0.0.1 -p "$RLS_PORT_BASE" -U condola -d postgres -v ON_ERROR_STOP=1 \
    -c "ALTER ROLE condola WITH PASSWORD 'condola';" \
    -c 'CREATE DATABASE condola OWNER condola;' >/dev/null
export DATABASE_URL="postgres://condola:condola@127.0.0.1:${RLS_PORT_BASE}/condola"
# Match the workflow's per-run synthetic material without reading real keys.
for name in ID_DOC_ENCRYPTION_KEY ID_DOC_HMAC_KEY ID_DOC_SIGNING_SECRET; do
    export "$name=$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
done
psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/stub/supabase_stub.sql
for migration in supabase/migrations/*.sql; do
    psql -X "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$migration"
done
npm run db:reset
# GH-style environment file is confined to the verified empty temp root.
export GITHUB_ENV="$TEMP_ROOT/rls-shards.env"
(umask 077; : > "$GITHUB_ENV")
bash scripts/ci-rls-shards.sh clone "$RLS_SHARDS"
# Only fixed variable names and the helper's synthetic CI URLs are emitted.
while IFS= read -r assignment; do export "$assignment"; done < "$GITHUB_ENV"
rm -f -- "$GITHUB_ENV"
unset GITHUB_ENV
# Run the same node entrypoint as npm run test:rls:shards, with npm's bin PATH.
# Keeping its PID allows EXIT to cancel the runner before stopping PostgreSQL.
export PATH="$(pwd -P)/node_modules/.bin:$PATH"
node scripts/rls-shards.mjs &
runner_pid=$!
rc=0
wait "$runner_pid" || rc=$?
runner_pid=
exit "$rc"
