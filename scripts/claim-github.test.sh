#!/usr/bin/env bash
# Isolated claim.sh checks. Uses temporary repositories only. Does not read or write live ops-lock.
set -euo pipefail
# This process must not inherit the operator URL rewrite. The assertions set
# remote URLs themselves. claim.sh is not changed to ignore that rewrite.
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null
export GIT_ALLOW_PROTOCOL=file
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL
unset CLAIM_EVIDENCE CLAIM_FENCE_EVIDENCE CLAIM_PHASE
unset CLAIM_TEST_ANY_REMOTE CLAIM_RESOURCE CLAIM_STOPPED CLAIM_HOST_LABEL
root=$(cd "$(dirname "$0")/.." && pwd)
claim="$root/scripts/claim.sh"
real_git=$(command -v git)
# Capture actual values before lifecycle installs its PATH stubs.
real_host=$(hostname)
real_node=$(uname -n)
real_user=$(id -un)
fail() { printf 'claim-github.test: %s\n' "$*" >&2; exit 1; }

new_session() {
  if command -v uuidgen >/dev/null 2>&1; then uuidgen; else cat /proc/sys/kernel/random/uuid; fi
}

new_repo() {
  local dir=$1
  mkdir -p "$dir/src"
  "$real_git" init -q -b main "$dir/src"
  "$real_git" -C "$dir/src" config user.email zz-private@example.invalid
  "$real_git" -C "$dir/src" config user.name 'Zz Private'
  printf 'handoff\n' >"$dir/src/HANDOFF.md"
  "$real_git" -C "$dir/src" add HANDOFF.md
  "$real_git" -C "$dir/src" commit -q -m init
  "$real_git" init -q --bare "$dir/remote.git"
  "$real_git" -C "$dir/src" remote add origin "$dir/remote.git"
  "$real_git" -C "$dir/src" push -q origin main
}

assert_rejects() {
  local url=$1
  local needle=$2
  local secret=${3:-}
  local dir err
  dir=$(mktemp -d)
  new_repo "$dir"
  "$real_git" -C "$dir/src" remote set-url origin "$url"
  "$real_git" -C "$dir/src" remote set-url --push origin "$url"
  set +e
  err=$(cd "$dir/src" && bash "$claim" status 2>&1)
  set -e
  grep -q -- "$needle" <<<"$err" || fail "expected [$needle] for url class, got [$err]"
  if [[ -n "$secret" ]] && grep -q -- "$secret" <<<"$err"; then
    fail "rejection printed an embedded credential"
  fi
  rm -rf "$dir"
}

assert_rejects "https://origin.cursor.com/ron-shih/condola-app.git" "origin fetch must target GitHub"
assert_rejects "https://github.com/other/Condola-app.git" "origin fetch must target GitHub"
assert_rejects "https://x-access-token:super-secret-token@github.com/ronshih0130/Condola-app.git" "no embedded credentials" "super-secret-token"

accept_url() {
  local url=$1
  local dir bin err
  dir=$(mktemp -d)
  bin="$dir/bin"
  mkdir -p "$bin"
  cat >"$bin/git" <<EOF
#!/bin/bash
if [[ "\$1" == ls-remote && "\$2" == --exit-code ]]; then
  exit 2
fi
exec "$real_git" "\$@"
EOF
  chmod +x "$bin/git"
  new_repo "$dir"
  "$real_git" -C "$dir/src" remote set-url origin "$url"
  "$real_git" -C "$dir/src" remote set-url --push origin "$url"
  set +e
  err=$(cd "$dir/src" && PATH="$bin:$PATH" bash "$claim" status 2>&1)
  set -e
  grep -q "ops-lock is absent" <<<"$err" || fail "allowed url was not accepted: [$err]"
  grep -q "Cursor Origin" <<<"$err" && fail "still mentions Cursor Origin"
  rm -rf "$dir"
}

accept_url "https://github.com/ronshih0130/Condola-app"
accept_url "https://github.com/ronshih0130/Condola-app.git"
accept_url "git@github.com:ronshih0130/Condola-app.git"
accept_url "ssh://git@github.com/ronshih0130/Condola-app.git"

