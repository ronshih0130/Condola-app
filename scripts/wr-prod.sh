#!/bin/bash -p
# Production wrangler wrapper for the Mac. Run it only under the prod loader:
#   scripts/secrets-run-prod.sh production -- scripts/wr-prod.sh <subcommand> [flags]
# Hub DECISIONS 2026-11-30 (hub #259/#260): the Mac may deploy prod until Condola
# has real users; an account-level Workers token is accepted for that period only.
# - Never used for staging. It always passes this repo's wrangler.jsonc and
#   --env production, and accepts only the allowlist below.
# - It never creates, rotates or widens a token.
# - Prod deploy steps are a no-traffic version upload -> preview check -> 100%
#   rollout, with a receipt. Those steps are not implemented here.
# wrangler 4 needs Node >= 22 while the Mac default is Node 20, so this runs the
# repo's local wrangler under Node 22 the same way the staging dry-run did
# (hub 20-build/receipts/phase0/mac-staging-creds.md).
#
# Allowlist (everything else is refused, including --cwd, --config, --env*, --name,
# --profile, path positionals, --assets, --var, --define and --compatibility-*):
#   whoami [--json]
#   deployments list|status [--json]
#   versions list [--json]
#   versions view <version-uuid> [--json]
#   versions upload [--message <text>] [--tag <text>] [--dry-run]
#   versions deploy <version-uuid>@<0-100>%... [--message <text>] [--yes|-y] [--dry-run]
#
# Launch boundary: the first step below refuses unless this is the clean environment
# the loader builds: privileged bash (#!/bin/bash -p: no BASH_ENV/ENV, no imported
# functions), PATH exactly trusted_path, and only allowlisted variables exported. It
# refuses rather than re-executing because a re-exec under env -i would have to put
# the token in argv. npx, node and python3 are resolved inside trusted_path only and
# must be owned by root or the current user and not group- or world-writable.
# Residual risk, out of scope: "bash wr-prod.sh" with BASH_ENV set runs that file
# before line 1; such a caller already holds the token and runs code as this user.
# The npx cache that provides node@22 is trusted as this user's own toolchain.
set -euo pipefail
set +x
umask 077

# Must match trusted_path in scripts/secrets-run-prod.sh.
trusted_path=/opt/homebrew/bin:/usr/bin:/bin

# Messages are fixed text: caller-supplied arguments and values are never echoed.
die() { printf 'wr-prod: %s\n' "$*" >&2; exit 1; }

case "$-" in
  *p*) ;;
  *) die "Run as a program under scripts/secrets-run-prod.sh, not via 'bash wr-prod.sh'." ;;
esac
[ "${PATH:-}" = "$trusted_path" ] || die "PATH is not the trusted path; run under scripts/secrets-run-prod.sh."
for name in $(compgen -e); do
  case " PATH HOME USER LOGNAME SHELL TERM LANG LC_ALL LC_CTYPE TMPDIR PWD SHLVL OLDPWD CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_ENV DATABASE_URL DATABASE_URL_SESSION " in
    *" $name "*) ;;
    *) die "Unexpected inherited variable (name withheld); run under scripts/secrets-run-prod.sh." ;;
  esac
done
[ "${CLOUDFLARE_ENV:-}" = production ] ||
  die "Run under scripts/secrets-run-prod.sh production -- (CLOUDFLARE_ENV must be production)."
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] ||
  die "CLOUDFLARE_API_TOKEN is not set; run under scripts/secrets-run-prod.sh. The value is never printed."

