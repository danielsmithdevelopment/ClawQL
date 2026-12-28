#!/usr/bin/env bash
# T32 items 1, 3, 7: Daily encrypted backup job for Postgres + $CLAWQL_HOME
# (notes, documents, Vault, NATS, settings) with real S3/R2 bucket upload,
# immediate download-back, byte-for-byte SHA-256 verification, optional PITR
# check, and optional S3 Object Lock / Cloudflare R2 bucket lock verification.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

log() { printf '[backup-daily-job] %s\n' "$*"; }
die() { printf '[backup-daily-job] ERROR: %s\n' "$*" >&2; exit 1; }

[[ -n "${CLAWQL_BACKUP_BUCKET:-}" ]] || die "CLAWQL_BACKUP_BUCKET is required"
[[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]] || die "CLAWQL_BACKUP_ENCRYPTION_KEY is required"
[[ -n "${DATABASE_URL:-}" ]] || die "DATABASE_URL is required"

HOME_SRC="${CLAWQL_HOME:-/app/.clawql}"
[[ -d "${HOME_SRC}" ]] || die "CLAWQL_HOME directory does not exist: ${HOME_SRC}"

if [[ "${CLAWQL_BACKUP_REQUIRE_PITR:-0}" == "1" ]]; then
  log "Checking Postgres WAL archiving / PITR..."
  bash scripts/ops/check-postgres-pitr.sh
fi

if [[ "${CLAWQL_BACKUP_REQUIRE_IMMUTABLE:-0}" == "1" ]]; then
  log "Checking backup bucket immutability (S3 Object Lock / Cloudflare R2 lock)..."
  node scripts/ops/verify-backup-bucket-lock.mjs
fi

WORK_DIR="$(mktemp -d "${CLAWQL_BACKUP_TMP_DIR:-/tmp}/clawql-daily-backup-XXXXXX")"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

TS="$(date -u +%Y%m%dT%H%M%SZ)"
CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STAGE="${WORK_DIR}/stage"
mkdir -p "${STAGE}"

log "Dumping Postgres roles (--roles-only --no-role-passwords) and verifying required roles..."
command -v pg_dumpall >/dev/null 2>&1 || die "pg_dumpall not found on PATH"
if ! pg_dumpall --roles-only --no-role-passwords --file="${STAGE}/postgres-roles.sql" --dbname="${DATABASE_URL}"; then
  die "pg_dumpall --roles-only --no-role-passwords failed (refusing incomplete backup without roles)"
fi
if [[ "${CLAWQL_BACKUP_VERIFY_ROLES:-1}" == "1" ]]; then
  node scripts/ops/postgres-roles-dump.mjs verify "${STAGE}/postgres-roles.sql"
fi

log "Dumping full Postgres database (preserving owners, ACLs, RLS, triggers; excluding ephemeral preview frames)..."
pg_dump --format=plain --exclude-table-data=public.clawql_preview_frames --file="${STAGE}/postgres-db.sql" "${DATABASE_URL}"

log "Archiving CLAWQL_HOME (${HOME_SRC}) (excluding temporary .exports)..."
tar \
  --exclude='.exports' \
  --exclude='./.exports' \
  --exclude='orgs/*/.exports' \
  --exclude='./orgs/*/.exports' \
  -C "${HOME_SRC}" -czf "${STAGE}/clawql-home.tar.gz" .

cat >"${STAGE}/manifest.json" <<EOF
{
  "version": 1,
  "createdAt": "${CREATED_AT}",
  "timestamp": "${TS}",
  "bucket": "${CLAWQL_BACKUP_BUCKET}",
  "stores": [
    "postgres:clawql_state",
    "postgres:clawql_audit_chain",
    "postgres:clawql_erasure_tombstones",
    "postgres:clawql_document_jobs",
    "postgres:clawql_document_staging",
    "postgres:roles-rls-triggers",
    "home:orgs/*/Memory",
    "home:orgs/*/Documents",
    "home:vault",
    "home:nats",
    "home:settings"
  ]
}
EOF

BUNDLE_TAR="${WORK_DIR}/clawql-backup-${TS}.tar.gz"
BUNDLE_ENC="${WORK_DIR}/clawql-backup-${TS}.tar.gz.enc"
tar -C "${STAGE}" -czf "${BUNDLE_TAR}" .

log "Encrypting backup bundle with AES-256-GCM..."
node scripts/ops/backup-bundle-crypto.mjs encrypt "${BUNDLE_TAR}" "${BUNDLE_ENC}" >/dev/null
rm -f "${BUNDLE_TAR}"
rm -rf "${STAGE}"

OBJECT_KEY="daily/clawql-backup-${TS}.tar.gz.enc"
log "Uploading ${OBJECT_KEY} to bucket ${CLAWQL_BACKUP_BUCKET}, downloading back, and verifying SHA-256..."
VERIFY_JSON="$(node scripts/ops/backup-object-store.mjs upload-and-verify "${BUNDLE_ENC}" "${OBJECT_KEY}")"
log "Upload & round-trip SHA-256 verification passed: ${VERIFY_JSON}"

if [[ -n "${CLAWQL_ERASURE_TOMBSTONES_PATH:-}" && -f "${CLAWQL_ERASURE_TOMBSTONES_PATH}" ]]; then
  TOMB_KEY="tombstones/snapshots/tombstones-${TS}.json"
  log "Mirroring out-of-band tombstones snapshot to ${TOMB_KEY}..."
  node scripts/ops/backup-object-store.mjs upload-and-verify "${CLAWQL_ERASURE_TOMBSTONES_PATH}" "${TOMB_KEY}" >/dev/null
fi

if [[ "${CLAWQL_BACKUP_PRUNE_TOMBSTONES:-1}" == "1" ]]; then
  log "Pruning expired erasure tombstones older than longest backup retention + 7 days..."
  PRUNE_JSON="$(node scripts/ops/prune-erasure-tombstones.mjs)"
  log "Erasure tombstone TTL pruning completed: ${PRUNE_JSON}"
fi

STATUS_PATH="${CLAWQL_BACKUP_STATUS_PATH:-${HOME_SRC}/Ops/last-backup-status.json}"
mkdir -p "$(dirname "${STATUS_PATH}")" || die "Cannot create backup status directory for ${STATUS_PATH}"
NOW_EPOCH="$(date -u +%s)"
TMP_STATUS="${STATUS_PATH}.tmp.$$"
printf '{"version":1,"ok":true,"lastSuccessTimestampSeconds":%s,"createdAt":"%s","objectKey":"%s"}\n' \
  "${NOW_EPOCH}" "${CREATED_AT}" "${OBJECT_KEY}" >"${TMP_STATUS}" || die "Failed to write backup status file ${TMP_STATUS}"
mv -f "${TMP_STATUS}" "${STATUS_PATH}" || { rm -f "${TMP_STATUS}"; die "Failed to finalize backup status file ${STATUS_PATH}"; }

log "DAILY BACKUP PASSED (${OBJECT_KEY}, createdAt=${CREATED_AT})"
