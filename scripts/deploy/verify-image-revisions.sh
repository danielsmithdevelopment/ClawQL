#!/usr/bin/env bash
# Verify that the console and gateway image digests carry non-empty, matching
# `org.opencontainers.image.revision` OCI labels before any deploy runs.
set -euo pipefail

DASHBOARD_IMAGE_NAME="${DASHBOARD_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-dashboard}"
CONSOLE_DIGEST="${CONSOLE_DIGEST:-${DEPLOY_DIGEST:-}}"
GATEWAY_IMAGE_NAME="${GATEWAY_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-mcp}"
GATEWAY_DIGEST="${GATEWAY_DIGEST:-}"

for cmd in skopeo python3; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "::error::Required command not found: ${cmd}" >&2
    exit 1
  fi
done

if [[ ! "${DASHBOARD_IMAGE_NAME}" =~ ^[a-z0-9./_-]+$ ]]; then
  echo "::error::DASHBOARD_IMAGE_NAME contains invalid characters" >&2
  exit 1
fi

if [[ ! "${GATEWAY_IMAGE_NAME}" =~ ^[a-z0-9./_-]+$ ]]; then
  echo "::error::GATEWAY_IMAGE_NAME contains invalid characters" >&2
  exit 1
fi

if [[ ! "${CONSOLE_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::CONSOLE_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

if [[ ! "${GATEWAY_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::GATEWAY_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
  exit 1
fi

AUTH_ARGS=()
AUTHFILE="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
if [[ -f "${AUTHFILE}" ]]; then
  AUTH_ARGS=(--authfile "${AUTHFILE}")
fi

inspect_revision() {
  local ref="$1"
  local label="$2"
  local cfg rev
  if ! cfg="$(skopeo inspect "${AUTH_ARGS[@]}" --config "docker://${ref}")"; then
    echo "::error::Failed to inspect OCI config for ${label} image ${ref}" >&2
    exit 1
  fi
  rev="$(
    printf '%s' "${cfg}" | python3 -c '
import json, sys
data = json.load(sys.stdin)
labels = (data.get("config") or {}).get("Labels") or {}
val = labels.get("org.opencontainers.image.revision")
print(val.strip() if isinstance(val, str) else "")
'
  )"
  if [[ -z "${rev}" ]]; then
    echo "::error::Missing or empty org.opencontainers.image.revision label on ${label} image ${ref}" >&2
    exit 1
  fi
  printf '%s' "${rev}"
}

CONSOLE_REF="${DASHBOARD_IMAGE_NAME}@${CONSOLE_DIGEST}"
GATEWAY_REF="${GATEWAY_IMAGE_NAME}@${GATEWAY_DIGEST}"

CONSOLE_REV="$(inspect_revision "${CONSOLE_REF}" "console")"
GATEWAY_REV="$(inspect_revision "${GATEWAY_REF}" "gateway")"

if [[ "${CONSOLE_REV}" != "${GATEWAY_REV}" ]]; then
  echo "::error::Console and gateway image revisions do not match: console=${CONSOLE_REV} (${CONSOLE_REF}) vs gateway=${GATEWAY_REV} (${GATEWAY_REF}). Refusing to deploy mismatched digests." >&2
  exit 1
fi

BACKUP_IMAGE_NAME="${BACKUP_IMAGE_NAME:-ghcr.io/danielsmithdevelopment/clawql-backup}"
BACKUP_DIGEST="${BACKUP_DIGEST:-}"
if [[ -n "${BACKUP_DIGEST}" ]]; then
  if [[ ! "${BACKUP_DIGEST}" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    echo "::error::BACKUP_DIGEST must match ^sha256:[0-9a-f]{64}$" >&2
    exit 1
  fi
  BACKUP_REF="${BACKUP_IMAGE_NAME}@${BACKUP_DIGEST}"
  BACKUP_REV="$(inspect_revision "${BACKUP_REF}" "backup")"
  if [[ "${CONSOLE_REV}" != "${BACKUP_REV}" ]]; then
    echo "::error::Backup image revision does not match console/gateway: console=${CONSOLE_REV} vs backup=${BACKUP_REV} (${BACKUP_REF}). Refusing to deploy mismatched digests." >&2
    exit 1
  fi
  echo "OK: console, gateway, and backup digests share org.opencontainers.image.revision=${CONSOLE_REV}"
else
  echo "OK: console and gateway digests share org.opencontainers.image.revision=${CONSOLE_REV}"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "revision=${CONSOLE_REV}" >>"${GITHUB_OUTPUT}"
fi
