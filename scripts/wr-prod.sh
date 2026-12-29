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
#   triggers deploy
#   rollback <version-uuid> --yes
#
# "rollback" takes exactly that: one full version ID, then --yes. It puts that version at 100% at once, also when a
# secret has changed since, which "versions deploy" refuses (Cloudflare error 10220). Without a terminal Wrangler
# answers its own warning about changed secrets with yes, so nothing in here protects against a wrong secret: the check
# comes before the command, and every run needs Ron's yes at that moment. Its input is closed, so that it asks nothing
# and takes no message text; Cloudflare's own list of deployments keeps who, when and which version.
#
# "triggers deploy" takes no option at all. versions upload and versions deploy leave the
# Worker's schedule times as they are, so a new time in wrangler.jsonc needs this command.
# It does more than that: it also replaces the Worker's list of custom domains, moves a
# domain or DNS record here from elsewhere without asking, and sets workers.dev and previews. So it runs
# only from the released commit (HEAD carries a rel- tag, wrangler.jsonc is that commit's
# file), only when the times are the one thing that can change, prints the times before and
# after, and reads them back from Cloudflare. It reads with GET only; Wrangler does the write.
# A refusal before the write exits 1. Exit 3: the write was tried and did not end as planned.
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
# Read by "triggers deploy" only. Tests replace these two lines in a copy.
cloudflare_api=https://api.cloudflare.com/client/v4
triggers_seconds=120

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
  "deploy "*|"versions upload"|"versions deploy"|"triggers deploy"|"rollback "*)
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
  "triggers deploy") words=2 flags="" values="" positional=none ;;
  "rollback "*)
    [ "$1" = rollback ] && [ "$#" -eq 3 ] && [[ "$2" =~ $uuid_re ]] && [ "$3" = --yes ] || die "rollback takes exactly one version UUID and then --yes."
    words=3 flags="" values="" positional=none ;;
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
if [ "${args[*]}" = "triggers deploy" ]; then
  exec "$python_bin" -I -c '
import json, os, re, signal, subprocess, sys, time, urllib.error, urllib.parse, urllib.request
git_bin, root, node_bin, wrangler_js, api = sys.argv[1:6]
limit = int(sys.argv[6])
for stream in (sys.stdout, sys.stderr):
    stream.reconfigure(errors="backslashreplace")
written = False
# Before the write, words that nobody can read end the run. After it, they never keep the times from being read back.
def tell(stream, message):
    try:
        print(message, file=stream, flush=True)
    except OSError:
        os.dup2(os.open(os.devnull, os.O_WRONLY), stream.fileno())
        if not written:
            sys.exit(1)
def say(message):
    tell(sys.stdout, "wr-prod: " + message)
def stop(message, code=1):
    tell(sys.stderr, "wr-prod: " + message)
    sys.exit(code)

# 1. The released commit and its configuration.
def git(*words):
    env = {"PATH": os.environ.get("PATH", ""), "HOME": os.environ.get("HOME", ""),
           "GIT_CONFIG_NOSYSTEM": "1", "LC_ALL": "C", "LANG": "C"}
    done = subprocess.run([git_bin, "--no-replace-objects", "-C", root, *words], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
    if done.returncode != 0:
        stop("Cannot read the released commit with git.")
    return done.stdout
commit = git("rev-parse", "--verify", "HEAD^{commit}").decode().strip()
tags = [t for t in git("tag", "--points-at", "HEAD").decode("utf-8", "replace").split() if re.fullmatch(r"rel-\d{8}\.\d+", t)]
if not tags:
    stop("HEAD is not a released commit (no rel- tag on it).")
text = git("cat-file", "blob", commit + ":wrangler.jsonc")
with open(os.path.join(root, "wrangler.jsonc"), "rb") as source:
    if source.read() != text:
        stop("wrangler.jsonc is not the file of the released commit.")
def parse(source):
    token = r"""("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?\*/"""
    source = re.sub(token, lambda m: m.group(1) or " ", source, flags=re.S)
    source = re.sub(r"""("(?:\\.|[^"\\])*")|,(?=\s*[}\]])""", lambda m: m.group(1) or "", source, flags=re.S)
    return json.loads(source)
try:
    shared = parse(text.decode("utf-8"))
    config = shared["env"]["production"]
    worker = config["name"]
    planned = config["triggers"]["crons"]
    domains = sorted(route["pattern"] for route in config["routes"])
    plain = (re.fullmatch(r"[a-z0-9-]+", worker) and planned and len(set(planned)) == len(planned)
             and all(isinstance(cron, str) and re.fullmatch(r"[0-9*,/A-Z -]+", cron) for cron in planned)
             and list(config["triggers"]) == ["crons"] and config["workers_dev"] is False
             and all(set(route) == {"pattern", "custom_domain"} and route["custom_domain"] is True for route in config["routes"])
             and not [key for key in ("route", "queues", "workflows", "addresses", "preview_urls") if key in config or key in shared])
except (ValueError, KeyError, TypeError, AttributeError):
    plain = False
if not plain:
    stop("The production part of wrangler.jsonc sets more than schedule times and custom domains, or cannot be read.")

# 2. What stands at Cloudflare. GET only, no proxy, no redirect (it would carry the token along).
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *unused):
        return None
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
class Unread(Exception):
    pass
def get(path):
    request = urllib.request.Request(api + path, headers={
        "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"], "User-Agent": "condola-wr-prod"})
    try:
        with opener.open(request, timeout=20) as answer:
            body = json.load(answer)
    except urllib.error.HTTPError as error:
        raise Unread("Cloudflare answered %d; nobody widens the token for this." % error.code
                     if error.code in (401, 403) else "Cloudflare answered %d." % error.code)
    except Exception:
        raise Unread("no readable answer from Cloudflare.")
    if not isinstance(body, dict) or body.get("success") is not True:
        raise Unread("no readable answer from Cloudflare.")
    return body.get("result")
