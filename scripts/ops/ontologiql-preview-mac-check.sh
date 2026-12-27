#!/usr/bin/env bash
set -euo pipefail

# T42d macOS Seatbelt + local loopback proxy + Chromium preview verification script.
# Invokes the REAL shipped `resolveHostedChromiumPath()`,
# `buildPreviewBrowserSeatbeltProfile()`, and `createPreviewLoopbackProxy()` from
# `clawql-agents` (never copies of the browser list or rules) and verifies
# filesystem, loopback-port, WebSocket-via-proxy, external-egress, and non-nested
# Chromium invariants under `/usr/bin/sandbox-exec`.
#
# Defense-in-depth architecture:
# The per-preview local HTTP+CONNECT loopback proxy (`createPreviewLoopbackProxy`)
# plus WebRTC non-proxied-UDP disablement (`--webrtc-ip-handling-policy=disable_non_proxied_udp`)
# is the primary cross-protocol control (covering HTTP, WebSocket, and WebRTC across
# main page, subframes, popups, and Web/Service Workers), backed by the CDP Fetch
# request filter and the macOS Seatbelt OS sandbox (which restricts Chromium outbound
# TCP strictly to `localhost:<proxyPort>`).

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
  echo "Building clawql-agents so the real shipped preview sandbox & proxy are tested..."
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

# Start two local loopback HTTP+WebSocket listeners (one allowed, one unlisted)
# plus the REAL shipped `createPreviewLoopbackProxy()` allowing ONLY the allowed port.
PORTS_FILE="$TMP_HOME/ports.txt"
node --input-type=module -e '
  import { createHash } from "node:crypto";
  import { writeFileSync } from "node:fs";
  import { createServer } from "node:http";
  import { pathToFileURL } from "node:url";

  const mod = await import(pathToFileURL(process.argv[1]).href);
  const portsFile = process.argv[2];

  const attachWs = (server, label) => {
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      if (typeof key !== "string") {
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
      );
      const payload = Buffer.from(label, "utf8");
      const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      socket.write(frame);
      socket.end();
    });
  };

  const s1 = createServer((_req, res) => { res.writeHead(200); res.end("allowed-ok"); });
  const s2 = createServer((_req, res) => { res.writeHead(200); res.end("unlisted-ok"); });
  attachWs(s1, "ws-allowed-ok");
  attachWs(s2, "ws-unlisted-ok");

  await new Promise((resolve) => s1.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => s2.listen(0, "127.0.0.1", resolve));
  const allowedPort = s1.address().port;
  const unlistedPort = s2.address().port;
  const allowedSet = new Set([allowedPort]);
  const proxy = await mod.createPreviewLoopbackProxy({
    getAllowedPorts: () => allowedSet,
  });

  writeFileSync(
    portsFile,
    String(allowedPort) + " " + String(unlistedPort) + " " + String(proxy.port) + "\n"
  );
  setInterval(() => {}, 60000);
' "$AGENTS_DIST" "$PORTS_FILE" &
SERVERS_PID=$!

for _ in $(seq 1 50); do
  if [ -s "$PORTS_FILE" ]; then
    break
  fi
  sleep 0.1
done

if [ ! -s "$PORTS_FILE" ]; then
  echo "FAIL: Could not start local loopback test servers and proxy." >&2
  exit 1
fi

read -r ALLOWED_PORT UNLISTED_PORT PROXY_PORT < "$PORTS_FILE"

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
  const proxyPort = Number(process.argv[5]);
  const sbPortPath = process.argv[6];
  const sbChromePath = process.argv[7];

  const strictPortProfile = mod.buildPreviewBrowserSeatbeltProfile({
    profileDir,
    homeDir,
    allowedLoopbackPorts: [allowedPort],
  });
  writeFileSync(sbPortPath, strictPortProfile, { mode: 0o600 });

  const chromeProxyProfile = mod.buildPreviewBrowserSeatbeltProfile({
    profileDir,
    homeDir,
    proxyPort,
  });
  writeFileSync(sbChromePath, chromeProxyProfile, { mode: 0o600 });