check_labels() (
  local dir=$1 label err
  mkdir -p "$dir/bin"
  cd "$dir"
  export PATH="$dir/bin:$PATH"
  cat >bin/git <<'EOF'
#!/bin/bash
touch git-called
exit 1
EOF
  chmod +x bin/git
  expect_bad_label() {
    if err=$(bash "$claim" "$@" 2>&1); then fail "$1 accepted a missing or invalid label"; fi
    [[ ! -e git-called ]] || fail "$1 ran git before validating CLAIM_HOST_LABEL"
    [[ "$err" == *CLAIM_HOST_LABEL* ]] || fail "$1 did not explain the label requirement"
  }
  expect_bad_label acquire repo B FixtureOwner
  expect_bad_label renew
  expect_bad_label release
  expect_bad_label break fixture
  for label in Upper-Host a 123456789012345678901234567890123 mac_a 'mac a'; do
    export CLAIM_HOST_LABEL="$label"
    expect_bad_label acquire repo B FixtureOwner
  done
)

check_history() (
  local session=$2 rev path count=0 identity
  local ref=refs/heads/ops-lock
  local expected='condola-ops ops@users.noreply.github.com'
  cd "$1/remote.git"
  : >"$1/history"
  "$real_git" log --format='%an %ae %cn %ce' "$ref" >"$1/identities"
  "$real_git" rev-list --reverse "$ref" >"$1/revisions"
  while read -r rev; do
    count=$((count + 1))
    # Raw commit includes the complete message and both identity headers.
    "$real_git" cat-file commit "$rev" >>"$1/history"
    "$real_git" ls-tree -r --name-only "$rev" >"$1/paths"
    [[ -s "$1/paths" ]] || fail "empty tree at generation $count"
    while IFS= read -r path; do
      "$real_git" cat-file blob "$rev:$path" >>"$1/history"
    done <"$1/paths"
    "$real_git" show "$rev:ops/LOCK" >"$1/record"
    grep -Fxq "generation=$count" "$1/record" || fail "unexpected generation $count"
    grep -Fxq 'host=mac-a' "$1/record" || fail "wrong host at generation $count"
    grep -Fxq "actor=mac-a/$session" "$1/record" || fail "wrong actor at generation $count"
  done <"$1/revisions"
  [[ "$count" == 3 ]] || fail "expected acquire, renew and release history"
  [[ -s "$1/history" ]] || fail "empty ops-lock privacy corpus"
  # Read a file directly. A short-circuiting grep must not mask a match via SIGPIPE.
  if LC_ALL=C grep -Fq -e zz-private-host-7731 -e zz-private-node-7731 -e zzprivuser7731 \
      -e 'Zz Private' -e zz-private@example.invalid -e "$real_host" -e "$real_node" \
      -e "$HOSTNAME" -e "$real_user" -e "$HOME" -e "$1" "$1/history"; then
    fail "private identity in ops-lock history"
  else
    [[ $? == 1 ]] || fail "could not scan ops-lock history"
  fi
  [[ $(wc -l <"$1/identities") -eq 3 ]] || fail "expected three commit identities"
  while IFS= read -r identity; do
    [[ "$identity" == "$expected $expected" ]] || fail "unexpected ops-lock author or committer"
  done <"$1/identities"
)

