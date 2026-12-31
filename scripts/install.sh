#!/usr/bin/env bash
set -euo pipefail

# llmpipe zero-sudo installer & clean uninstaller
# Default: downloads pre-bundled ~1 MB release tarball from GitHub Releases (no git / npm install / build needed).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --from-source
#   curl -fsSL https://raw.githubusercontent.com/listen-hai/llmpipe/main/scripts/install.sh | bash -s -- --uninstall

REPO_SLUG="${LLMPIPE_REPO_SLUG:-listen-hai/llmpipe}"
REPO_URL="${LLMPIPE_REPO:-https://github.com/${REPO_SLUG}.git}"
REF="${LLMPIPE_REF:-main}"
PINNED_VERSION="${LLMPIPE_VERSION:-}"
FROM_SOURCE="${LLMPIPE_FROM_SOURCE:-0}"
LLMPIPE_HOME="${LLMPIPE_HOME:-$HOME/.llmpipe}"
APP_DIR="$LLMPIPE_HOME/app"
RELEASES_DIR="$LLMPIPE_HOME/releases"
CURRENT_LINK="$LLMPIPE_HOME/current"
BIN_DIR="$HOME/.local/bin"
BIN_LINK="$BIN_DIR/llmpipe"
INSTALL_TMP_DIR=""

cleanup_tmp() {
  if [ -n "$INSTALL_TMP_DIR" ] && [ -d "$INSTALL_TMP_DIR" ]; then
    rm -rf "$INSTALL_TMP_DIR"
  fi
}
trap cleanup_tmp EXIT

stop_running_gateway() {
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$APP_DIR/dist/cli.js" 2>/dev/null || true
    pkill -f "$CURRENT_LINK/cli.mjs" 2>/dev/null || true
    pkill -f "$RELEASES_DIR/.*/cli.mjs" 2>/dev/null || true
    pkill -f "$BIN_LINK" 2>/dev/null || true
    sleep 0.3
  fi
}

is_llmpipe_dir() {
  local dir="$1"
  [ -f "$dir/package.json" ] && grep -q '"name":[[:space:]]*"llmpipe"' "$dir/package.json"
}

# R15 P0-1: Use rename(2) via Node so replacing a symlink-to-directory (`current`)
# is truly atomic on both macOS and Linux (unlike `mv -f`, which moves into the target dir!).
atomic_symlink() {
  local target="$1"
  local link_path="$2"
  local tmp_link="${link_path}.tmp.$$"
  rm -f "$tmp_link"
  ln -s "$target" "$tmp_link"
  node -e 'require("fs").renameSync(process.argv[1], process.argv[2])' "$tmp_link" "$link_path"
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  else
    node -e "const fs=require('fs'),c=require('crypto');console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$file"
  fi
}

