#!/usr/bin/env bash
# Outer retries around `skopeo copy` for GHCR EOF after blob upload /
# tags/list (e.g. docker-publish 46941997094 panguard: tags/list EOF).
# Inner `--retry-times` still applies per attempt.
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "usage: $0 <oci-src> <docker-dest>" >&2
  exit 2
fi

SRC="$1"
DEST="$2"
AUTHFILE="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
AUTH=(--authfile "${AUTHFILE}")
max="${SKOPEO_COPY_MAX_ATTEMPTS:-5}"

attempt=1
while true; do
  if skopeo copy "${AUTH[@]}" --retry-times 5 --all "${SRC}" "docker://${DEST}"; then
    exit 0
  fi
  if (( attempt >= max )); then
    echo "skopeo copy exhausted ${max} attempts for ${DEST}" >&2
    exit 1
  fi
  echo "skopeo copy flake (attempt ${attempt}/${max}) for ${DEST}; backing off..." >&2
  sleep $(( attempt * 15 ))
  attempt=$(( attempt + 1 ))
done
