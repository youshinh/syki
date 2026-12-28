#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="release"
OFFLINE=0
REQUESTED_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --debug)
      PROFILE="debug"
      shift
      ;;
    --offline)
      OFFLINE=1
      shift
      ;;
    --version)
      if [[ $# -lt 2 || -z "${2//[[:space:]]/}" || "$2" == -* ]]; then
        echo "Error: --version requires a non-empty value" >&2
        echo "Usage: $0 [--debug] [--offline] [--version <ver>]" >&2
        exit 1
      fi
      REQUESTED_VERSION="$2"
      shift 2
      ;;
    --version=*)
      REQUESTED_VERSION="${1#--version=}"
      if [[ -z "${REQUESTED_VERSION//[[:space:]]/}" ]]; then
        echo "Error: --version requires a non-empty value" >&2
        echo "Usage: $0 [--debug] [--offline] [--version <ver>]" >&2
        exit 1
      fi
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 [--debug] [--offline] [--version <ver>]" >&2
      exit 1
      ;;
  esac
done

export PATH="/opt/homebrew/bin:$PATH"

VERSION="$(awk '
  { sub(/\r$/, "") }
  /^\[workspace\.package\][[:space:]]*(#.*)?$/ { in_section = 1; next }
  /^\[/ { if (in_section) exit }
  in_section && /^[[:space:]]*version[[:space:]]*=[[:space:]]*"[^"]+"/ {
    sub(/^[^"]*"/, "")
    sub(/".*$/, "")
    print
    exit
  }
' "$ROOT_DIR/Cargo.toml")"
if [[ -z "$VERSION" ]]; then
  echo "[build_mac] Error: Could not determine [workspace.package] version from $ROOT_DIR/Cargo.toml" >&2
  exit 1
fi

if [[ -n "$REQUESTED_VERSION" ]]; then
  REQUESTED_VERSION="$(printf '%s' "$REQUESTED_VERSION" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [[ "$REQUESTED_VERSION" != "$VERSION" ]]; then
    echo "[build_mac] Error: Version mismatch: requested '$REQUESTED_VERSION' does not match Cargo.toml [workspace.package] version '$VERSION'" >&2
    exit 1
  fi
fi

CARGO_ARGS=()
if [[ "$PROFILE" == "release" ]]; then
  CARGO_ARGS+=(--release)
fi
if [[ "$OFFLINE" -eq 1 ]]; then
  CARGO_ARGS+=(--offline)
fi

echo "[build_mac] Building syki-mac ($PROFILE, v$VERSION)..."
if [[ ${#CARGO_ARGS[@]} -gt 0 ]]; then
  (cd "$ROOT_DIR" && cargo build --locked -p syki-mac "${CARGO_ARGS[@]}")
else
  (cd "$ROOT_DIR" && cargo build --locked -p syki-mac)
fi

BIN_SRC="$ROOT_DIR/target/$PROFILE/syki-mac"
APP_DIR="$ROOT_DIR/dist/syki.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

cp "$BIN_SRC" "$MACOS_DIR/syki-mac"
chmod +x "$MACOS_DIR/syki-mac"

cp -R "$ROOT_DIR/frontend" "$RESOURCES_DIR/frontend"

ICON_KEY=""
if [[ -f "$ROOT_DIR/app.ico" ]] && command -v sips >/dev/null 2>&1; then
  if sips -s format icns "$ROOT_DIR/app.ico" --out "$RESOURCES_DIR/AppIcon.icns" >/dev/null 2>&1; then
    ICON_KEY=$'  <key>CFBundleIconFile</key>\n  <string>AppIcon</string>'
    echo "[build_mac] Generated AppIcon.icns from app.ico"
  else
    echo "[build_mac] Warning: sips could not convert app.ico to icns; continuing without AppIcon.icns" >&2
  fi
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>ja</string>
  <key>CFBundleDisplayName</key>
  <string>syki</string>
  <key>CFBundleExecutable</key>
  <string>syki-mac</string>
  <key>CFBundleIdentifier</key>
  <string>com.youshinh.syki</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>syki</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>syki の音声入力・文字起こしでマイクを使用します。</string>
${ICON_KEY}
</dict>
</plist>
EOF

if command -v codesign >/dev/null 2>&1; then
  echo "[build_mac] Applying ad-hoc signature..."
  codesign --force --deep --sign - "$APP_DIR"
  codesign --verify --deep --strict "$APP_DIR"
fi

echo "[build_mac] Done: $APP_DIR"
