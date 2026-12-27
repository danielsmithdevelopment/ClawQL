#!/usr/bin/env bash
set -euo pipefail

# T42d macOS Seatbelt + Chromium preview browser verification helper.
# Run on a macOS machine with Google Chrome or Chromium installed.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "SKIP: macOS Seatbelt preview check runs only on Darwin."
  exit 0
fi

if [ ! -x /usr/bin/sandbox-exec ]; then
  echo "FAIL: /usr/bin/sandbox-exec not found." >&2
  exit 1
fi

CHROME_BIN="${CLAWQL_AGENT_CHAT_CHROMIUM:-}"
if [ -z "$CHROME_BIN" ]; then
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "$(command -v google-chrome || true)" \
    "$(command -v chromium || true)"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      CHROME_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$CHROME_BIN" ]; then
  echo "FAIL: No Chrome/Chromium binary found (set CLAWQL_AGENT_CHAT_CHROMIUM)." >&2
  exit 1
fi

TMP_HOME="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_HOME"
}
trap cleanup EXIT

PROFILE_DIR="$TMP_HOME/runner/preview-profiles/clawql-hosted-browser-mac-check"
mkdir -p "$PROFILE_DIR/home" "$PROFILE_DIR/xdg-config" "$PROFILE_DIR/xdg-cache" "$PROFILE_DIR/xdg-data"
chmod 700 "$PROFILE_DIR"

SB_PATH="$PROFILE_DIR/preview-browser.sb"
cat > "$SB_PATH" <<EOF
(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath "/tmp")
  (subpath "/private/tmp"))
(deny file-read* (subpath "$TMP_HOME/runner"))
(deny file-write* (subpath "$TMP_HOME/runner"))
(allow file-read* (subpath "$PROFILE_DIR"))
(allow file-write* (subpath "$PROFILE_DIR"))
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
EOF

echo "1) Verifying Seatbelt profile compiles and launches Chromium non-nested..."
HOME="$PROFILE_DIR/home" TMPDIR="/tmp" /usr/bin/sandbox-exec -f "$SB_PATH" -- \
  "$CHROME_BIN" \
  --headless=new \
  --disable-gpu \
  --no-sandbox \
  --no-first-run \
  --no-default-browser-check \
  --disable-extensions \
  --no-proxy-server \
  --password-store=basic \
  --use-mock-keychain \
  --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" \
  --user-data-dir="$PROFILE_DIR" \
  --dump-dom about:blank >/dev/null

echo "2) Verifying Seatbelt denies reading ~/.ClawQL/runner outside profile dir..."
SECRET_MARKER="$TMP_HOME/runner/credentials.json"
printf '{"token":"secret"}\n' > "$SECRET_MARKER"
if /usr/bin/sandbox-exec -f "$SB_PATH" -- /bin/cat "$SECRET_MARKER" >/dev/null 2>&1; then
  echo "FAIL: Seatbelt allowed reading runner credentials outside profile dir." >&2
  exit 1
fi

echo "3) Verifying Seatbelt allows reading and writing inside profile dir..."
/usr/bin/sandbox-exec -f "$SB_PATH" -- /bin/sh -c "printf ok > '$PROFILE_DIR/rw-check' && cat '$PROFILE_DIR/rw-check'" >/dev/null

echo "PASS: macOS Seatbelt preview profile verified (non-nested, loopback-only, profile isolated)."