lifecycle() {
  local dir=$1
  local session=$2
  local base=(env CLAIM_TEST_ANY_REMOTE=YES CONDOLA_SESSION_ID="$session" CONDOLA_MODEL=test)
  new_repo "$dir"
  mkdir -p "$dir/bin"
  cat >"$dir/bin/hostname" <<'EOF'
#!/bin/bash
echo called >>"$HOSTNAME_LOG"
echo zz-private-host-7731
EOF
  cat >"$dir/bin/id" <<'EOF'
#!/bin/bash
echo zzprivuser7731
EOF
  cat >"$dir/bin/uname" <<'EOF'
#!/bin/bash
echo zz-private-node-7731
EOF
  chmod +x "$dir/bin/hostname" "$dir/bin/id" "$dir/bin/uname"
  local -x PATH="$dir/bin:$PATH" HOSTNAME_LOG="$dir/hostname.log"
  [[ $(hostname) == zz-private-host-7731 && $(uname -n) == zz-private-node-7731 && $(id -un) == zzprivuser7731 ]] || fail "privacy stubs inactive"
  [[ -s "$HOSTNAME_LOG" ]] || fail "hostname stub did not record probe"
  : >"$HOSTNAME_LOG"
  (cd "$dir/src" && "${base[@]}" CLAIM_BOOTSTRAP=YES bash "$claim" acquire repo B FixtureOwner >/dev/null)
  [[ -s "$HOSTNAME_LOG" ]] || fail "acquire did not check who against hostname"
  : >"$HOSTNAME_LOG"
  local status_out
  status_out=$(cd "$dir/src" && unset CLAIM_HOST_LABEL && CLAIM_TEST_ANY_REMOTE=YES bash "$claim" status)
  grep -q 'effective=ACTIVE' <<<"$status_out" || fail "acquire did not become ACTIVE"
  [[ ! -s "$HOSTNAME_LOG" ]] || fail "status called hostname"
  local other
  other=$(new_session)
  if (cd "$dir/src" && CLAIM_TEST_ANY_REMOTE=YES CONDOLA_SESSION_ID="$other" bash "$claim" acquire repo B OtherOwner >/dev/null 2>&1); then
    fail "second session acquired a held lock"
  fi
  if (cd "$dir/src" && "${base[@]}" CLAIM_HOST_LABEL=box bash "$claim" renew >/dev/null 2>&1); then
    fail "another host renewed with the same session and receipt"
  fi
  (cd "$dir/src" && "${base[@]}" bash "$claim" renew >/dev/null)
  local gen
  gen=$("$real_git" -C "$dir/src" fetch -q origin ops-lock && "$real_git" -C "$dir/src" show FETCH_HEAD:ops/LOCK | awk -F= '$1=="generation"{print $2}')
  [[ "$gen" == 2 ]] || fail "renew did not advance generation to 2 (got $gen)"
  if (cd "$dir/src" && "${base[@]}" bash "$claim" release >/dev/null 2>&1); then
    fail "release succeeded without CLAIM_STOPPED"
  fi
  (cd "$dir/src" && "${base[@]}" CLAIM_STOPPED=YES CLAIM_EVIDENCE=fixture bash "$claim" release >/dev/null)
  status_out=$(cd "$dir/src" && CLAIM_TEST_ANY_REMOTE=YES bash "$claim" status)
  grep -q 'effective=RELEASED' <<<"$status_out" || fail "release did not become RELEASED"
  check_history "$dir" "$session"

  # Invalid public text must fail before any ownership or interactive break checks.
  expect_private_rejection() {
    local err
    if err=$(cd "$dir/src" && "${base[@]}" "$@" 2>&1); then fail "accepted private text"; fi
    [[ "$err" == *PUBLIC* ]] || fail "missing public text warning for $1"
  }
  local value
  for value in 'prefix@domain' 'ref=/Users/test' 'ref=/home/test' 'ref=zz-private-host-7731-end'; do
    expect_private_rejection bash "$claim" acquire repo B "$value"
    expect_private_rejection CLAIM_EVIDENCE="$value" bash "$claim" renew
    expect_private_rejection CLAIM_FENCE_EVIDENCE=fixture bash "$claim" break "$value"
    expect_private_rejection CLAIM_FENCE_EVIDENCE="$value" bash "$claim" break fixture
  done
}

life=$(mktemp -d)
check_labels "$life/labels"
export CLAIM_HOST_LABEL=mac-a
session=$(new_session)
lifecycle "$life" "$session"

# A failed ops-lock push must not be retried and must not create the ref.
cas=$(mktemp -d)
casbin="$cas/bin"
mkdir -p "$casbin"
cat >"$casbin/git" <<EOF
#!/bin/bash
if [[ "\$1" == push ]]; then
  exit 1
fi
exec "$real_git" "\$@"
EOF
chmod +x "$casbin/git"
new_repo "$cas"
set +e
cas_err=$(cd "$cas/src" && PATH="$casbin:$PATH" CLAIM_TEST_ANY_REMOTE=YES CLAIM_BOOTSTRAP=YES CONDOLA_SESSION_ID="$(new_session)" bash "$claim" acquire repo B FixtureOwner 2>&1)
cas_rc=$?
set -e
[[ "$cas_rc" -ne 0 ]] || fail "forced push failure still acquired"
grep -q "CAS failed" <<<"$cas_err" || fail "missing CAS failure: [$cas_err]"
if "$real_git" -C "$cas/remote.git" rev-parse --verify --quiet refs/heads/ops-lock >/dev/null; then
  fail "failed CAS still published ops-lock"
fi

