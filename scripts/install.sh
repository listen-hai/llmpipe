#!/usr/bin/env bash
set -euo pipefail

# llmpipe zero-sudo installer & clean uninstaller
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall

REPO_URL="${LLMPIPE_REPO:-https://github.com/listen-hai/llmpipe.git}"
REF="${LLMPIPE_REF:-main}"
LLMPIPE_HOME="${LLMPIPE_HOME:-$HOME/.llmpipe}"
APP_DIR="$LLMPIPE_HOME/app"
BIN_DIR="$HOME/.local/bin"
BIN_LINK="$BIN_DIR/llmpipe"

stop_running_gateway() {
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$APP_DIR/dist/cli.js" 2>/dev/null || true
    pkill -f "$BIN_LINK" 2>/dev/null || true
    # Brief settle window so exiting daemon flushes cleanup before file removal
    sleep 0.3
  fi
}

uninstall_llmpipe() {
  echo ""
  echo "llmpipe — Clean Uninstall"
  echo "-------------------------"

  # Remove user-level autostart service (macOS launchd / Linux systemd --user)
  local launchd_plist="$HOME/Library/LaunchAgents/com.llmpipe.gateway.plist"
  if [ -f "$launchd_plist" ]; then
    if command -v launchctl >/dev/null 2>&1; then
      launchctl bootout "gui/$(id -u)/com.llmpipe.gateway" 2>/dev/null || true
      launchctl disable "gui/$(id -u)/com.llmpipe.gateway" 2>/dev/null || true
    fi
    rm -f "$launchd_plist"
    echo "✓ Removed $launchd_plist"
  fi
  local systemd_unit="$HOME/.config/systemd/user/llmpipe.service"
  if [ -f "$systemd_unit" ]; then
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now llmpipe.service 2>/dev/null || true
    fi
    rm -f "$systemd_unit"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload 2>/dev/null || true
    fi
    echo "✓ Removed $systemd_unit"
  fi

  stop_running_gateway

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

  # Safety (P0-1 / R8 P1-4): Only remove verified llmpipe-owned entries inside LLMPIPE_HOME
  local removed_any=0
  if [ -d "$LLMPIPE_HOME/app" ]; then
    if [ -f "$LLMPIPE_HOME/app/package.json" ] && grep -q '"name":[[:space:]]*"llmpipe"' "$LLMPIPE_HOME/app/package.json"; then
      rm -rf "$LLMPIPE_HOME/app"
      echo "✓ Removed $LLMPIPE_HOME/app"
      removed_any=1
    else
      echo "- Skipped $LLMPIPE_HOME/app (not a verified llmpipe installation)"
    fi
  fi
  if [ -d "$LLMPIPE_HOME/cwd" ]; then
    if rmdir "$LLMPIPE_HOME/cwd" 2>/dev/null; then
      echo "✓ Removed empty $LLMPIPE_HOME/cwd"
      removed_any=1
    else
      echo "- Kept $LLMPIPE_HOME/cwd (non-empty)"
    fi
  fi
  for file in config.json routing.json agent-token gateway.log; do
    if [ -e "$LLMPIPE_HOME/$file" ]; then
      rm -f "$LLMPIPE_HOME/$file"
      echo "✓ Removed $LLMPIPE_HOME/$file"
      removed_any=1
    fi
  done
  if [ -d "$LLMPIPE_HOME" ]; then
    if rmdir "$LLMPIPE_HOME" 2>/dev/null; then
      echo "✓ Removed empty directory $LLMPIPE_HOME"
    else
      echo "- Kept $LLMPIPE_HOME (contains unrelated files)"
    fi
  elif [ "$removed_any" -eq 0 ]; then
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
    --help|-h)
      echo "Usage: install.sh [--uninstall]"
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$arg' (supported: --uninstall, --help)" >&2
      exit 1
      ;;
  esac
done

echo ""
echo "Installing llmpipe (zero-sudo, isolated under $LLMPIPE_HOME)..."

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

# 2. Clone or update into ~/.llmpipe/app (refuse to delete non-git existing directories!)
mkdir -p "$LLMPIPE_HOME" "$BIN_DIR"
chmod 700 "$LLMPIPE_HOME"

if [ -d "$APP_DIR/.git" ]; then
  echo "Updating existing installation in $APP_DIR..."
  git -C "$APP_DIR" fetch --depth 1 origin "$REF"
  git -C "$APP_DIR" reset --hard FETCH_HEAD
elif [ -e "$APP_DIR" ]; then
  echo "Error: $APP_DIR already exists and is not a git repository; refusing to overwrite." >&2
  exit 1
else
  git clone --depth 1 --branch "$REF" "$REPO_URL" "$APP_DIR"
fi

# 3. Install dependencies and always rebuild dist/ on update
cd "$APP_DIR"
if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile
  pnpm run build
else
  npm install
  npm run build
fi

# 4. Symlink ~/.local/bin/llmpipe (never edits shell rc files automatically)
ln -sf "$APP_DIR/dist/cli.js" "$BIN_LINK"
chmod +x "$APP_DIR/dist/cli.js"

# Restart autostart service automatically if already enabled
if [ -f "$HOME/Library/LaunchAgents/com.llmpipe.gateway.plist" ] && command -v launchctl >/dev/null 2>&1; then
  launchctl kickstart -k "gui/$(id -u)/com.llmpipe.gateway" 2>/dev/null || true
elif [ -f "$HOME/.config/systemd/user/llmpipe.service" ] && command -v systemctl >/dev/null 2>&1; then
  systemctl --user restart llmpipe.service 2>/dev/null || true
fi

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
