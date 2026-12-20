#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="release"
CARGO_ARGS=(--release)

for arg in "$@"; do
  case "$arg" in
    --debug)
      PROFILE="debug"
      CARGO_ARGS=()
      ;;
    --offline)
      CARGO_ARGS+=(--offline)
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: $0 [--debug] [--offline]" >&2
      exit 1
      ;;
  esac
done

export PATH="/opt/homebrew/bin:$PATH"

VERSION="$(awk -F'"' '/^version = "/ { print $2; exit }' "$ROOT_DIR/Cargo.toml")"
if [[ -z "$VERSION" ]]; then
  VERSION="0.0.0"
fi

echo "[build_mac] Building syki-mac ($PROFILE, v$VERSION)..."
(cd "$ROOT_DIR" && cargo build -p syki-mac "${CARGO_ARGS[@]}")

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

CODESIGN_IDENTITY="${SYKI_MAC_CODESIGN_IDENTITY:--}"
if command -v codesign >/dev/null 2>&1; then
  echo "[build_mac] Signing $APP_DIR (identity: $CODESIGN_IDENTITY)..."
  codesign --force --deep --sign "$CODESIGN_IDENTITY" "$APP_DIR"
  codesign --verify --deep --strict --verbose=2 "$APP_DIR"
else
  echo "[build_mac] Warning: codesign not found; bundle is unsigned" >&2
fi

echo "[build_mac] Done: $APP_DIR"
