#!/usr/bin/env bash
# T32 item 9: Restore Postgres + $CLAWQL_HOME solely from an encrypted backup
# stored in S3/R2 (`CLAWQL_BACKUP_BUCKET`), then replay erasure tombstones
# pulled directly from the bucket using the backup's `manifest.json` createdAt.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

log() { printf '[backup-restore-from-bucket] %s\n' "$*"; }
die() { printf '[backup-restore-from-bucket] ERROR: %s\n' "$*" >&2; exit 1; }

OBJECT_KEY=""
TARGET_HOME="${CLAWQL_RESTORE_HOME:-${CLAWQL_HOME:-}}"
TARGET_PG_URL="${CLAWQL_RESTORE_PG_URL:-}"
CONFIRM_POSTGRES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --key) OBJECT_KEY="${2:-}"; shift ;;
    --target-home) TARGET_HOME="${2:-}"; shift ;;
    --target-pg-url) TARGET_PG_URL="${2:-}"; shift ;;
    --confirm-postgres) CONFIRM_POSTGRES=1 ;;
    -h | --help)
      echo "Usage: bash scripts/ops/backup-restore-from-bucket.sh --confirm-postgres --target-home <dir> --target-pg-url <url> [--key <objectKey>]"
      exit 0
      ;;
    *) die "Unknown argument: $1" ;;
  esac
  shift
done

[[ "${CONFIRM_POSTGRES}" -eq 1 ]] || die "Refusing Postgres restore without --confirm-postgres"
[[ -n "${CLAWQL_BACKUP_BUCKET:-}" ]] || die "CLAWQL_BACKUP_BUCKET is required"
[[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]] || die "CLAWQL_BACKUP_ENCRYPTION_KEY is required"
[[ -n "${TARGET_HOME}" ]] || die "--target-home (or CLAWQL_RESTORE_HOME) is required"
[[ -n "${TARGET_PG_URL}" ]] || die "--target-pg-url (or CLAWQL_RESTORE_PG_URL) is required"

if [[ -n "${DATABASE_URL:-}" && "${DATABASE_URL}" == "${TARGET_PG_URL}" ]]; then
  die "TARGET_PG_URL must not equal production DATABASE_URL"
fi

WORK_DIR="$(mktemp -d "${CLAWQL_BACKUP_TMP_DIR:-/tmp}/clawql-restore-bucket-XXXXXX")"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

if [[ -z "${OBJECT_KEY}" ]]; then
  OBJECT_KEY="$(node scripts/ops/backup-object-store.mjs latest-key daily/)"
fi
log "Downloading and SHA-256 verifying ${OBJECT_KEY} from bucket ${CLAWQL_BACKUP_BUCKET}..."
ENC_LOCAL="${WORK_DIR}/bundle.tar.gz.enc"
node scripts/ops/backup-object-store.mjs download-and-verify "${OBJECT_KEY}" "${ENC_LOCAL}"

log "Decrypting bundle (AES-256-GCM)..."
TAR_LOCAL="${WORK_DIR}/bundle.tar.gz"
node scripts/ops/backup-bundle-crypto.mjs decrypt "${ENC_LOCAL}" "${TAR_LOCAL}" >/dev/null

EXTRACT_DIR="${WORK_DIR}/extracted"
mkdir -p "${EXTRACT_DIR}"
tar -xzf "${TAR_LOCAL}" -C "${EXTRACT_DIR}"

[[ -f "${EXTRACT_DIR}/postgres-roles.sql" ]] || die "Backup bundle missing postgres-roles.sql"
[[ -f "${EXTRACT_DIR}/postgres-db.sql" ]] || die "Backup bundle missing postgres-db.sql"
[[ -f "${EXTRACT_DIR}/clawql-home.tar.gz" ]] || die "Backup bundle missing clawql-home.tar.gz"
[[ -f "${EXTRACT_DIR}/manifest.json" ]] || die "Backup bundle missing manifest.json"

log "Restoring passwordless Postgres roles onto target server..."
TARGET_CURRENT_USER="$(psql "${TARGET_PG_URL}" -Atc "SELECT current_user;" | tr -d '[:space:]')"
PREPARED_ROLES_SQL="${EXTRACT_DIR}/postgres-roles-prepared.sql"
node scripts/ops/postgres-roles-dump.mjs prepare-restore \
  "${EXTRACT_DIR}/postgres-roles.sql" \
  "${PREPARED_ROLES_SQL}" \
  --current-user "${TARGET_CURRENT_USER}"
psql "${TARGET_PG_URL}" -v ON_ERROR_STOP=1 -f "${PREPARED_ROLES_SQL}" >/dev/null

# Optional DR credential provisioning on the brand-new server after passwordless
# role restore (passwords are never stored in postgres-roles.sql).
if [[ -n "${CLAWQL_RESTORE_APP_PASSWORD:-}" ]]; then
  psql "${TARGET_PG_URL}" -v ON_ERROR_STOP=1 -v app_pw="${CLAWQL_RESTORE_APP_PASSWORD}" >/dev/null <<'SQL'
ALTER ROLE clawql_state_app WITH LOGIN PASSWORD :'app_pw';
SQL
fi
if [[ -n "${CLAWQL_RESTORE_SYSTEM_PASSWORD:-}" ]]; then
  psql "${TARGET_PG_URL}" -v ON_ERROR_STOP=1 -v sys_pw="${CLAWQL_RESTORE_SYSTEM_PASSWORD}" >/dev/null <<'SQL'
ALTER ROLE clawql_state_system_login WITH LOGIN PASSWORD :'sys_pw';
SQL
fi

log "Restoring Postgres database into target URL..."
SQL_FILE="${EXTRACT_DIR}/postgres-db.sql"
PG_MAJOR="$(psql "${TARGET_PG_URL}" -Atc "SHOW server_version_num;" 2>/dev/null || true)"
if [[ -n "${PG_MAJOR}" && "${PG_MAJOR}" -lt 170000 ]] && grep -q '^SET transaction_timeout = 0;$' "${SQL_FILE}"; then
  grep -v '^SET transaction_timeout = 0;$' "${SQL_FILE}" >"${EXTRACT_DIR}/postgres-db-compat.sql"
  SQL_FILE="${EXTRACT_DIR}/postgres-db-compat.sql"
fi
psql "${TARGET_PG_URL}" -v ON_ERROR_STOP=1 -f "${SQL_FILE}" >/dev/null

log "Restoring CLAWQL_HOME into ${TARGET_HOME}..."
HOME_EXTRACT="${WORK_DIR}/home-extract"
mkdir -p "${HOME_EXTRACT}" "${TARGET_HOME}"
tar --no-same-owner -xzf "${EXTRACT_DIR}/clawql-home.tar.gz" -C "${HOME_EXTRACT}"
# Copy child entries rather than extracting `.` onto TARGET_HOME so non-root
# containers never fail calling utime/chmod on a mounted PVC or bind-mount root.
shopt -s dotglob nullglob
for item in "${HOME_EXTRACT}"/*; do
  cp -a "${item}" "${TARGET_HOME}/"
done
shopt -u dotglob nullglob

log "Replaying erasure tombstones from bucket ${CLAWQL_BACKUP_BUCKET} (timestamp-scoped to manifest.json)..."
CLAWQL_HOME="${TARGET_HOME}" \
  node scripts/ops/apply-erasure-tombstones.mjs \
    --home "${TARGET_HOME}" \
    --backup-manifest "${EXTRACT_DIR}/manifest.json"

log "RESTORE FROM BUCKET + TOMBSTONE REPLAY PASSED (${OBJECT_KEY})"
