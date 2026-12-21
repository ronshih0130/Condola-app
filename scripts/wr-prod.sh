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
# It runs the checkout's own node_modules/wrangler/bin/wrangler.js with the node found
# in trusted_path. npm and npx are never used: npm reads user and project .npmrc files
# (for example script-shell) that would see the token. wrangler 4 needs Node >= 22 and
# its own bin script refuses older versions.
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
# the token in argv. node and python3 are resolved inside trusted_path only and
# must be owned by root or the current user and not group- or world-writable.
# The repo root is derived from the physical path of this script (a symlinked
# wr-prod.sh is refused) and must be a git work tree holding wrangler.jsonc; the
# wrangler entry point must resolve under that root's node_modules/wrangler/.
# Residual risk, out of scope: "bash wr-prod.sh" with BASH_ENV set runs that file
# before line 1; such a caller already holds the token and runs code as this user.
# A hard link to this script inside another git work tree is not detected, and the
# rest of node_modules (installed by npm ci from the lockfile) is trusted as is.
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
node_bin=$(trusted_tool node)
git_bin=$(trusted_tool git)

[ "$#" -gt 0 ] || die "Wrangler subcommand required."

# PLT-06: inspect data only, before any deploy can reach Wrangler. Only an
# explicit false clears the hold. Bare deploy remains outside the allowlist.
case "${1:-} ${2:-}" in
  "deploy "*|"versions upload"|"versions deploy")
    if ! "$python_bin" -I -c '
import json, os, stat, sys
root = os.path.dirname(os.path.dirname(os.path.realpath(sys.argv[1])))
path = os.path.join(root, "config", "partner-consent-documents.json")
if not stat.S_ISREG(os.lstat(path).st_mode):
    sys.exit(1)
with open(path, encoding="utf-8") as source:
    sys.exit(0 if json.load(source).get("privacy_version_provisional") is False else 1)
' "$0" 2>/dev/null; then
      die "Privacy date provisional. Run node scripts/set-privacy-ship-date.mjs <date> on the release tag."
    fi
    ;;
esac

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

# Repo root and wrangler entry point, checked in Python (no plaintext or secrets in argv):
# - $0 must not be a symlink; the root is the parent of the real script's directory;
# - the root must be a git work tree's top level (scrubbed git) and hold a regular
#   wrangler.jsonc;
# - wrangler.js must resolve (realpath) under <root>/node_modules/wrangler/ and be a
#   regular file owned by root or this user, not group- or world-writable.
# It prints the root and the resolved wrangler.js, one per line.
paths=$("$python_bin" -I -c '
import os, stat, subprocess, sys
def fail(message):
    print("wr-prod: " + message, file=sys.stderr)
    sys.exit(1)
script, git_bin = sys.argv[1], sys.argv[2]
try:
    if stat.S_ISLNK(os.lstat(script).st_mode):
        fail("Refusing a symlinked wr-prod.sh; run the script in the checkout itself.")
except OSError:
    fail("Cannot inspect this script.")
root = os.path.dirname(os.path.dirname(os.path.realpath(script)))
if "\n" in root:
    fail("Refusing a repo root path containing a newline.")
env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", ""),
       "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C", "LANG": "C"}
try:
    top = subprocess.run([git_bin, "-C", root, "rev-parse", "--show-toplevel"], stdin=subprocess.DEVNULL,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
except OSError:
    fail("Cannot verify the repo root with git.")
if top.returncode != 0 or os.path.realpath(top.stdout.decode("utf-8", "replace").strip()) != root:
    fail("The repo root is not the top level of a git work tree.")
config = os.path.join(root, "wrangler.jsonc")
try:
    if not stat.S_ISREG(os.lstat(config).st_mode):
        fail("The repo root has no regular wrangler.jsonc.")
except OSError:
    fail("The repo root has no regular wrangler.jsonc.")
entry = os.path.realpath(os.path.join(root, "node_modules", "wrangler", "bin", "wrangler.js"))
if not entry.startswith(os.path.join(root, "node_modules", "wrangler") + os.sep):
    fail("wrangler.js does not resolve under the repo node_modules/wrangler/.")
try:
    st = os.stat(entry)
except OSError:
    fail("wrangler.js is missing; run npm ci in the checkout.")
if not stat.S_ISREG(st.st_mode):
    fail("wrangler.js must be a regular file.")
if st.st_uid not in (0, os.getuid()):
    fail("wrangler.js must be owned by root or the current user.")
if stat.S_IMODE(st.st_mode) & 0o022:
    fail("wrangler.js must not be group- or world-writable.")
print(root)
print(entry)
' "$0" "$git_bin")
root=${paths%%$'\n'*}
wrangler_js=${paths#*$'\n'}
cd "$root"
# --config pins this repo's wrangler.jsonc (no --cwd, script-dir or redirect discovery).
# --env-file /dev/null stops wrangler loading .env, .env.local or .env.production*
# from the repo into its own environment.
# The final exec rebuilds the environment from an allowlist (same basics as the loader
# plus the Cloudflare token, account id and env); DATABASE_URL*, NODE_* and everything
# else are dropped. Secrets stay in the environment, never in argv.
exec "$python_bin" -I -c '
import os, sys
inherit = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
           "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID")
env = {k: os.environ[k] for k in inherit if k in os.environ}
env["CLOUDFLARE_ENV"] = "production"
# The allowlist already excludes them; assert that no NODE_* (for example NODE_OPTIONS) reaches node.
if any(k.startswith("NODE_") for k in env):
    print("wr-prod: Refusing a NODE_* variable in the wrangler environment.", file=sys.stderr)
    sys.exit(1)
try:
    os.execve(sys.argv[1], sys.argv[1:], env)
except OSError:
    print("wr-prod: Command execution failed; arguments withheld.", file=sys.stderr)
    sys.exit(1)
' "$node_bin" "$wrangler_js" "${args[@]}" \
  --config "$root/wrangler.jsonc" --env-file /dev/null --env production
