#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

"$REPO_ROOT/scripts/build-app.sh"

VERSION="$(sed -n 's/^version = "\([^"]*\)"/\1/p' Cargo.toml | head -n 1)"
ARCH="$(uname -m)"
DMG_NAME="LLMPipe-${VERSION}-${ARCH}.dmg"
DMG_PATH="$REPO_ROOT/dist/${DMG_NAME}"
SHA_PATH="${DMG_PATH}.sha256"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp -R "$REPO_ROOT/dist/LLMPipeBar.app" "$STAGE/LLMPipeBar.app"
cp "$REPO_ROOT/LICENSE" "$STAGE/LICENSE"
ln -s /Applications "$STAGE/Applications"

rm -f "$DMG_PATH" "$SHA_PATH"

echo "Creating DMG: $DMG_PATH..."
hdiutil create \
  -volname "LLMPipe" \
  -srcfolder "$STAGE" \
  -ov \
  -format UDZO \
  "$DMG_PATH"

(
  cd "$REPO_ROOT/dist"
  shasum -a 256 "$DMG_NAME" > "${DMG_NAME}.sha256"
)

echo "Built: $DMG_PATH"
cat "$SHA_PATH"
