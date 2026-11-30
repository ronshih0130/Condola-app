#!/bin/sh
# LPQ-77: the system Google Chrome for mounted (Playwright) unit tests when Playwright's own Chromium is not installed.
# On macOS, every launch of the installed Chrome first clones the whole app bundle into a fresh per-launch temp
# directory (feature MacAppCodeSignClone), which the system must then code-sign-validate again. Under load that turns
# a sub-second launch into tens of seconds or a dyld "library load denied by system policy" abort, and a killed run
# leaves the multi-GB clone behind. This wrapper only adds MacAppCodeSignClone to Playwright's own --disable-features
# list (Chrome honours only the last --disable-features switch, so a second switch would drop Playwright's list), then
# execs Chrome in place: same pid and pipes, every other argument unchanged.
chrome="${MOUNTED_CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
found=0
n=$#
while [ "$n" -gt 0 ]; do
  arg=$1; shift; n=$((n - 1))
  case $arg in
    --disable-features=*) arg="$arg,MacAppCodeSignClone"; found=1 ;;
  esac
  set -- "$@" "$arg"
done
if [ "$found" -eq 0 ]; then set -- "$@" --disable-features=MacAppCodeSignClone; fi
exec "$chrome" "$@"
