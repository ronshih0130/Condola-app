#!/usr/bin/env bash
# Rebuild public/line-liff-sdk.js from LINE's official @line/liff (Ron 2026-11-28: "Yes, add SDK";
# PLT-34-AC4 one-LIFF entry). Inputs are pinned by scripts/liff-sdk/package-lock.json (exact @line/liff
# and esbuild, with integrity). `npm ci --ignore-scripts` runs in an isolated temp copy, so the shared
# node_modules is never touched and no lifecycle script runs. The output is committed; review its diff
# whenever the lockfile changes.
set -euo pipefail
cd "$(dirname "$0")/.."
LIFF_VERSION="2.32.0"
LIFF_INTEGRITY="sha512-fMNXNCkSjmH+ZVvQmb9P8eoGcx8LH2uf76+kwVdxvTt4TnWlF3UffKzeSdxvIjXvSVTYZIqHvfsROrEtqAcmUQ=="
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cp scripts/liff-sdk/package.json scripts/liff-sdk/package-lock.json "$tmp/"
( cd "$tmp" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null )
got="$(node -e "const l=require('$tmp/package-lock.json');const p=l.packages['node_modules/@line/liff'];console.log(p.version+' '+p.integrity)")"
[ "$got" = "$LIFF_VERSION $LIFF_INTEGRITY" ] || { echo "build-liff-sdk: lockfile does not pin @line/liff@${LIFF_VERSION} with the reviewed integrity" >&2; exit 1; }
printf "export { default } from '@line/liff';\n" > "$tmp/entry.mjs"
# esbuild ships a native binary in an optional dependency; with --ignore-scripts it is resolved directly.
# Unset ESBUILD_BINARY_PATH so the launcher cannot be pointed at a different binary.
env -u ESBUILD_BINARY_PATH "$tmp/node_modules/.bin/esbuild" "$tmp/entry.mjs" --bundle --format=esm --platform=browser --target=es2019 --minify \
  --legal-comments=eof --log-level=warning --outfile="$tmp/out.js"
{ printf '/* LINE LIFF SDK @line/liff@%s (%s), bundled by scripts/build-liff-sdk.sh. Do not edit by hand. */\n' "$LIFF_VERSION" "$LIFF_INTEGRITY"; cat "$tmp/out.js"; } > public/line-liff-sdk.js
echo "built public/line-liff-sdk.js ($(wc -c < public/line-liff-sdk.js | tr -d ' ') bytes) from @line/liff@${LIFF_VERSION}"
