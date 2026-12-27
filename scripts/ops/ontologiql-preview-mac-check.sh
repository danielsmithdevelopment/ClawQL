#!/usr/bin/env bash
set -euo pipefail

# T42d macOS Seatbelt + Chromium preview browser verification script.
# Invokes the REAL shipped `resolveHostedChromiumPath()` and
# `buildPreviewBrowserSeatbeltProfile()` from `clawql-agents` (never copies
# of the browser list or rules) and verifies filesystem, loopback-port,
# external-egress, and non-nested Chromium invariants under `/usr/bin/sandbox-exec`.
#
# NOTE: macOS Seatbelt network rules are fixed at Chromium launch time and cannot
# be hot-reloaded when a dev server starts later on a new port. Therefore, the
# dynamic CDP Fetch request filter in `HostedBrowserSession` (`allowedLoopbackPorts`
# enforced across main page, subframes, popups, and Web/Service Workers) is the
# primary control for per-worktree loopback port isolation at runtime.

if [ "$(uname -s)" != "Darwin" ]; then
  echo "SKIP: macOS Seatbelt preview check runs only on Darwin."
  exit 0
fi

if [ ! -x /usr/bin/sandbox-exec ]; then
  echo "FAIL: /usr/bin/sandbox-exec not found." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENTS_DIST="$REPO_ROOT/packages/clawql-agents/dist/index.js"

if [ ! -f "$AGENTS_DIST" ]; then
  echo "Building clawql-agents so the real shipped buildPreviewBrowserSeatbeltProfile() is tested..."
  (cd "$REPO_ROOT" && npm run build -w clawql-agents)
fi

# Resolve Chrome/Chromium via the REAL shipped resolveHostedChromiumPath() function.
CHROME_BIN="$(node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const found = await mod.resolveHostedChromiumPath(process.env);
  if (found) process.stdout.write(found);
' "$AGENTS_DIST")"

if [ -z "$CHROME_BIN" ]; then
  echo "FAIL: resolveHostedChromiumPath() found no Chrome/Chromium binary (set CLAWQL_AGENT_CHAT_CHROMIUM or install Google Chrome / Chromium in /Applications or ~/Applications)." >&2
  exit 1
fi

TMP_HOME="$(mktemp -d)"
SERVERS_PID=""
cleanup() {
  if [ -n "$SERVERS_PID" ]; then
    kill "$SERVERS_PID" 2>/dev/null || true
    wait "$SERVERS_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_HOME"
}
trap cleanup EXIT

PROFILE_DIR="$TMP_HOME/.ClawQL/runner/preview-profiles/clawql-hosted-browser-mac-check"
mkdir -p \
  "$PROFILE_DIR/home" \
  "$PROFILE_DIR/xdg-config" \
  "$PROFILE_DIR/xdg-cache" \
  "$PROFILE_DIR/xdg-data" \
  "$TMP_HOME/.ssh" \
  "$TMP_HOME/Library/Application Support/Google/Chrome/Default"
chmod 700 "$PROFILE_DIR"

SECRET_RUNNER="$TMP_HOME/.ClawQL/runner/credentials.json"
SECRET_SSH="$TMP_HOME/.ssh/id_test"
SECRET_CHROME="$TMP_HOME/Library/Application Support/Google/Chrome/Default/Cookies"
printf '{"token":"runner-secret"}\n' > "$SECRET_RUNNER"
printf 'ssh-secret\n' > "$SECRET_SSH"
printf 'chrome-cookie-secret\n' > "$SECRET_CHROME"

# Start two local loopback TCP listeners: one allowed, one unlisted.
PORTS_FILE="$TMP_HOME/ports.txt"
node -e '
  const http = require("node:http");
  const fs = require("node:fs");
  const s1 = http.createServer((_req, res) => { res.writeHead(200); res.end("allowed-ok"); });
  const s2 = http.createServer((_req, res) => { res.writeHead(200); res.end("unlisted-ok"); });
  s1.listen(0, "127.0.0.1", () => {
    s2.listen(0, "127.0.0.1", () => {
      fs.writeFileSync(process.argv[1], String(s1.address().port) + " " + String(s2.address().port) + "\n");
    });
  });
  setInterval(() => {}, 60000);
' "$PORTS_FILE" &
SERVERS_PID=$!

for _ in $(seq 1 40); do
  if [ -s "$PORTS_FILE" ]; then
    break
  fi
  sleep 0.1
