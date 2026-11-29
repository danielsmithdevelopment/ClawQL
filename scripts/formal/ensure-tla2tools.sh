#!/usr/bin/env bash
# Download tla2tools.jar v1.8.0 and verify SHA-256 (audit 11.05).
# Echoes the absolute jar path on stdout.
set -euo pipefail

TLA2TOOLS_URL="${TLA2TOOLS_URL:-https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar}"
# sha256 of https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
# GitHub re-uploaded the v1.8.0 asset on 2026-11-28 (digest changed from 67f9575c…);
# pin matches the release API `assets[].digest` and a fresh curl (2026-11-29).
TLA2TOOLS_SHA256="${TLA2TOOLS_SHA256:-df7cef5d37bcca879817424c001696e07fd094d68a72690449af3045fd972469}"

download_jar() {
  local dest="$1"
  echo "Downloading tla2tools.jar…" >&2
  curl -fsSL -o "${dest}.partial" "$TLA2TOOLS_URL"
  mv "${dest}.partial" "$dest"
}

if [[ -n "${TLA2TOOLS_JAR:-}" && -f "${TLA2TOOLS_JAR}" ]]; then
  JAR="$TLA2TOOLS_JAR"
else
  CACHE_DIR="${TLA2TOOLS_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/clawql}"
  mkdir -p "$CACHE_DIR"
  JAR="${CACHE_DIR}/tla2tools-1.8.0.jar"
  if [[ ! -f "$JAR" ]]; then
    download_jar "$JAR"
  fi
fi

ACTUAL="$(sha256sum "$JAR" | awk '{print $1}')"
if [[ "$ACTUAL" != "$TLA2TOOLS_SHA256" ]]; then
  # Stale cache or upstream asset re-upload: re-fetch once when using the cache path.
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
  exit 1
fi

echo "$JAR"