# Stale renewal does not make the lock available to someone else.
stale=$(mktemp -d)
stale_session=$(new_session)
new_repo "$stale"
(cd "$stale/src" && CLAIM_TEST_ANY_REMOTE=YES CONDOLA_SESSION_ID="$stale_session" CLAIM_BOOTSTRAP=YES bash "$claim" acquire repo B FixtureOwner >/dev/null)
"$real_git" clone -q --branch ops-lock "$stale/remote.git" "$stale/lock"
awk -F= 'BEGIN{OFS="="} $1=="renewed_epoch_seconds"{$2=1} {print}' "$stale/lock/ops/LOCK" >"$stale/lock/ops/LOCK.new"
mv "$stale/lock/ops/LOCK.new" "$stale/lock/ops/LOCK"
"$real_git" -C "$stale/lock" config user.email test@example.com
"$real_git" -C "$stale/lock" config user.name test
"$real_git" -C "$stale/lock" add ops/LOCK
"$real_git" -C "$stale/lock" commit -q -m 'fixture stale renewal'
"$real_git" -C "$stale/lock" push -q origin HEAD:ops-lock --force-with-lease
stale_status=$(cd "$stale/src" && CLAIM_TEST_ANY_REMOTE=YES bash "$claim" status)
grep -q 'effective=SUSPECT' <<<"$stale_status" || fail "stale claim was not SUSPECT: [$stale_status]"
if (cd "$stale/src" && CLAIM_TEST_ANY_REMOTE=YES CONDOLA_SESSION_ID="$(new_session)" bash "$claim" acquire repo B OtherOwner >/dev/null 2>&1); then
  fail "SUSPECT lock was taken by another session"
fi

# Renew a current claim with two released legacy siblings. Keep every other field.
for name in PROD_LOCK STAGING_LOCK; do
  file="$stale/lock/ops/$name"
  sed -e 's/^host=.*/host=-/' -e 's/^actor=.*/actor=-/' "$file" >"$stale/$name.expected"
  if [[ "$name" == PROD_LOCK ]]; then
    sed "s/^host=.*/host=vm-123/;s|^actor=.*|actor=user@vm-123/$stale_session|" "$file" >"$file.new"
  else
    sed 's/^host=.*/host=Old-Box.local/' "$file" >"$file.new"
  fi
  mv "$file.new" "$file"
done
"$real_git" -C "$stale/lock" commit -qm 'fixture released legacy records' -- ops
"$real_git" -C "$stale/lock" push -q origin HEAD:ops-lock
(cd "$stale/src" && CLAIM_TEST_ANY_REMOTE=YES CONDOLA_SESSION_ID="$stale_session" bash "$claim" renew >/dev/null)
"$real_git" -C "$stale/lock" pull -q --ff-only origin ops-lock
for name in PROD_LOCK STAGING_LOCK; do
  cmp "$stale/$name.expected" "$stale/lock/ops/$name" || fail "wrong released fields for $name"
done

# Preserve the original session and receipt. Even a valid-looking VM name
# predates labels when the stored actor is user@host/session.
expect_legacy() {
  local session_id=$1 err
  shift
  if err=$(cd "$stale/src" && CLAIM_TEST_ANY_REMOTE=YES CLAIM_HOST_LABEL=box CONDOLA_SESSION_ID="$session_id" \
      CLAIM_STOPPED=YES CLAIM_EVIDENCE=fixture bash "$claim" "$@" 2>&1); then
    fail "$1 accepted a legacy claim"
  fi
  [[ "$err" == *'repo is held by a pre-label claim'*'previous claim.sh on the holding host before upgrading'*'break'*Ron* ]] ||
    fail "missing legacy host guidance for $1"
}
for legacy_host in Old-Box.local vm-123; do
  file="$stale/lock/ops/LOCK"
  actor="mac-a/$stale_session"
  if [[ "$legacy_host" == vm-123 ]]; then actor="user@$legacy_host/$stale_session"; fi
  sed "s/^host=.*/host=$legacy_host/;s|^actor=.*|actor=$actor|" "$file" >"$file.new"
  mv "$file.new" "$file"
  "$real_git" -C "$stale/lock" commit -qm 'fixture legacy host' -- ops/LOCK
  "$real_git" -C "$stale/lock" push -q origin HEAD:ops-lock
  expect_legacy "$stale_session" renew
  expect_legacy "$stale_session" release
  expect_legacy "$(new_session)" acquire repo B OtherOwner
done

rm -rf "$life" "$cas" "$stale"
printf 'claim-github-ok\n'