uninstall_llmpipe() {
  echo ""
  echo "llmpipe — Clean Uninstall"
  echo "-------------------------"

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

  local removed_any=0
  if [ -L "$CURRENT_LINK" ]; then
    rm -f "$CURRENT_LINK"
    echo "✓ Removed $CURRENT_LINK"
    removed_any=1
  fi
  if [ -d "$RELEASES_DIR" ]; then
    for rel in "$RELEASES_DIR"/*; do
      [ -d "$rel" ] || continue
      if is_llmpipe_dir "$rel"; then
        rm -rf "$rel"
        echo "✓ Removed $rel"
        removed_any=1
      fi
    done
    if rmdir "$RELEASES_DIR" 2>/dev/null; then
      echo "✓ Removed empty $RELEASES_DIR"
    fi
  fi
  if [ -d "$APP_DIR" ]; then
    if is_llmpipe_dir "$APP_DIR"; then
      rm -rf "$APP_DIR"
      echo "✓ Removed $APP_DIR"
      removed_any=1
    else
      echo "- Skipped $APP_DIR (not a verified llmpipe installation)"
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
  for file in config.json routing.json agent-token gateway.log update.lock; do
    if [ -e "$LLMPIPE_HOME/$file" ]; then
      rm -f "$LLMPIPE_HOME/$file"
      echo "✓ Removed $LLMPIPE_HOME/$file"
      removed_any=1
    fi
  done
  for tmp in "$LLMPIPE_HOME"/.install-tmp.* "$LLMPIPE_HOME"/.update-tmp-* "$LLMPIPE_HOME"/upgrade-*.lock; do
    if [ -e "$tmp" ]; then
      rm -rf "$tmp"
      echo "✓ Removed $tmp"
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
  echo "✓ llmpipe cleanly removed (your ~/.codex, ~/.claude, Antigravity, Grok, and OpenCode logins were untouched)."
  exit 0
}

for arg in "$@"; do
  case "$arg" in
    --uninstall|-u)
      uninstall_llmpipe
      ;;
    --from-source)
      FROM_SOURCE="1"
      ;;
    --help|-h)
      echo "Usage: install.sh [--from-source] [--uninstall]"
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$arg' (supported: --from-source, --uninstall, --help)" >&2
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

mkdir -p "$LLMPIPE_HOME" "$BIN_DIR"
chmod 700 "$LLMPIPE_HOME"

resolve_release_tag() {
  if [ -n "$PINNED_VERSION" ]; then
    local normalized="$PINNED_VERSION"
    case "$normalized" in
      v*) ;;
      *) normalized="v$normalized" ;;
    esac
    if [[ ! "$normalized" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
      echo "Error: Invalid LLMPIPE_VERSION '$PINNED_VERSION' (expected semver like v1.0.0)." >&2
      exit 1
    fi
    echo "$normalized"
    return 0
  fi

  local meta http_code effective
  meta="$(curl -sSLI --max-time 15 -o /dev/null -w '%{http_code} %{url_effective}' "https://github.com/${REPO_SLUG}/releases/latest" 2>/dev/null || echo "000 ")"
  http_code="${meta%% *}"
  effective="${meta#* }"
  local tag="${effective##*/}"
  if [ "$http_code" = "200" ] && [[ "$effective" == *"/releases/tag/"* ]] && [[ "$tag" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
    echo "$tag"
    return 0
  fi
  # R18 P1-3: Distinguish "no releases published yet" (return 2) from network/5xx errors (return 1)
  if [ "$http_code" = "404" ] || { [ "$http_code" = "200" ] && [[ "$effective" == *"/releases" ]]; }; then
    return 2
  fi
  echo "Error: Failed to check latest GitHub Release (HTTP ${http_code}). Check network or pass --from-source." >&2
  return 1
}

install_from_release() {
  local tag="$1"
  local norm_tag="$tag"
  case "$norm_tag" in
    v*) ;;
    *) norm_tag="v$norm_tag" ;;
  esac
  local tar_name="llmpipe-${norm_tag}.tar.gz"
  local base_url="https://github.com/${REPO_SLUG}/releases/download/${tag}"

  INSTALL_TMP_DIR="$(mktemp -d "${LLMPIPE_HOME}/.install-tmp.XXXXXX")"

  echo "Downloading prebuilt bundle ${tar_name}..."
  curl -fsSL "${base_url}/${tar_name}" -o "${INSTALL_TMP_DIR}/${tar_name}" || {
    echo "Error: Failed to download ${tar_name} from ${base_url} (pass --from-source to build from git)." >&2
    exit 1
  }
  curl -fsSL "${base_url}/SHA256SUMS.txt" -o "${INSTALL_TMP_DIR}/SHA256SUMS.txt" || {
    echo "Error: Failed to download SHA256SUMS.txt for ${tar_name}." >&2
    exit 1
  }

  local expected_sha
  expected_sha="$(awk -v f="$tar_name" '{gsub(/^\*/, "", $2); n=split($2, p, "/"); if (p[n]==f) print tolower($1)}' "${INSTALL_TMP_DIR}/SHA256SUMS.txt" | head -n 1)"
  if [ -z "$expected_sha" ]; then
    echo "Error: SHA256SUMS.txt missing checksum for ${tar_name}." >&2
    exit 1
  fi
  local actual_sha
  actual_sha="$(compute_sha256 "${INSTALL_TMP_DIR}/${tar_name}")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    echo "Error: SHA-256 mismatch for ${tar_name} (expected ${expected_sha}, got ${actual_sha})." >&2
    exit 1
  fi
  echo "✓ Verified SHA-256 (${actual_sha:0:12}...)"

  local stage_dir="${INSTALL_TMP_DIR}/stage"
  mkdir -p "$stage_dir" "$RELEASES_DIR"
  tar -xzof "${INSTALL_TMP_DIR}/${tar_name}" -C "$stage_dir"
  if [ ! -f "${stage_dir}/cli.mjs" ] || [ -L "${stage_dir}/cli.mjs" ] || ! is_llmpipe_dir "$stage_dir"; then
    echo "Error: Release bundle ${tar_name} is malformed." >&2
    exit 1
  fi
  chmod +x "${stage_dir}/cli.mjs"

  local prev_dir=""
  if [ -L "$CURRENT_LINK" ]; then
    prev_dir="$(basename "$(readlink "$CURRENT_LINK")")"
  fi

  local final_dir="${RELEASES_DIR}/${norm_tag}"
  rm -rf "$final_dir"
  mv "$stage_dir" "$final_dir"
  atomic_symlink "$final_dir" "$CURRENT_LINK"
  atomic_symlink "${CURRENT_LINK}/cli.mjs" "$BIN_LINK"

  # Prune old releases (keep current + previous for rollback)
  for rel in "$RELEASES_DIR"/*; do
    [ -d "$rel" ] || continue
    local bname
    bname="$(basename "$rel")"
    if [ "$bname" != "$norm_tag" ] && [ "$bname" != "$prev_dir" ] && is_llmpipe_dir "$rel"; then
      rm -rf "$rel"
    fi
  done

  echo "✓ Installed prebuilt llmpipe ${norm_tag} to $BIN_LINK"
}

install_from_source() {
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required for source installation." >&2
    exit 1
  fi

  # R18 P1-3: Never follow symlinks or hard-reset dirty repositories
  if [ -L "$APP_DIR" ]; then
    echo "Error: $APP_DIR is a symlink; refusing to modify external repository." >&2
    exit 1
  fi
  if [ -d "$APP_DIR/.git" ]; then
    if [ -n "$(git -C "$APP_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
      echo "Error: $APP_DIR has uncommitted changes; commit/stash them or remove $APP_DIR before reinstalling." >&2
      exit 1
    fi
    echo "Updating existing source installation in $APP_DIR..."
    git -C "$APP_DIR" fetch --depth 1 origin "$REF"
    git -C "$APP_DIR" reset --hard FETCH_HEAD
  elif [ -e "$APP_DIR" ]; then
    echo "Error: $APP_DIR already exists and is not a git repository; refusing to overwrite." >&2
    exit 1
  else
    git clone --depth 1 --branch "$REF" "$REPO_URL" "$APP_DIR"
  fi

  cd "$APP_DIR"
  if command -v pnpm >/dev/null 2>&1; then
    pnpm install --frozen-lockfile
    pnpm run build
  else
    npm install --no-package-lock
    npm run build
  fi

  atomic_symlink "$APP_DIR/dist/cli.js" "$BIN_LINK"
  chmod +x "$APP_DIR/dist/cli.js"
  echo "✓ Installed llmpipe from source to $BIN_LINK"
}

INSTALLED_ENTRY=""
if [ "$FROM_SOURCE" = "1" ]; then
  install_from_source
  INSTALLED_ENTRY="$APP_DIR/dist/cli.js"
else
  if ! command -v curl >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then
    echo "Error: curl and tar are required (or pass --from-source to build from git)." >&2
    exit 1
  fi
  RESOLVED_TAG=""
  RESOLVE_RC=0
  RESOLVED_TAG="$(resolve_release_tag)" || RESOLVE_RC=$?
  if [ "$RESOLVE_RC" -eq 0 ] && [ -n "$RESOLVED_TAG" ]; then
    install_from_release "$RESOLVED_TAG"
    INSTALLED_ENTRY="${CURRENT_LINK}/cli.mjs"
  elif [ "$RESOLVE_RC" -eq 2 ] && [ -z "$PINNED_VERSION" ]; then
    echo "No published GitHub Release found yet — falling back to source install..."
    install_from_source
    INSTALLED_ENTRY="$APP_DIR/dist/cli.js"
  else
    exit 1
  fi
fi

# R15 P1-7: If autostart is enabled, rewrite service file when switching install types, then restart
LAUNCHD_PLIST="$HOME/Library/LaunchAgents/com.llmpipe.gateway.plist"
SYSTEMD_UNIT="$HOME/.config/systemd/user/llmpipe.service"
if [ -f "$LAUNCHD_PLIST" ]; then
  if [ -n "$INSTALLED_ENTRY" ] && ! grep -Fq "$INSTALLED_ENTRY" "$LAUNCHD_PLIST"; then
    "$BIN_LINK" autostart on >/dev/null 2>&1 || true
  elif command -v launchctl >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$(id -u)/com.llmpipe.gateway" 2>/dev/null || true
  fi
elif [ -f "$SYSTEMD_UNIT" ]; then
  if [ -n "$INSTALLED_ENTRY" ] && ! grep -Fq "$INSTALLED_ENTRY" "$SYSTEMD_UNIT"; then
    "$BIN_LINK" autostart on >/dev/null 2>&1 || true
  elif command -v systemctl >/dev/null 2>&1; then
    systemctl --user restart llmpipe.service 2>/dev/null || true
  fi
fi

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
echo "  llmpipe init           # Optional: configure Coding Agent workspaces & defaults"
echo "  llmpipe update         # Check & update to latest release anytime"
echo "  llmpipe uninstall      # Clean zero-residue uninstall anytime"
echo ""