done

if [ ! -s "$PORTS_FILE" ]; then
  echo "FAIL: Could not start local loopback test servers." >&2
  exit 1
fi

read -r ALLOWED_PORT UNLISTED_PORT < "$PORTS_FILE"

SB_PATH="$PROFILE_DIR/preview-browser.sb"
SB_PATH_CHROME="$PROFILE_DIR/preview-browser-chrome.sb"

# Generate BOTH Seatbelt profiles via the REAL shipped buildPreviewBrowserSeatbeltProfile() function.
node --input-type=module -e '
  import { writeFileSync } from "node:fs";
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const profileDir = process.argv[2];
  const homeDir = process.argv[3];
  const allowedPort = Number(process.argv[4]);
  const sbPortPath = process.argv[5];
  const sbChromePath = process.argv[6];

  const strictPortProfile = mod.buildPreviewBrowserSeatbeltProfile({
    profileDir,
    homeDir,
    allowedLoopbackPorts: [allowedPort],
  });
  writeFileSync(sbPortPath, strictPortProfile, { mode: 0o600 });

  const chromeLoopbackProfile = mod.buildPreviewBrowserSeatbeltProfile({
    profileDir,
    homeDir,
  });
  writeFileSync(sbChromePath, chromeLoopbackProfile, { mode: 0o600 });
' "$AGENTS_DIST" "$PROFILE_DIR" "$TMP_HOME" "$ALLOWED_PORT" "$SB_PATH" "$SB_PATH_CHROME"

echo "1) Verifying profile dir read + write succeeds under real generated Seatbelt profile..."
/usr/bin/sandbox-exec -f "$SB_PATH" -- /bin/sh -c \
  "printf ok > '$PROFILE_DIR/rw-check' && [ \"\$(cat '$PROFILE_DIR/rw-check')\" = 'ok' ]"

echo "2) Verifying ~/.ClawQL/runner secrets, ~/.ssh, and customer Chrome cookies are BLOCKED..."
for forbidden in "$SECRET_RUNNER" "$SECRET_SSH" "$SECRET_CHROME"; do
  if /usr/bin/sandbox-exec -f "$SB_PATH" -- /bin/cat "$forbidden" >/dev/null 2>&1; then
    echo "FAIL: Seatbelt allowed reading forbidden path: $forbidden" >&2
    exit 1
  fi
done

echo "3) Verifying connecting to allowed loopback dev-server port ($ALLOWED_PORT) succeeds..."
RESP="$(/usr/bin/sandbox-exec -f "$SB_PATH" -- /usr/bin/curl -fsS --max-time 3 "http://127.0.0.1:${ALLOWED_PORT}/")"
if [ "$RESP" != "allowed-ok" ]; then
  echo "FAIL: Expected allowed-ok from allowed port $ALLOWED_PORT, got: $RESP" >&2
  exit 1
fi

echo "4) Verifying connecting to an outside/external address (1.1.1.1:443) is BLOCKED..."
if /usr/bin/sandbox-exec -f "$SB_PATH" -- /usr/bin/curl -fsS --max-time 3 "https://1.1.1.1/" >/dev/null 2>&1; then
  echo "FAIL: Seatbelt allowed outbound connection to external address 1.1.1.1:443!" >&2
  exit 1
fi

echo "5) Verifying connecting to an unlisted local loopback port ($UNLISTED_PORT) is BLOCKED..."
if /usr/bin/sandbox-exec -f "$SB_PATH" -- /usr/bin/curl -fsS --max-time 3 "http://127.0.0.1:${UNLISTED_PORT}/" >/dev/null 2>&1; then
  echo "FAIL: Seatbelt allowed outbound connection to unlisted local port $UNLISTED_PORT!" >&2
  exit 1
fi

echo "6) Verifying real Chromium launches non-nested under real generated Seatbelt profile..."
HOME="$PROFILE_DIR/home" TMPDIR="/tmp" /usr/bin/sandbox-exec -f "$SB_PATH_CHROME" -- \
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
  --dump-dom "http://127.0.0.1:${ALLOWED_PORT}/" >/dev/null

echo "PASS: Real shipped buildPreviewBrowserSeatbeltProfile() verified on macOS (profile RW ok, secrets/cookies blocked, allowed port ok, external & unlisted local ports blocked, Chromium non-nested ok)."
