#!/usr/bin/env bash
# Rebuild public/line-liff-sdk.js from LINE's official @line/liff at a pinned version (Ron 2026-11-28:
# "Yes, add SDK"; PLT-34-AC4 one-LIFF entry). Installs in an isolated temp dir with lifecycle scripts
# disabled, so the shared node_modules is never touched, then bundles a same-origin ES module whose default
# export is the LIFF SDK. The output is committed; review its diff when bumping LIFF_VERSION.
set -euo pipefail
cd "$(dirname "$0")/.."
LIFF_VERSION="2.32.0"
LIFF_INTEGRITY="sha512-fMNXNCkSjmH+ZVvQmb9P8eoGcx8LH2uf76+kwVdxvTt4TnWlF3UffKzeSdxvIjXvSVTYZIqHvfsROrEtqAcmUQ=="
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
( cd "$tmp" && npm init -y >/dev/null && npm install --ignore-scripts --no-audit --no-fund --save-exact "@line/liff@${LIFF_VERSION}" >/dev/null )
got="$(node -e "const l=require('$tmp/package-lock.json');console.log(l.packages['node_modules/@line/liff'].integrity)")"
[ "$got" = "$LIFF_INTEGRITY" ] || { echo "build-liff-sdk: integrity mismatch for @line/liff@${LIFF_VERSION}" >&2; exit 1; }
printf "export { default } from '@line/liff';\n" > "$tmp/entry.mjs"
npx esbuild "$tmp/entry.mjs" --bundle --format=esm --platform=browser --target=es2019 --minify --legal-comments=eof \
  --resolve-extensions=.mjs,.js --log-level=warning --outfile="$tmp/out.js"
{ printf '/* LINE LIFF SDK @line/liff@%s (%s), bundled by scripts/build-liff-sdk.sh. Do not edit by hand. */\n' "$LIFF_VERSION" "$LIFF_INTEGRITY"; cat "$tmp/out.js"; } > public/line-liff-sdk.js
echo "built public/line-liff-sdk.js ($(wc -c < public/line-liff-sdk.js) bytes) from @line/liff@${LIFF_VERSION}"
