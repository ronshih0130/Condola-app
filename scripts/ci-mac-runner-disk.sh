#!/bin/bash
set -euo pipefail

die() {
    printf 'ci-mac-runner-disk: %s\n' "$*" >&2
    exit 1
}

usage() {
    printf 'Usage: %s {cleanup|stop-shards|stop-all|guard|prune}\n' "$0" >&2
    exit 2
}

# Resolve directories physically, and resolve other entries through their
# parents. Resolve symlinks explicitly, including dangling symlinks.
resolve_path() (
    local path="$1" parent leaf target hops=0
    case "$path" in
        /*) ;;
        *) path="$(pwd -P)/$path" ;;
    esac
    while :; do
        if [ -d "$path" ]; then
            cd -- "$path" && pwd -P
            return
        fi
        leaf="${path##*/}"
        parent="${path%/*}"
        parent="$(cd -- "${parent:-/}" && pwd -P)" || return 1
        path="${parent%/}/$leaf"
        if [ ! -L "$path" ]; then
            printf '%s\n' "$path"
            return
        fi
        hops=$((hops + 1))
        [ "$hops" -le 40 ] || return 1
        target="$(readlink "$path")" || return 1
        case "$target" in
            /*) path="$target" ;;
            *) path="${parent%/}/$target" ;;
        esac
    done
)

within() {
    [ -n "$2" ] || return 1
    case "$1" in
        "$2"/*) return 0 ;;
        *) return 1 ;;
    esac
}

validate_root() {
    local root="$1" remainder
    [ -n "$root" ] || return 0
    if [ "$root" = "$HOME_ROOT" ]; then
        die "refusing HOME as an allowed root: $root"
    fi
    case "$root" in
        /|/Users) die "refusing protected allowed root: $root" ;;
        /Users/*)
            remainder="${root#/Users/}"
            case "$remainder" in
                */*) ;;
                *) die "refusing user home directory as an allowed root: $root" ;;
            esac
            ;;
    esac
}

init_roots() {
    TEMP_ROOT=
    WORK_ROOT=
    HOME_ROOT=
    if [ -n "${HOME:-}" ]; then
        HOME_ROOT="$(resolve_path "$HOME")" || die 'cannot resolve HOME'
    fi
    if [ -n "${RUNNER_TEMP:-}" ]; then
        TEMP_ROOT="$(resolve_path "$RUNNER_TEMP")" ||
            die 'cannot resolve RUNNER_TEMP'
    fi
    case "${RUNNER_TEMP:-}" in
        */_temp)
            WORK_ROOT="$(resolve_path "$RUNNER_TEMP/..")" ||
                die 'cannot resolve runner _work directory'
            ;;
        *)
            if [ -n "${GITHUB_WORKSPACE:-}" ]; then
                WORK_ROOT="$(resolve_path "$GITHUB_WORKSPACE/../..")" ||
                    die 'cannot resolve runner _work directory'
            fi
            ;;
    esac
    validate_root "$TEMP_ROOT"
    validate_root "$WORK_ROOT"

    if [ -n "$WORK_ROOT" ]; then
        [ -d "$WORK_ROOT" ] ||
            die "refusing non-directory WORK_ROOT: $WORK_ROOT"
        case "$WORK_ROOT" in
            */_work) ;;
            *) die "refusing WORK_ROOT outside runner _work directory: $WORK_ROOT" ;;
        esac
    fi
}

guard_path() {
    local path remainder
    path="$(resolve_path "$1")" || die "cannot resolve path: $1"
    case "$path" in
        /|/Users|'~') die "refusing protected path: $path" ;;
        /Users/*)
            remainder="${path#/Users/}"
            case "$remainder" in
                */*) ;;
                *) die "refusing user home directory: $path" ;;
            esac
            ;;
    esac
    if [ -n "$HOME_ROOT" ] && [ "$path" = "$HOME_ROOT" ]; then
        die "refusing HOME directory: $path"
    fi
    # Neither allowed root may itself be a deletion target, even when
    # one allowed root is a descendant of the other.
    if [ "$path" = "$TEMP_ROOT" ] || [ "$path" = "$WORK_ROOT" ]; then
        die "refusing allowed root itself: $path"
    fi
    if ! within "$path" "$TEMP_ROOT" && ! within "$path" "$WORK_ROOT"; then
        if within "$path" "$HOME_ROOT"; then
            die "refusing path inside HOME outside allowed roots: $path"
        fi
        die "refusing path outside allowed roots: $path"
    fi
    printf '%s\n' "$path"
}

absolute_entry() {
    local path="$1" parent
    parent="$(cd -- "$(dirname "$path")" && pwd -P)" || return 1
    printf '%s/%s\n' "${parent%/}" "${path##*/}"
}

