#!/usr/bin/env bash
# Download a *stable* tla2tools.jar and verify SHA-256 (audit 11.05 / dynamic-pass X1).
#
# Do NOT pin tlaplus `v1.8.0` / `rolling`: those tags are prereleases that rebuild and
# overwrite the same URL on every upstream commit; old builds are not archived
# (https://groups.google.com/g/tlaplus/c/ohE2v4BEs8M/m/5vZW5NLXBQAJ). Repinning to
# whatever GitHub serves that day is trust-on-first-use for a jar that runs in CI.
#
# Pin a stable tagged release (currently v1.7.4) and bump only via reviewed PR.
# Echoes the absolute jar path on stdout.
set -euo pipefail

TLA2TOOLS_VERSION="${TLA2TOOLS_VERSION:-1.7.4}"
TLA2TOOLS_URL="${TLA2TOOLS_URL:-https://github.com/tlaplus/tlaplus/releases/download/v${TLA2TOOLS_VERSION}/tla2tools.jar}"
# sha256 of https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
# (stable non-prerelease; digest verified 2026-11-29)
TLA2TOOLS_SHA256="${TLA2TOOLS_SHA256:-936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88}"

download_jar() {
  local dest="$1"
  echo "Downloading tla2tools.jar v${TLA2TOOLS_VERSION}…" >&2
  curl -fsSL -o "${dest}.partial" "$TLA2TOOLS_URL"
  mv "${dest}.partial" "$dest"
}

if [[ -n "${TLA2TOOLS_JAR:-}" && -f "${TLA2TOOLS_JAR}" ]]; then
  JAR="$TLA2TOOLS_JAR"
else
  CACHE_DIR="${TLA2TOOLS_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/clawql}"
  mkdir -p "$CACHE_DIR"
  JAR="${CACHE_DIR}/tla2tools-${TLA2TOOLS_VERSION}.jar"
  if [[ ! -f "$JAR" ]]; then
    download_jar "$JAR"
  fi
fi

ACTUAL="$(sha256sum "$JAR" | awk '{print $1}')"
if [[ "$ACTUAL" != "$TLA2TOOLS_SHA256" ]]; then
  # Stale cache (e.g. leftover from an older pin): re-fetch once when using the cache path.
  # Never treat a digest mismatch as "update the pin" — fail closed after one re-download.
  if [[ -z "${TLA2TOOLS_JAR:-}" ]]; then
    echo "Cached tla2tools.jar SHA-256 mismatch; re-downloading…" >&2
    rm -f "$JAR"
    download_jar "$JAR"
    ACTUAL="$(sha256sum "$JAR" | awk '{print $1}')"
  fi
fi
if [[ "$ACTUAL" != "$TLA2TOOLS_SHA256" ]]; then
  echo "FAIL: tla2tools.jar SHA-256 mismatch" >&2
  echo "  expected: $TLA2TOOLS_SHA256" >&2
  echo "  actual:   $ACTUAL" >&2
  echo "  path:     $JAR" >&2
  echo "  url:      $TLA2TOOLS_URL" >&2
  echo "Update the pin only in a reviewed PR after vetting a stable release asset." >&2
  exit 1
fi

echo "$JAR"
