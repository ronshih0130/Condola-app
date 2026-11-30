#!/usr/bin/env bash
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
set -euo pipefail
set +x
umask 077

die() { printf 'wr-prod: %s\n' "$*" >&2; exit 1; }

[ "${CLOUDFLARE_ENV:-}" = production ] ||
  die "Run under scripts/secrets-run-prod.sh production -- (CLOUDFLARE_ENV must be production)."
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] ||
  die "CLOUDFLARE_API_TOKEN is not set; run under scripts/secrets-run-prod.sh. The value is never printed."
command -v python3 >/dev/null 2>&1 || die "python3 is required."
[ "$#" -gt 0 ] || die "Wrangler subcommand required."

for arg in "$@"; do
  lower=$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *staging*) die "Refusing argument that mentions staging: $arg" ;;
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
  *) die "Refusing subcommand not on the allowlist: ${1:-} ${2:-}" ;;
esac
refuse() { die "Refusing argument not on the allowlist: $1"; }
# Exact string membership; the lists hold fixed flag names without spaces or globs.
member() {
  local item=$1 candidate
  shift
  for candidate in "$@"; do [ "$item" = "$candidate" ] && return 0; done
  return 1
}
args=("${@:1:$words}")
positionals=0
shift "$words"
while [ "$#" -gt 0 ]; do
  arg=$1
  shift
  # shellcheck disable=SC2086
  if member "$arg" $flags; then args+=("$arg"); continue; fi
  case "$arg" in
    --*=*) name=${arg%%=*} value=${arg#*=}; inline=yes ;;
    *) name=$arg value='' inline=no ;;
  esac
  # shellcheck disable=SC2086
  if member "$name" $values; then
    if [ "$inline" = no ]; then
      [ "$#" -gt 0 ] || die "Missing value for $name"
      value=$1
      shift
    fi
    # A value starting with - would be parsed by wrangler as another flag.
    case "$value" in ''|-*) die "Refusing empty or dash-leading value for $name" ;; esac
    args+=("$name" "$value")
    continue
  fi
  case "$positional" in
    uuid) [[ "$arg" =~ $uuid_re ]] && [ "$positionals" -eq 0 ] || refuse "$arg" ;;
    spec) [[ "$arg" =~ $spec_re ]] || refuse "$arg" ;;
    *) refuse "$arg" ;;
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
# plus the Cloudflare token, account id and env); DATABASE_URL*, WRANGLER_* and
# everything else are dropped. Secrets stay in the environment, never in argv.
exec python3 -c '
import os, sys
inherit = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
           "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID")
env = {k: os.environ[k] for k in inherit if k in os.environ}
env["CLOUDFLARE_ENV"] = "production"
try:
    os.execvpe(sys.argv[1], sys.argv[1:], env)
except OSError:
    print("wr-prod: Command execution failed; arguments withheld.", file=sys.stderr)
    sys.exit(1)
' npx -y -p node@22 -- node node_modules/wrangler/bin/wrangler.js "${args[@]}" \
  --config "$root/wrangler.jsonc" --env-file /dev/null --env production