' "$AGENTS_DIST" "$PROFILE_DIR" "$TMP_HOME" "$ALLOWED_PORT" "$PROXY_PORT" "$SB_PATH" "$SB_PATH_CHROME"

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

echo "6) Verifying WebSocket CONNECT through local loopback proxy ($PROXY_PORT): allowed port ($ALLOWED_PORT) connects, unlisted port ($UNLISTED_PORT) blocked..."
/usr/bin/sandbox-exec -f "$SB_PATH_CHROME" -- node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  import { connect } from "node:net";

  const proxyPort = Number(process.argv[1]);
  const allowedPort = Number(process.argv[2]);
  const unlistedPort = Number(process.argv[3]);

  const checkConnectWs = (targetPort) =>
    new Promise((resolve, reject) => {
      const sock = connect({ host: "127.0.0.1", port: proxyPort });
      let buf = Buffer.alloc(0);
      let tunneled = false;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error("proxy CONNECT timed out"));
      }, 4000);
      sock.once("connect", () => {
        sock.write(
          "CONNECT 127.0.0.1:" + String(targetPort) + " HTTP/1.1\r\n" +
          "Host: 127.0.0.1:" + String(targetPort) + "\r\n\r\n"
        );
      });
      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const str = buf.toString("latin1");
        if (!tunneled) {
          const headerEnd = str.indexOf("\r\n\r\n");
          if (headerEnd < 0) return;
          const statusLine = str.slice(0, str.indexOf("\r\n"));
          if (!statusLine.includes("200")) {
            clearTimeout(timer);
            sock.destroy();
            resolve({ ok: false, statusLine });
            return;
          }
          tunneled = true;
          buf = buf.subarray(headerEnd + 4);
          const wsKey = randomBytes(16).toString("base64");
          sock.write(
            "GET /ws HTTP/1.1\r\n" +
            "Host: 127.0.0.1:" + String(targetPort) + "\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: " + wsKey + "\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n"
          );
          return;
        }
        if (str.includes("101 Switching Protocols") && str.includes("ws-allowed-ok")) {
          clearTimeout(timer);
          sock.destroy();
          resolve({ ok: true, statusLine: "101 Switching Protocols" });
        }
      });
      sock.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  const allowedRes = await checkConnectWs(allowedPort);
  if (!allowedRes.ok) {
    console.error("FAIL: WebSocket via proxy to allowed port failed:", allowedRes);
    process.exit(1);
  }
  const unlistedRes = await checkConnectWs(unlistedPort);
  if (unlistedRes.ok || !unlistedRes.statusLine.includes("403")) {
    console.error("FAIL: WebSocket via proxy to unlisted port was not 403:", unlistedRes);
    process.exit(1);
  }
' "$PROXY_PORT" "$ALLOWED_PORT" "$UNLISTED_PORT"

echo "7) Verifying real Chromium launches non-nested under Seatbelt with local loopback proxy + WebRTC UDP disabled..."
DOM_OUT="$(HOME="$PROFILE_DIR/home" TMPDIR="/tmp" /usr/bin/sandbox-exec -f "$SB_PATH_CHROME" -- \
  "$CHROME_BIN" \
  --headless=new \
  --disable-gpu \
  --no-sandbox \
  --no-first-run \
  --no-default-browser-check \
  --disable-extensions \
  --proxy-server="http://127.0.0.1:${PROXY_PORT}" \
  --proxy-bypass-list="<-loopback>" \
  --webrtc-ip-handling-policy=disable_non_proxied_udp \
  --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
  --password-store=basic \
  --use-mock-keychain \
  --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" \
  --user-data-dir="$PROFILE_DIR" \
  --dump-dom "http://127.0.0.1:${ALLOWED_PORT}/")"
if [[ "$DOM_OUT" != *"allowed-ok"* ]]; then
  echo "FAIL: Chromium via local loopback proxy did not render allowed-ok" >&2
  exit 1
fi

echo "PASS: Real shipped preview Seatbelt + local loopback proxy verified on macOS (profile RW ok, secrets/cookies blocked, allowed HTTP & WebSocket ok, unlisted & external ports blocked, Chromium non-nested ok)."
