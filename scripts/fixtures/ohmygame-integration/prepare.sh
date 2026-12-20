#!/usr/bin/env bash
set -euo pipefail

# The optional mode is absent from a clean checkout. Only the integration tests
# need these upstream daemon entry points and the blank story template.
fixture=scripts/fixtures/ohmygame-integration
revision=$(node -p "require('./third_party/ohmygame-source/source.json').revision")
[[ "$revision" == "f353687d74adb31044cbeaae5d7a16615be24253" ]]
root="apps/pi-web/runtime/ohmygame-source/$revision"
archive=$(mktemp)
trap 'rm -f -- "$archive"' EXIT

# GitHub's source archive differs from the installer archive in source.json.
curl --fail --silent --show-error --location --retry 3 \
  "https://codeload.github.com/WhiteTowerAI/ohmygame/tar.gz/$revision" -o "$archive"
echo "ef157c724bdb07fcc5303721b35f6c04ddea660633070b826981624bd781ced2  $archive" | sha256sum --check

mkdir -p "$(dirname "$root")"
mkdir "$root"
tar -xzf "$archive" -C "$root" --strip-components=1 \
  "ohmygame-$revision/src/daemon" "ohmygame-$revision/src/shared" \
  "ohmygame-$revision/src/story-web" "ohmygame-$revision/scripts/build-story-web.mjs" \
  "ohmygame-$revision/packages/sdk" "ohmygame-$revision/packages/server" "ohmygame-$revision/packages/games"
cp "$fixture/package.json" "$fixture/package-lock.json" "$root/"
npm ci --prefix "$root" --ignore-scripts --no-audit --no-fund
node "$fixture/compile.mjs" "$root"
node --experimental-strip-types "$root/scripts/build-story-web.mjs"