def look():
    script = "/accounts/" + account + "/workers/scripts/" + worker
    try:
        address = get(script + "/subdomain")
        attached = [entry for entry in get("/accounts/" + account + "/workers/domains?service=" + worker) if entry["service"] == worker]
        found = {
            "times": sorted(entry["cron"] for entry in get(script + "/schedules")["schedules"]),
            "domains": sorted(entry["hostname"] for entry in attached),
            # As wrangler.jsonc means them: served, without previews. An answer without these two fields counts as that.
            "domain settings": all(entry.get("enabled", True) is True and entry.get("previews_enabled", False) is False for entry in attached),
            "workers.dev": address["enabled"], "previews": address["previews_enabled"],
        }
    except (KeyError, TypeError, AttributeError):
        raise Unread("no readable answer from Cloudflare.")
    if type(found["workers.dev"]) is not bool or type(found["previews"]) is not bool:
        raise Unread("no readable answer from Cloudflare.")
    return found
def show(label, times):
    say(label + ": " + (" | ".join(times) or "none"))
try:
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "")
    if not account:
        accounts = get("/accounts")
        if not isinstance(accounts, list) or len(accounts) != 1:
            raise Unread("the token does not name exactly one account.")
        account = accounts[0]["id"]
    if not re.fullmatch(r"[0-9a-f]{32}", account):
        raise Unread("the account id is not readable.")
    before = look()
except Unread as error:
    stop("Nothing was changed: " + str(error))
except (KeyError, TypeError):
    stop("Nothing was changed: no readable answer from Cloudflare.")

# 3. Say it, and stop if anything but the times could change.
say("release " + tags[0] + ", commit " + commit + ", Worker " + worker)
show("times now", before["times"])
show("times in wrangler.jsonc of this commit", planned)
show("added", [cron for cron in planned if cron not in before["times"]])
show("removed", [cron for cron in before["times"] if cron not in planned])
if before["domains"] != domains:
    stop("Nothing was changed: the custom domains at Cloudflare are not the ones in wrangler.jsonc, and this command would replace them.")
if not before["domain settings"]:
    stop("Nothing was changed: a custom domain is turned off or has previews at Cloudflare, and this command would reset that.")
if before["workers.dev"] or before["previews"]:
    stop("Nothing was changed: workers.dev or its previews are on at Cloudflare, and this command would turn them off.")
if before["times"] == sorted(planned):
    say("Nothing to do: these times stand there already.")
    sys.exit(0)
if not os.path.isdir(os.path.join(root, ".open-next", "assets")):
    stop("Nothing was changed: this checkout is not built (.open-next/assets), and Wrangler would refuse.")

# 4. The one command. Not a terminal, so Wrangler asks nothing; the questions it would ask are settled above.
inherit = ("PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "CLOUDFLARE_API_TOKEN")
env = {k: os.environ[k] for k in inherit if k in os.environ}
env.update(CLOUDFLARE_ENV="production", CLOUDFLARE_ACCOUNT_ID=account)
clean, output = False, b""
# Wrangler starts a second process. Both are one group, so that neither can still write after the times were read back.
def interrupt(*unused):
    raise KeyboardInterrupt
for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(name, interrupt)
try:
    child = subprocess.Popen([node_bin, wrangler_js, "triggers", "deploy", "--config", os.path.join(root, "wrangler.jsonc"),
                              "--env-file", "/dev/null", "--env", "production"], stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, start_new_session=True)
except OSError:
    stop("Nothing was changed: Wrangler did not start.")
written = True
ended = ""
try:
    output = child.communicate(timeout=limit)[0]
    clean = child.returncode == 0
except (subprocess.TimeoutExpired, KeyboardInterrupt) as reason:
    ended = "Wrangler was stopped: " + ("interrupted." if isinstance(reason, KeyboardInterrupt) else "no end within its time.")
for name in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(name, signal.SIG_IGN)
try:
    os.killpg(child.pid, signal.SIGKILL)
except OSError:
    pass
if ended:
    output = child.communicate()[0]
tell(sys.stdout, output.decode("utf-8", "replace").replace(account, "<account>").replace(env["CLOUDFLARE_API_TOKEN"], "<token>").rstrip("\n"))
if ended:
    say(ended)

# 5. Read it back, also after an error: Wrangler sends the times beside the domains, so one can arrive without the other.
after = None
for attempt in range(3):
    if attempt:
        time.sleep(2)
    try:
        after = look()
    except Unread as error:
        reason = str(error)
        continue
    if after["times"] == sorted(planned):
        break
if after is None:
    stop("Wrangler has run, but the times could not be read back: " + reason + " Read them before anything else.", 3)
show("times now, read back", after["times"])
wrong = []
if after["times"] != sorted(planned):
    wrong.append("the times are not the planned ones")
wrong += [key + " changed" for key in ("domains", "domain settings", "workers.dev", "previews") if after[key] != before[key]]
if wrong:
    stop("Not as planned: " + "; ".join(wrong) + ". Stop and look.", 3)
if not clean:
    stop("The times stand as planned and the domains are as before, but Wrangler did not end cleanly. Read its output.", 3)
say("Done: the times are the ones in wrangler.jsonc of this commit. Domains, workers.dev and previews are as before.")
' "$git_bin" "$root" "$node_bin" "$wrangler_js" "$cloudflare_api" "$triggers_seconds"
fi
if [ "${args[0]}" = rollback ]; then exec </dev/null; fi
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
