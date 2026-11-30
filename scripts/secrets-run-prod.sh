#!/usr/bin/env bash
# Production deploy credentials loader for the Mac.
# Hub DECISIONS 2026-11-30 (hub #259/#260): the Mac may deploy prod until Condola
# has real users; an account-level Workers token is accepted for that period only.
# - Never used for staging. Staging stays on scripts/secrets-run.sh, which keeps
#   refusing production.
# - This script never creates, rotates or widens a token; it only reads the bundle.
# - Prod deploy steps are a no-traffic version upload -> preview check -> 100%
#   rollout, with a receipt. Those steps are not implemented here; this is only the
#   loader (and scripts/wr-prod.sh is only the wrangler wrapper).
set -euo pipefail
set +x
umask 077

usage() {
  cat <<'EOF'
Usage:
  secrets-run-prod.sh production -- <cmd> [args...]
  secrets-run-prod.sh production --list
Decrypt production deploy credentials into memory and execute a command.
--list validates the bundle and prints variable names only.
Requires age and python3. No shell evaluation of bundle contents.
EOF
}
die() { printf 'secrets-run-prod: %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  '') usage >&2; exit 2 ;;
  production) shift ;;
  *) die "Mode must be exactly 'production'; staging uses scripts/secrets-run.sh" ;;
esac
list=no
case "${1:-}" in
  --list) [ "$#" -eq 1 ] || die "Unexpected arguments."; list=yes ;;
  --) shift; [ "$#" -gt 0 ] || die "Command required." ;;
  *) usage >&2; exit 2 ;;
esac
command -v age >/dev/null 2>&1 || die "age is required."
command -v python3 >/dev/null 2>&1 || die "python3 is required."

bundle=${CONDOLA_PROD_BUNDLE:-${HOME:?HOME is required}/.config/condola/bundles/condola-prod-deploy.env.age}

# Name, type, owner and mode checks only; the bundle is not opened here.
python3 - "$bundle" <<'PY' || exit 1
import fnmatch, os, stat, sys
path = sys.argv[1]
name = os.path.basename(path)
def fail(message):
    print("secrets-run-prod: " + message, file=sys.stderr)
    sys.exit(1)
if not fnmatch.fnmatchcase(name, "condola-prod-*.env.age"):
    fail("Bundle name must match condola-prod-*.env.age: " + name)
if "staging" in name.lower():
    fail("Refusing a bundle whose name mentions staging: " + name)
try:
    st = os.lstat(path)
except OSError:
    fail("No production bundle found: " + path)
if not stat.S_ISREG(st.st_mode):
    fail("Bundle must be a regular file (not a symlink): " + path)
if stat.S_IMODE(st.st_mode) != 0o600:
    fail("Bundle must be chmod 600: " + path)
if st.st_uid != os.getuid():
    fail("Bundle must be owned by the current user: " + path)
PY

identities=()
if [ -n "${CONDOLA_AGE_IDENTITY:-}" ]; then
  [ -f "$CONDOLA_AGE_IDENTITY" ] || die "CONDOLA_AGE_IDENTITY is not a file."
  identities+=(-i "$CONDOLA_AGE_IDENTITY")
else
  for identity in "${HOME:?}/.config/condola/age/"*.key; do
    [ -f "$identity" ] || continue
    identities+=(-i "$identity")
  done
fi
[ "${#identities[@]}" -gt 0 ] || die "No age identity found."

# Decided 2026-10-27 (Ron): plain age key file, chmod 600, under ~/.config/condola/, outside any repo.
check_identity() {
  local f=$1 mode dir
  mode=$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f" 2>/dev/null) || die "Cannot stat identity."
  [ "$mode" = 600 ] || die "Identity must be chmod 600: $f"
  dir=$(cd "$(dirname "$f")" && pwd -P)
  if git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    die "Identity must live outside any git checkout: $f"
  fi
}
i=0
while [ "$i" -lt "${#identities[@]}" ]; do
  [ "${identities[$i]}" = -i ] && check_identity "${identities[$((i + 1))]}"
  i=$((i + 1))
done

# Sentinel preserves trailing newlines and makes command-substitution failure explicit.
plaintext=$(
  age -d "${identities[@]}" "$bundle" 2>/dev/null || exit 1
  printf '\001'
) || die "Decryption failed; no plaintext diagnostics emitted."
plaintext=${plaintext%$'\001'}

# Python receives plaintext through a pipe, never through argv or a temporary file.
# Parsing is literal NAME=value; quotes and backslashes are not interpreted.
printf '%s' "$plaintext" |
  python3 -c '
import os, re, sys
def fail(message):
    print("secrets-run-prod: " + message, file=sys.stderr)
    sys.exit(1)
allow = {"CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_URL_SESSION"}
try:
    text = sys.stdin.buffer.read().decode("utf-8")
except UnicodeError:
    fail("Bundle must be UTF-8.")
values = {}
for line in text.split("\n"):
    if not line or line.startswith("#"):
        continue
    name, sep, value = line.partition("=")
    if not sep or not re.fullmatch(r"[A-Z][A-Z0-9_]*", name):
        fail("Invalid NAME=value record; contents withheld.")
    if name not in allow:
        fail("Variable not allowed in a production bundle: " + name)
    if "condola-staging" in value.lower() or "\x00" in value or "\r" in value:
        fail("Forbidden or invalid value for " + name)
    if name in values:
        fail("Duplicate variable name: " + name)
    values[name] = value
if not values.get("CLOUDFLARE_API_TOKEN"):
    fail("Bundle has no CLOUDFLARE_API_TOKEN.")
if sys.argv[1] == "yes":
    print("\n".join(sorted(values)))
else:
    # Drop inherited staging or other sensitive values before adding prod values,
    # so nothing from a staging shell can ride along into a production command.
    strip_names = {
        "CRON_SECRET", "RESEND_API_KEY", "BREVO_API_KEY", "DEMO_MODE",
        "LINE_LOGIN_ENABLED", "CONDOLA_STAGING_BUNDLE", "CONDOLA_STAGING_EXTRA_ENV",
    }
    strip_prefixes = (
        "CLOUDFLARE_", "CF_", "DATABASE_URL", "SUPABASE_", "NEXT_PUBLIC_SUPABASE_", "ID_DOC_",
    )
    env = {k: v for k, v in os.environ.items()
           if k not in strip_names and not k.startswith(strip_prefixes)}
    env.update(values)
    env["CLOUDFLARE_ENV"] = "production"
    try:
        os.execvpe(sys.argv[2], sys.argv[2:], env)
    except OSError:
        fail("Command execution failed; arguments withheld.")
' "$list" "$@"
