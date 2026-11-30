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
# Everything is an allowlist: bundle variable names, and the environment the child
# inherits (a few non-secret basics plus the bundle values; nothing else).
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
command -v git >/dev/null 2>&1 || die "git is required to check the identity location."

bundle=${CONDOLA_PROD_BUNDLE:-${HOME:?HOME is required}/.config/condola/bundles/condola-prod-deploy.env.age}

identities=()
if [ -n "${CONDOLA_AGE_IDENTITY:-}" ]; then
  identities+=("$CONDOLA_AGE_IDENTITY")
else
  for identity in "${HOME:?}/.config/condola/age/"*.key; do
    [ -e "$identity" ] || [ -L "$identity" ] || continue
    identities+=("$identity")
  done
fi
[ "${#identities[@]}" -gt 0 ] || die "No age identity found."

# Bash never holds plaintext. Python opens the bundle and identities with O_NOFOLLOW,
# checks the opened descriptors (regular file, chmod 600, owned by the current user),
# feeds age from those same descriptors, and reads age's output as bytes from a pipe.
# Parsing is literal NAME=value; quotes and backslashes are not interpreted.
# The program is passed with -c so the child command keeps this process's stdin.
read -r -d '' program <<'PY' || true
import errno, fcntl, fnmatch, os, re, stat, subprocess, sys

def fail(message):
    print("secrets-run-prod: " + message, file=sys.stderr)
    sys.exit(1)

list_only = sys.argv[1] == "yes"
bundle = sys.argv[2]
count = int(sys.argv[3])
identities = sys.argv[4:4 + count]
if sys.argv[4 + count] != "--":
    fail("Internal argument error.")
command = sys.argv[5 + count:]

def open_checked(path, what):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except OSError as error:
        if error.errno == errno.ELOOP:
            fail(what + " must be a regular file (not a symlink): " + path)
        if error.errno == errno.ENOENT:
            fail("No " + what.lower() + " found: " + path)
        fail("Cannot open " + what.lower() + ": " + path)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        fail(what + " must be a regular file (not a symlink): " + path)
    if stat.S_IMODE(st.st_mode) != 0o600:
        fail(what + " must be chmod 600: " + path)
    if st.st_uid != os.getuid():
        fail(what + " must be owned by the current user: " + path)
    fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) & ~os.O_NONBLOCK)
    return fd

name = os.path.basename(bundle)
if not fnmatch.fnmatchcase(name, "condola-prod-*.env.age"):
    fail("Bundle name must match condola-prod-*.env.age: " + name)
if "staging" in name.lower():
    fail("Refusing a bundle whose name mentions staging: " + name)
bundle_fd = open_checked(bundle, "Production bundle")

# Decided 2026-10-27 (Ron): plain age key file, chmod 600, under ~/.config/condola/, outside any repo.
identity_fds = []
for path in identities:
    fd = open_checked(path, "Identity")
    directory = os.path.dirname(os.path.realpath(path))
    inside = subprocess.run(["git", "-C", directory, "rev-parse", "--is-inside-work-tree"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if inside.returncode == 0:
        fail("Identity must live outside any git checkout: " + path)
    identity_fds.append(fd)

age_args = ["age", "-d"]
for fd in identity_fds:
    age_args += ["-i", "/dev/fd/%d" % fd]
basics = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR") if k in os.environ}
try:
    result = subprocess.run(age_args, stdin=bundle_fd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            pass_fds=tuple(identity_fds), env=basics)
except OSError:
    fail("Decryption failed; no plaintext diagnostics emitted.")
for fd in [bundle_fd] + identity_fds:
    os.close(fd)
if result.returncode != 0:
    fail("Decryption failed; no plaintext diagnostics emitted.")
raw = result.stdout
if b"\x00" in raw:
    fail("Bundle contains a NUL byte; contents withheld.")
try:
    text = raw.decode("utf-8")
except UnicodeError:
    fail("Bundle must be UTF-8.")

allow = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_URL_SESSION")
values = {}
for number, line in enumerate(text.split("\n"), 1):
    if not line or line.startswith("#"):
        continue
    key, sep, value = line.partition("=")
    if not sep or not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
        fail("Invalid NAME=value record on line %d; contents withheld." % number)
    if key not in allow:
        # The name is withheld too: a misplaced secret could sit on the left of "=".
        fail("Variable not on the production allowlist on line %d; name and value withheld." % number)
    if "condola-staging" in value.lower() or "\r" in value:
        fail("Forbidden or invalid value for " + key)
    if key in values:
        fail("Duplicate variable name: " + key)
    values[key] = value
if not values.get("CLOUDFLARE_API_TOKEN"):
    fail("Bundle has no CLOUDFLARE_API_TOKEN.")
if list_only:
    print("\n".join(sorted(values)))
    sys.exit(0)

# The child inherits only these non-secret basics, then the bundle values.
inherit = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR")
env = {k: os.environ[k] for k in inherit if k in os.environ}
env.update(values)
env["CLOUDFLARE_ENV"] = "production"
try:
    os.execvpe(command[0], command, env)
except OSError:
    fail("Command execution failed; arguments withheld.")
PY

exec python3 -c "$program" "$list" "$bundle" "${#identities[@]}" "${identities[@]}" -- "$@"