# Resolve a tool inside trusted_path; refuse one not owned by root or this user, or writable by others.
trusted_tool() {
  local path owner_mode owner mode
  path=$(command -v "$1" 2>/dev/null) || die "$1 is required in $trusted_path."
  case "$path" in /*) ;; *) die "$1 did not resolve to an absolute path." ;; esac
  owner_mode=$(/usr/bin/stat -L -c '%u %a' "$path" 2>/dev/null || /usr/bin/stat -L -f '%u %Lp' "$path" 2>/dev/null) ||
    die "Cannot stat $1."
  case "$owner_mode" in *[!0-9\ ]*|''|*' '*' '*) die "Cannot stat $1." ;; esac
  owner=${owner_mode% *}
  mode=${owner_mode#* }
  [ "$owner" = 0 ] || [ "$owner" = "$EUID" ] || die "$1 must be owned by root or the current user."
  [ $((8#$mode & 8#022)) -eq 0 ] || die "$1 must not be group- or world-writable."
  printf '%s\n' "$path"
}
python_bin=$(trusted_tool python3)
npx_bin=$(trusted_tool npx)
trusted_tool node >/dev/null # npx runs through "#!/usr/bin/env node" on trusted_path.

[ "$#" -gt 0 ] || die "Wrangler subcommand required."

position=0
for arg in "$@"; do
  position=$((position + 1))
  lower=$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *staging*) die "Refusing argument $position: mentions staging (contents withheld)." ;;
  esac
done

hex='[0-9a-f]'
uuid="$hex{8}-$hex{4}-$hex{4}-$hex{4}-$hex{12}"
uuid_re="^$uuid\$"
spec_re="^$uuid@(100|[1-9]?[0-9])%\$"

case "${1:-} ${2:-}" in
  "whoami "*) words=1 flags="--json" values="" positional=none ;;
  "deployments list"|"deployments status"|"versions list") words=2 flags="--json" values="" positional=none ;;
  "versions view") words=2 flags="--json" values="" positional=uuid ;;
  "versions upload") words=2 flags="--dry-run" values="--message --tag" positional=none ;;
  "versions deploy") words=2 flags="--yes -y --dry-run" values="--message" positional=spec ;;
  *) die "Refusing subcommand not on the allowlist (contents withheld)." ;;
esac
refuse() { die "Refusing argument $1: not on the allowlist (contents withheld)."; }
# Exact string membership; the lists hold fixed flag names without spaces or globs.
member() {
  local item=$1 candidate
  shift
  for candidate in "$@"; do [ "$item" = "$candidate" ] && return 0; done
  return 1
}
args=("${@:1:$words}")
positionals=0
position=$words
shift "$words"
while [ "$#" -gt 0 ]; do
  arg=$1
  shift
  position=$((position + 1))
  # shellcheck disable=SC2086
  if member "$arg" $flags; then args+=("$arg"); continue; fi
  case "$arg" in
    --*=*) name=${arg%%=*} value=${arg#*=}; inline=yes ;;
    *) name=$arg value='' inline=no ;;
  esac
  # shellcheck disable=SC2086
  if member "$name" $values; then
    # $name is now one of the fixed allowlisted flag names, so printing it is safe.
    if [ "$inline" = no ]; then
      [ "$#" -gt 0 ] || die "Missing value for $name (argument $position)."
      value=$1
      shift
      position=$((position + 1))
    fi
    # A value starting with - would be parsed by wrangler as another flag.
    case "$value" in ''|-*) die "Refusing empty or dash-leading value for $name (argument $position; contents withheld)." ;; esac
    args+=("$name" "$value")
    continue
  fi
  case "$positional" in
    uuid) [[ "$arg" =~ $uuid_re ]] && [ "$positionals" -eq 0 ] || refuse "$position" ;;
    spec) [[ "$arg" =~ $spec_re ]] || refuse "$position" ;;
    *) refuse "$position" ;;
  esac
  positionals=$((positionals + 1))
  args+=("$arg")
done
case "$positional" in
  uuid) [ "$positionals" -eq 1 ] || die "versions view needs exactly one version UUID." ;;
  spec) [ "$positionals" -ge 1 ] || die "versions deploy needs <version-uuid>@<0-100>% specs." ;;
esac

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
# --config pins this repo's wrangler.jsonc (no --cwd, script-dir or redirect discovery).
# --env-file /dev/null stops wrangler loading .env, .env.local or .env.production*
# from the repo into its own environment.
# The final exec rebuilds the environment from an allowlist (same basics as the loader
# plus the Cloudflare token, account id and env); DATABASE_URL* and everything else
# are dropped. Secrets stay in the environment, never in argv.
exec "$python_bin" -I -c '
import os, sys
inherit = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
           "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID")
env = {k: os.environ[k] for k in inherit if k in os.environ}
env["CLOUDFLARE_ENV"] = "production"
try:
    os.execve(sys.argv[1], sys.argv[1:], env)
except OSError:
    print("wr-prod: Command execution failed; arguments withheld.", file=sys.stderr)
    sys.exit(1)
' "$npx_bin" -y -p node@22 -- node node_modules/wrangler/bin/wrangler.js "${args[@]}" \
  --config "$root/wrangler.jsonc" --env-file /dev/null --env production