# Only signal a positive PID whose command identifies this physical cluster.
# pg_ctl itself does not check process identity when stopping a stale pid file.
matches_postmaster() {
    local entry="$1" pid="" command data actual
    [ -f "$entry/postmaster.pid" ] || return 1
    IFS= read -r pid < "$entry/postmaster.pid" || [ -n "$pid" ] || return 1
    [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
    command="$(ps -ww -o command= -p "$pid" 2>/dev/null)" || return 1
    [[ "$command" =~ ^([^[:space:]]*/)?(postgres|postmaster)[[:space:]] ]] || return 1
    [[ "$command" =~ [[:space:]]-D[[:space:]]+(.+)$ ]] || return 1
    # pg_ctl starts postgres with an absolute -D argument, followed by options.
    data="${BASH_REMATCH[1]%% -*}"
    case "$data" in /*) ;; *) return 1 ;; esac
    actual="$(cd -- "$data" 2>/dev/null && pwd -P)" || return 1
    [ "$actual" = "$(cd -- "$entry" && pwd -P)" ]
}

stop_postgres() {
    local ctl status
    matches_postmaster "$PGDATA" || return 0
    local candidates=()
    # Tests replace (never append to) the installed PostgreSQL candidates.
    if [ "${CI_DISK_TEST_PG_CTL_CANDIDATES+x}" = x ]; then
        IFS=: read -r -a candidates <<< "$CI_DISK_TEST_PG_CTL_CANDIDATES"
    else
        candidates=("${PG_BIN:+$PG_BIN/pg_ctl}" \
            /opt/homebrew/opt/postgresql@16/bin/pg_ctl \
            /usr/local/opt/postgresql@16/bin/pg_ctl \
            /Applications/Postgres.app/Contents/Versions/16/bin/pg_ctl \
            "$(command -v pg_ctl || true)")
    fi
    for ctl in "${candidates[@]+"${candidates[@]}"}"; do
        if [ -n "$ctl" ] && [ -x "$ctl" ]; then
            matches_postmaster "$PGDATA" || return 0
            PGCTLTIMEOUT=60 "$ctl" -D "$PGDATA" -m immediate stop || true
            [ -e "$PGDATA/postmaster.pid" ] || return 0
            status=0
            "$ctl" -D "$PGDATA" status || status=$?
            # Only pg_ctl's explicit no-server status confirms a stale PID.
            [ "$status" -ne 3 ] || return 0
            [ "$status" -ne 0 ] || break
        fi
    done
    # A live or unconfirmed postmaster must not have its data deleted.
    if [ -e "$PGDATA/postmaster.pid" ]; then
        printf 'ci-mac-runner-disk: could not stop PostgreSQL datadir: %s\n' "$PGDATA" >&2
        return 1
    fi
    return 0
}

prune_entry() {
    local entry="$1" resolved children
    resolved="$(guard_path "$entry")" || return 1
    if ! within "$resolved" "$ARTIFACTS"; then
        printf 'ci-mac-runner-disk: refusing prune path outside artifacts: %s\n' "$entry" >&2
        return 1
    fi
    case "$entry" in
        /*) ;;
        *) die "refusing non-absolute prune entry: $entry" ;;
    esac
    printf 'ci-mac-runner-disk: pruning old entry: %s\n' "$entry"
    if [ -d "$entry" ] && [ ! -L "$entry" ]; then
        # Preserve old directories containing newer entries.
        children="$(find "$entry" -mindepth 1 -maxdepth 1 -print)" || return 1
        [ -z "$children" ] || return 0
        rmdir "$entry" || printf 'ci-mac-runner-disk: rmdir failed: %s\n' "$entry" >&2
    else
        rm -f -- "$entry" || printf 'ci-mac-runner-disk: rm failed: %s\n' "$entry" >&2
    fi
    if [ -e "$entry" ] || [ -L "$entry" ]; then
        printf 'ci-mac-runner-disk: old entry still exists: %s\n' "$entry" >&2
        return 1
    fi
}

prune() {
    local workspace entry
    [ -n "${GITHUB_WORKSPACE:-}" ] || die 'GITHUB_WORKSPACE is required for prune'
    workspace="$(guard_path "$GITHUB_WORKSPACE")" || exit 1
    entry="$workspace/e2e-artifacts"
    ARTIFACTS="$(guard_path "$entry")" || exit 1
    if ! within "$ARTIFACTS" "$workspace"; then
        die "refusing artifacts path outside workspace: $ARTIFACTS"
    fi
    [ ! -L "$entry" ] || die "refusing symlinked artifacts directory: $entry"
    [ -d "$ARTIFACTS" ] || return 0

    export TEMP_ROOT WORK_ROOT HOME_ROOT ARTIFACTS
    export -f die resolve_path within guard_path prune_entry
    find -P "$ARTIFACTS" -depth -mindepth 1 -mtime +3 -exec \
        /bin/bash -c '
            failed=0
            for entry do
                prune_entry "$entry" || failed=1
            done
            exit "$failed"
        ' bash {} + || die 'prune failed'
}

# PostgreSQL targets are stricter than artifact paths: only direct children
# of the physical RUNNER_TEMP, and never symlinks (even within that root).
guard_pg_path() {
    local entry="$1" resolved
    [ -n "$HOME_ROOT" ] && [ -d "$HOME_ROOT" ] || die "HOME is unset or invalid"
    resolved="$(guard_path "$entry")" || exit 1
    within "$resolved" "$TEMP_ROOT" || die "refusing PostgreSQL path outside RUNNER_TEMP: $entry"
    [ ! -L "$entry" ] || die "refusing symlinked PostgreSQL path: $entry"
    [ ! -e "$entry" ] || [ -d "$entry" ] || die "not a directory: $entry"
}

cleanup_pg() {
    local mode="$1" entry blocked_entry failed=0 skip
    [ -n "${RUNNER_TEMP:-}" ] && [ -d "$RUNNER_TEMP" ] || die 'RUNNER_TEMP is required for cleanup'
    local entries=() blocked=()
    if [ "$mode" = all ]; then
        entries+=("$TEMP_ROOT/condola-pg16-data" "$TEMP_ROOT/condola-pg16-sock")
    fi
    for entry in "$TEMP_ROOT"/condola-pg16-data-s* "$TEMP_ROOT"/condola-pg16-sock-s*; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        [[ "${entry##*/}" =~ ^condola-pg16-(data|sock)-s[0-9]+$ ]] || continue
        entries+=("$entry")
    done
    # Validate every target before stopping or deleting any of them.
    for entry in "${entries[@]+"${entries[@]}"}"; do
        guard_pg_path "$entry"
    done
    for entry in "${entries[@]+"${entries[@]}"}"; do
        case "${entry##*/}" in
            condola-pg16-data*)
                PGDATA="$entry"
                if [ -d "$PGDATA" ] && ! stop_postgres; then
                    failed=1
                    blocked+=("$entry" "$TEMP_ROOT/condola-pg16-sock${entry##*/condola-pg16-data}")
                fi
                ;;
        esac
    done
    for entry in "${entries[@]+"${entries[@]}"}"; do
        skip=0
        for blocked_entry in "${blocked[@]+"${blocked[@]}"}"; do
            [ "$entry" != "$blocked_entry" ] || skip=1
        done
        [ "$skip" -eq 0 ] || continue
        if ! rm -rf -- "$entry" || [ -e "$entry" ] || [ -L "$entry" ]; then
            printf 'ci-mac-runner-disk: cannot remove PostgreSQL path: %s\n' "$entry" >&2
            failed=1
        fi
    done
    return "$failed"
}

