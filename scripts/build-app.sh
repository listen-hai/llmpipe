#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

VERSION="$(sed -n 's/^version = "\([^"]*\)"/\1/p' Cargo.toml | head -n 1)"
if [ -z "$VERSION" ]; then
  echo "error: could not parse version from Cargo.toml" >&2
  exit 1
fi

echo "Building llmpipe v${VERSION} (Rust release)..."
cargo build --release --locked

RUST_BIN="$REPO_ROOT/target/release/llmpipe"
if [ ! -x "$RUST_BIN" ]; then
  echo "error: built Rust binary not found at $RUST_BIN" >&2
  exit 1
fi

echo "Building LLMPipeBar v${VERSION} (Swift release)..."
swift build --package-path app -c release

SWIFT_BIN_DIR="$(swift build --package-path app -c release --show-bin-path)"
SWIFT_BIN="$SWIFT_BIN_DIR/LLMPipeBar"
if [ ! -x "$SWIFT_BIN" ]; then
  echo "error: built Swift binary not found at $SWIFT_BIN" >&2
  exit 1
fi

APP_DIR="$REPO_ROOT/dist/LLMPipeBar.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

cp "$SWIFT_BIN" "$MACOS_DIR/LLMPipeBar"
chmod +x "$MACOS_DIR/LLMPipeBar"

cp "$RUST_BIN" "$RESOURCES_DIR/llmpipe"
chmod +x "$RESOURCES_DIR/llmpipe"

cp "$REPO_ROOT/LICENSE" "$RESOURCES_DIR/LICENSE"
cp "$REPO_ROOT/app/Resources/AppIcon.icns" "$RESOURCES_DIR/AppIcon.icns"

cat > "$CONTENTS_DIR/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>LLMPipe</string>
  <key>CFBundleExecutable</key>
  <string>LLMPipeBar</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.llmpipe.menubar</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>LLMPipeBar</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

echo "Signing $APP_DIR (ad-hoc)..."
codesign --force --sign - "$RESOURCES_DIR/llmpipe"
codesign --force --sign - "$APP_DIR"

echo "Built: $APP_DIR"
