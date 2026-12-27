#!/usr/bin/env bash
set -euo pipefail

# llmpipe v2 zero-sudo installer & clean uninstaller
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall

REPO_URL="${LLMPIPE_REPO:-https://github.com/listen-hai/llmpipe.git}"
REF="${LLMPIPE_REF:-main}"
LLMPIPE_HOME="${LLMPIPE_HOME:-$HOME/.llmpipe}"
APP_DIR="$LLMPIPE_HOME/app"
BIN_DIR="$HOME/.local/bin"
BIN_LINK="$BIN_DIR/llmpipe"

uninstall_llmpipe() {
  echo ""
  echo "llmpipe — Clean Uninstall"
  echo "-------------------------"

  # Stop any running llmpipe gateway processes started from our install dir
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$APP_DIR/dist/cli.js" 2>/dev/null || true
  fi

  if [ -L "$BIN_LINK" ] || [ -f "$BIN_LINK" ]; then
    rm -f "$BIN_LINK"
    echo "✓ Removed $BIN_LINK"
  else
    echo "- Not present: $BIN_LINK"
  fi

  if command -v pnpm >/dev/null 2>&1; then
    pnpm remove -g llmpipe >/dev/null 2>&1 || true
  fi
  if command -v npm >/dev/null 2>&1; then
    npm uninstall -g llmpipe >/dev/null 2>&1 || true
  fi

  if [ -d "$LLMPIPE_HOME" ]; then
    rm -rf "$LLMPIPE_HOME"
    echo "✓ Removed $LLMPIPE_HOME"
  else
    echo "- Not present: $LLMPIPE_HOME"
  fi

  echo ""
  echo "✓ llmpipe cleanly removed (your ~/.codex, ~/.claude, and Antigravity logins were untouched)."
  exit 0
}

for arg in "$@"; do
  case "$arg" in
    --uninstall|-u)
      uninstall_llmpipe
      ;;
  esac
done

echo ""
echo "Installing llmpipe v2 (zero-sudo, isolated under $LLMPIPE_HOME)..."

# 1. Verify Node.js >= 22
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required." >&2
  echo "Install it via Homebrew (brew install node) or https://nodejs.org/ and re-run." >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found $(node -v))." >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi

# 2. Clone or update into ~/.llmpipe/app
mkdir -p "$LLMPIPE_HOME" "$BIN_DIR"
chmod 700 "$LLMPIPE_HOME"

if [ -d "$APP_DIR/.git" ]; then
  echo "Updating existing installation in $APP_DIR..."
  git -C "$APP_DIR" fetch --depth 1 origin "$REF"
  git -C "$APP_DIR" reset --hard "origin/$REF"
else
  rm -rf "$APP_DIR"
  git clone --depth 1 --branch "$REF" "$REPO_URL" "$APP_DIR"
fi

# 3. Install dependencies and build
cd "$APP_DIR"
if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile
  pnpm build
else
  npm install
  npm run build
fi

# 4. Symlink ~/.local/bin/llmpipe (never edits shell rc files automatically)
ln -sf "$APP_DIR/dist/cli.js" "$BIN_LINK"
chmod +x "$APP_DIR/dist/cli.js"

echo ""
echo "✓ Installed llmpipe to $BIN_LINK"

case ":$PATH:" in
  *":$BIN_DIR:"*)
    ;;
  *)
    echo ""
    echo "Note: $BIN_DIR is not in your PATH yet. Add this line to your shell profile (~/.zshrc or ~/.bashrc):"
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

echo ""
echo "Quick start:"
echo "  llmpipe serve --tui    # Start gateway with live quota & traffic TUI (reuses existing logins)"
echo "  llmpipe init           # Optional: configure Mode B workspaces & defaults"
echo "  llmpipe uninstall      # Clean zero-residue uninstall anytime"
echo ""
