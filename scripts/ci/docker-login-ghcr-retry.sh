#!/usr/bin/env bash
# Retry docker login to ghcr.io — registry EOF flakes fail login-action hard
# (e.g. docker-publish 46941997094 dashboard: Get "https://ghcr.io/v2/": EOF).
set -euo pipefail

: "${GHCR_USER:?GHCR_USER required}"
: "${GHCR_TOKEN:?GHCR_TOKEN required}"

attempt=1
max="${GHCR_LOGIN_MAX_ATTEMPTS:-6}"
while true; do
  if printf '%s\n' "${GHCR_TOKEN}" | docker login ghcr.io -u "${GHCR_USER}" --password-stdin; then
    exit 0
  fi
  if (( attempt >= max )); then
    echo "GHCR login failed after ${max} attempts" >&2
    exit 1
  fi
  echo "GHCR login flake (attempt ${attempt}/${max}); backing off..." >&2
  sleep $(( attempt * 8 ))
  attempt=$(( attempt + 1 ))
done
