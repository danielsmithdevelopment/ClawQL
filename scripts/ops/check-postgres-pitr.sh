#!/usr/bin/env bash
# T32 item 3: Verify Postgres Point-in-Time Recovery (WAL archiving) is enabled.
# Queries `SHOW wal_level` and `SHOW archive_mode` directly against Postgres.
# Exits non-zero if WAL archiving / PITR is disabled.
set -euo pipefail

DB_URL="${CLAWQL_PITR_DATABASE_URL:-${DATABASE_URL:-}}"
if [[ -z "${DB_URL}" ]]; then
  echo "[check-postgres-pitr] ERROR: DATABASE_URL or CLAWQL_PITR_DATABASE_URL is required" >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "[check-postgres-pitr] ERROR: psql not found on PATH" >&2
  exit 1
fi

WAL_LEVEL="$(psql "${DB_URL}" -Atc "SHOW wal_level;" | tr -d '[:space:]')"
ARCHIVE_MODE="$(psql "${DB_URL}" -Atc "SHOW archive_mode;" | tr -d '[:space:]')"
ARCHIVER_STATS="$(psql "${DB_URL}" -Atc "SELECT archived_count || '/' || failed_count FROM pg_stat_archiver;" 2>/dev/null | tr -d '[:space:]' || echo "unavailable")"

echo "[check-postgres-pitr] wal_level=${WAL_LEVEL} archive_mode=${ARCHIVE_MODE} archived/failed=${ARCHIVER_STATS}"

case "${WAL_LEVEL}" in
  replica | logical) ;;
  *)
    echo "[check-postgres-pitr] ERROR: Postgres PITR requires wal_level=replica or logical (got '${WAL_LEVEL}')" >&2
    exit 1
    ;;
esac

case "${ARCHIVE_MODE}" in
  on | always) ;;
  *)
    echo "[check-postgres-pitr] ERROR: Postgres PITR requires archive_mode=on or always (got '${ARCHIVE_MODE}')" >&2
    exit 1
    ;;
esac

echo "[check-postgres-pitr] OK: Postgres WAL archiving / PITR is enabled"
