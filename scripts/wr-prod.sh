#!/usr/bin/env bash
# Production wrangler wrapper for the Mac. Run it only under the prod loader:
#   scripts/secrets-run-prod.sh production -- scripts/wr-prod.sh <wrangler args...>
# Hub DECISIONS 2026-11-30 (hub #259/#260): the Mac may deploy prod until Condola
# has real users; an account-level Workers token is accepted for that period only.
# - Never used for staging. It always targets --env production and refuses any
#   argument that could select another env, worker name or config.
# - It never creates, rotates or widens a token.
# - Prod deploy steps are a no-traffic version upload -> preview check -> 100%
#   rollout, with a receipt. Those steps are not implemented here.
# wrangler 4 needs Node >= 22 while the Mac default is Node 20, so this runs the
# repo's local wrangler under Node 22 the same way the staging dry-run did
# (hub 20-build/receipts/phase0/mac-staging-creds.md).
set -euo pipefail
set +x
umask 077

die() { printf 'wr-prod: %s\n' "$*" >&2; exit 1; }

[ "${CLOUDFLARE_ENV:-}" = production ] ||
  die "Run under scripts/secrets-run-prod.sh production -- (CLOUDFLARE_ENV must be production)."
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] ||
  die "CLOUDFLARE_API_TOKEN is not set; run under scripts/secrets-run-prod.sh. The value is never printed."
[ "$#" -gt 0 ] || die "Wrangler arguments required."

for arg in "$@"; do
  case "$arg" in
    # A bare -- would turn the appended --env production into a positional argument.
    --) die "Refusing argument '--'." ;;
    --env*|-e*|--e|--e=*|--name*|-c*|--c|--c=*|--config*)
      die "Refusing argument that selects env, name or config: $arg" ;;
  esac
  # yargs accepts clustered short flags (for example -xe); refuse any cluster holding e or c.
  if [[ "$arg" =~ ^-[A-Za-z]*[ec] ]]; then
    die "Refusing argument that selects env, name or config: $arg"
  fi
  lower=$(printf '%s' "$arg" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *staging*) die "Refusing argument that mentions staging: $arg" ;;
  esac
done

# Wrangler does not need database credentials; keep them out of its process.
unset DATABASE_URL DATABASE_URL_SESSION || true

cd "$(dirname "$0")/.."
exec npx -y -p node@22 -- node node_modules/wrangler/bin/wrangler.js "$@" --env production