cleanup() {
    local failed=0
    cleanup_pg all || failed=1
    prune
    return "$failed"
}

guard() {
    local volume="${RUNNER_TEMP:-}" output available gib
    if [ -n "${GITHUB_WORKSPACE:-}" ] && [ -d "$GITHUB_WORKSPACE" ]; then
        volume="$GITHUB_WORKSPACE"
    fi
    [ -n "$volume" ] && [ -d "$volume" ] ||
        die 'GITHUB_WORKSPACE or RUNNER_TEMP must be an existing directory for guard'
    output="$(df -kP "$volume" 2>/dev/null)" || die "df failed on $volume"
    available="$(printf '%s\n' "$output" | awk 'NR == 2 { print $4 }')"
    case "$available" in
        ''|*[!0-9]*) die "cannot parse available disk space on $volume" ;;
    esac
    awk -v kb="$available" 'BEGIN { exit !(kb > 0) }' ||
        die "invalid available disk space on $volume"
    if awk -v kb="$available" 'BEGIN { exit !(kb < 10485760) }'; then
        gib="$(awk -v kb="$available" 'BEGIN { printf "%.1f", kb / 1048576 }')"
        die "free space on $volume is $gib GiB ($available KB available); need at least 10 GiB. Failing early to avoid filling the Mac disk."
    fi
}

# The shards helper sources the path guards and datadir cleanup.
if [ "${BASH_SOURCE[0]:-$0}" != "$0" ]; then return 0; fi

[ "$#" -eq 1 ] || usage
case "$1" in
    cleanup) init_roots; cleanup ;;
    stop-shards) init_roots; cleanup_pg shards ;;
    stop-all) init_roots; cleanup_pg all ;;
    prune) init_roots; prune ;;
    guard) guard ;;
    *) usage ;;
esac
