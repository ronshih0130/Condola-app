#!/bin/bash -p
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
#
# Launch boundary: the first step below re-executes this script as
#   /usr/bin/env -i <non-secret allowlisted names> PATH=<trusted_path> /bin/bash -p
# so BASH_ENV/ENV, exported functions and the caller's PATH are not used past it.
# age, python3 and git are then resolved inside trusted_path only and must be owned
# by root or the current user and not group- or world-writable.
# Residual risk, out of scope: running "bash secrets-run-prod.sh" with BASH_ENV set
# lets that file run in the first, pre-re-exec shell (bash reads it before line 1).
# Whoever sets BASH_ENV in their own shell already runs code as this user. Run the
# script directly (its #!/bin/bash -p shebang never reads BASH_ENV). Directory
# write access (Homebrew's /opt/homebrew/bin is admin-group writable) and the repo's
# node_modules that wr-prod runs are trusted as this user's own toolchain.
#
# Known limit (hub review round 3, Ron 2026-11-30): a staging bundle renamed to
# condola-prod-*.env.age cannot be told apart. Cloudflare tokens and account ids are
# opaque, so only the file name and the condola-staging value check guard it. The
# effect is bounded: wr-prod always pins --env production and this repo's
# wrangler.jsonc, so it still targets production, never staging; authentication
# with a mixed-up token may succeed or fail depending on that token's permissions.
# Bundle provenance rests on the operator's file handling.
set -euo pipefail
set +x
umask 077

# The only directories searched for tools, whatever PATH the caller had.
trusted_path=/opt/homebrew/bin:/usr/bin:/bin

pass_names=(HOME USER LOGNAME SHELL TERM LANG LC_ALL LC_CTYPE TMPDIR CONDOLA_PROD_BUNDLE CONDOLA_AGE_IDENTITY)
case "$-" in *p*) privileged=yes ;; *) privileged=no ;; esac
if [ "$privileged" = yes ] && [ "${CONDOLA_PROD_LOADER_CLEAN:-}" = 1 ]; then
  # Already the clean re-exec. Verify instead of trusting the sentinel: a caller who
  # pre-sets it must also have supplied exactly this clean environment, or we stop.
  if [ "${PATH:-}" != "$trusted_path" ]; then
    printf 'secrets-run-prod: Unclean environment after re-exec; refusing.\n' >&2
    exit 1
  fi
  for name in $(compgen -e); do
    case " ${pass_names[*]} PATH PWD SHLVL OLDPWD CONDOLA_PROD_LOADER_CLEAN " in
      *" $name "*) ;;
      *) printf 'secrets-run-prod: Unclean environment after re-exec; refusing.\n' >&2; exit 1 ;;
    esac
  done
else
  # Builtins only before the re-exec (the caller's PATH is not trusted). Forward only
  # names the caller actually exported, not shell-only variables bash sets itself.
  exported=" $(compgen -e) "
  exported=${exported//$'\n'/ }
  clean=()
  for name in "${pass_names[@]}"; do
    case "$exported" in *" $name "*) clean+=("$name=${!name}") ;; esac
  done
  exec /usr/bin/env -i ${clean[@]+"${clean[@]}"} PATH="$trusted_path" CONDOLA_PROD_LOADER_CLEAN=1 \
    /bin/bash -p "$0" "$@"
fi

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
# Messages are fixed text: caller-supplied arguments, paths and values are never echoed.
die() { printf 'secrets-run-prod: %s\n' "$*" >&2; exit 1; }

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
age_bin=$(trusted_tool age)
python_bin=$(trusted_tool python3)
git_bin=$(trusted_tool git)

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
age_bin, git_bin, bundle = sys.argv[2], sys.argv[3], sys.argv[4]
count = int(sys.argv[5])
identities = sys.argv[6:6 + count]
if sys.argv[6 + count] != "--":
    fail("Internal argument error.")
command = sys.argv[7 + count:]

# Messages name the file by role ("Production bundle", "Identity 1"), never by path.
def open_checked(path, what):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except OSError as error:
        if error.errno == errno.ELOOP:
            fail(what + " must be a regular file (not a symlink).")
        if error.errno == errno.ENOENT:
            fail(what + " not found.")
        fail("Cannot open " + what.lower() + ".")
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        fail(what + " must be a regular file (not a symlink).")
    if stat.S_IMODE(st.st_mode) != 0o600:
        fail(what + " must be chmod 600.")
    if st.st_uid != os.getuid():
        fail(what + " must be owned by the current user.")
    fcntl.fcntl(fd, fcntl.F_SETFL, fcntl.fcntl(fd, fcntl.F_GETFL) & ~os.O_NONBLOCK)
    return fd

name = os.path.basename(bundle)
if not fnmatch.fnmatchcase(name, "condola-prod-*.env.age"):
    fail("Bundle name must match condola-prod-*.env.age.")
if "staging" in name.lower():
    fail("Refusing a bundle whose name mentions staging.")
bundle_fd = open_checked(bundle, "Production bundle")

# Decided 2026-10-27 (Ron): plain age key file, chmod 600, under ~/.config/condola/, outside any repo.
# Git runs with a scrubbed environment (no GIT_* overrides, no system config, C locale).
# Only a verified "not a git repository" answer, or rev-parse printing false for both
# --is-inside-work-tree and --is-inside-git-dir, counts as outside a checkout; any other
# result or failure refuses. The directory checked is the one holding the file that is
# actually open: its path is read back from the descriptor (F_GETPATH on macOS,
# /proc/self/fd on Linux) and must equal the realpath of the given path.
def opened_path(fd):
    if hasattr(fcntl, "F_GETPATH"):
        raw = fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024))
        return os.fsdecode(raw.split(b"\0", 1)[0])
    return os.readlink("/proc/self/fd/%d" % fd)
git_env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", ""),
           "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C", "LANG": "C"}
not_a_repo = "fatal: not a git repository (or any of the parent directories): .git"
identity_fds = []
for index, path in enumerate(identities, 1):
    label = "Identity %d" % index
    fd = open_checked(path, label)
    try:
        actual = opened_path(fd)
    except OSError:
        fail("Cannot read back the path of " + label.lower() + ".")
    if actual != os.path.realpath(path):
        fail(label + " path changed while it was being opened; refusing.")
    directory = os.path.dirname(actual)
    try:
        probe = subprocess.run([git_bin, "-C", directory, "rev-parse", "--is-inside-work-tree", "--is-inside-git-dir"],
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               env=git_env)
    except OSError:
        fail("Cannot verify that " + label.lower() + " is outside a git checkout.")
    out = probe.stdout.decode("utf-8", "replace").split()
    err = probe.stderr.decode("utf-8", "replace").strip()
    if probe.returncode == 0 and "true" in out:
        fail(label + " must live outside any git checkout (work tree or git directory).")
    if not ((probe.returncode == 0 and out == ["false", "false"]) or (probe.returncode == 128 and err == not_a_repo)):
        fail("Cannot verify that " + label.lower() + " is outside a git checkout.")
    identity_fds.append(fd)

age_args = [age_bin, "-d"]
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

exec "$python_bin" -I -c "$program" "$list" "$age_bin" "$git_bin" "$bundle" "${#identities[@]}" "${identities[@]}" -- "$@"
