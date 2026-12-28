#!/usr/bin/env bash
# Backup / restore drill for $CLAWQL_HOME, Postgres (`clawql_state` +
# `clawql_audit_chain`), notes/documents, Vault, NATS, settings, and
# post-restore erasure tombstone replay (T32).
#
# Safety defaults (non-negotiable):
#   - Default mode is dry-run (prints the plan; writes nothing).
#   - Never restores onto $CLAWQL_HOME; restore target is always a scratch dir.
#   - Never restores Postgres into $DATABASE_URL / $CLAWQL_*_DATABASE_URL.
#   - Postgres restore (and --e2e) require --confirm-postgres.
#
# Usage:
#   bash scripts/ops/backup-restore-drill.sh                 # dry-run plan
#   bash scripts/ops/backup-restore-drill.sh --run           # home drill
#   bash scripts/ops/backup-restore-drill.sh --run --encrypt # encrypted home drill
#   bash scripts/ops/backup-restore-drill.sh --run --with-postgres --confirm-postgres
#   bash scripts/ops/backup-restore-drill.sh --e2e --confirm-postgres
#
# Env (optional):
#   CLAWQL_HOME                     Source home (default: ~/.ClawQL)
#   CLAWQL_DRILL_SCRATCH            Scratch restore root (default: /tmp/clawql-restore-drill-<ts>)
#   CLAWQL_DRILL_BACKUP_DIR         Where to place the fresh archive (default: under scratch)
#   CLAWQL_DRILL_CLEAN=1            Remove scratch after a successful verify
#   CLAWQL_BACKUP_ENCRYPTION_KEY    AES-256-GCM key for off-host backup encryption
#   CLAWQL_ERASURE_TOMBSTONES_PATH  Out-of-band erased orgs/notes tombstones store to replay
#   CLAWQL_ERASURE_TOMBSTONES_KEY   Optional AES-256-GCM key for the tombstones store
#   DATABASE_URL                    Optional: dump-only source for Postgres (never restored into)
#   CLAWQL_DRILL_PG_URL             Scratch Postgres URL for restore+verify (must differ from prod)
#   CLAWQL_DRILL_PG_DUMP_PATH       Reuse an existing .sql / .dump instead of dumping live
#   CLAWQL_DRILL_PG_BOOTSTRAP_URL   Bootstrap Postgres URL for --e2e throwaway DB creation
#   CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT=1  Capture HashiCorp Vault Raft snapshot when vault CLI is configured
#   CLAWQL_DRILL_NATS_STORE_DIR     Optional NATS JetStream store/config dir to snapshot
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

MODE="dry-run"
WITH_POSTGRES=0
CONFIRM_POSTGRES=0
SKIP_VERIFY=0
ENCRYPT_BACKUP=0
PG_NO_OWNER=0
EXISTING_ARCHIVE=""
TOMBSTONES_PATH="${CLAWQL_ERASURE_TOMBSTONES_PATH:-}"
BACKUP_CREATED_AT="${CLAWQL_DRILL_BACKUP_CREATED_AT:-}"

usage() {
  sed -n '2,35p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help) usage 0 ;;
    --run) MODE="run" ;;
    --e2e)
      MODE="e2e"
      WITH_POSTGRES=1
      ENCRYPT_BACKUP=1
      ;;
    --dry-run) MODE="dry-run" ;;
    --with-postgres) WITH_POSTGRES=1 ;;
    --confirm-postgres) CONFIRM_POSTGRES=1 ;;
    --encrypt) ENCRYPT_BACKUP=1 ;;
    --pg-no-owner) PG_NO_OWNER=1 ;;
    --skip-verify) SKIP_VERIFY=1 ;;
    --archive)
      EXISTING_ARCHIVE="${2:-}"
      shift
      ;;
    --tombstones)
      TOMBSTONES_PATH="${2:-}"
      shift
      ;;
    --backup-created-at)
      BACKUP_CREATED_AT="${2:-}"
      shift
      ;;
    --scratch)
      CLAWQL_DRILL_SCRATCH="${2:-}"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage 1
      ;;
  esac
  shift
done

if [[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]]; then
  ENCRYPT_BACKUP=1
fi

HOME_SRC="${CLAWQL_HOME:-${HOME}/.ClawQL}"
HOME_SRC="$(cd / && realpath -m "$HOME_SRC")"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
SCRATCH="${CLAWQL_DRILL_SCRATCH:-/tmp/clawql-restore-drill-${TS}}"
SCRATCH="$(cd / && realpath -m "$SCRATCH")"
BACKUP_DIR="${CLAWQL_DRILL_BACKUP_DIR:-${SCRATCH}/backup}"
BACKUP_DIR="$(cd / && realpath -m "$BACKUP_DIR")"
RESTORE_HOME="${SCRATCH}/restored-home"
MANIFEST_SRC="${SCRATCH}/manifests/source.sha256"
MANIFEST_DST="${SCRATCH}/manifests/restored.sha256"
REPORT="${SCRATCH}/drill-report.txt"
PG_ROLES_OUT="${BACKUP_DIR}/postgres-roles-${TS}.sql"
PG_DUMP_OUT="${BACKUP_DIR}/postgres-${TS}.sql"
ARCHIVE_OUT="${BACKUP_DIR}/clawql-home-${TS}.tar.gz"
ARCHIVE_ENC_OUT="${ARCHIVE_OUT}.enc"
VAULT_SNAP_OUT="${BACKUP_DIR}/vault-raft-${TS}.snap"
NATS_SNAP_OUT="${BACKUP_DIR}/nats-store-${TS}.tar.gz"

log() { printf '[backup-restore-drill] %s\n' "$*"; }
die() { printf '[backup-restore-drill] ERROR: %s\n' "$*" >&2; exit 1; }

now_ms() {
  node -e 'process.stdout.write(String(Date.now()))'
}

same_path() {
  local a b
  a="$(cd / && realpath -m "$1")"
  b="$(cd / && realpath -m "$2")"
  [[ "$a" == "$b" ]]
}

is_under() {
  # true if $1 is equal to or under $2
  local child parent
  child="$(cd / && realpath -m "$1")"
  parent="$(cd / && realpath -m "$2")"
  [[ "$child" == "$parent" || "$child" == "$parent"/* ]]
}

refuse_prod_targets() {
  same_path "$SCRATCH" "$HOME_SRC" && die "scratch must not equal CLAWQL_HOME ($HOME_SRC)"
  is_under "$SCRATCH" "$HOME_SRC" && die "scratch must not live under CLAWQL_HOME ($HOME_SRC)"
  same_path "$RESTORE_HOME" "$HOME_SRC" && die "restore target must not equal CLAWQL_HOME"
  is_under "$RESTORE_HOME" "$HOME_SRC" && die "restore target must not live under CLAWQL_HOME"

  if [[ -n "${DATABASE_URL:-}" && -n "${CLAWQL_DRILL_PG_URL:-}" ]]; then
    if [[ "${DATABASE_URL}" == "${CLAWQL_DRILL_PG_URL}" ]]; then
      die "CLAWQL_DRILL_PG_URL must differ from DATABASE_URL (refusing production restore)"
    fi
  fi
  for key in \
    CLAWQL_STATE_DATABASE_URL \
    CLAWQL_STATE_SYSTEM_DATABASE_URL \
    CLAWQL_STATE_DATABASE_ADMIN_URL \
    CLAWQL_PENDING_DATABASE_URL \
    CLAWQL_OUROBOROS_DATABASE_URL \
    CLAWQL_MEMORY_DATABASE_URL \
    CLAWQL_INFERENCE_DATABASE_URL; do
    if [[ -n "${!key:-}" && -n "${CLAWQL_DRILL_PG_URL:-}" && "${!key}" == "${CLAWQL_DRILL_PG_URL}" ]]; then
      die "CLAWQL_DRILL_PG_URL must differ from ${key}"
    fi
  done
}

plan() {
  cat <<EOF
Mode:              ${MODE}
Source CLAWQL_HOME: ${HOME_SRC}
Scratch:           ${SCRATCH}
Backup dir:        ${BACKUP_DIR}
Restore home:      ${RESTORE_HOME}
Archive out:       ${ARCHIVE_OUT}
Encrypt at rest:   ${ENCRYPT_BACKUP}
Existing archive:  ${EXISTING_ARCHIVE:-"(none — will create from source)"}
With Postgres:     ${WITH_POSTGRES}
Confirm Postgres:  ${CONFIRM_POSTGRES}
Preserve PG ACLs:  $([[ "$PG_NO_OWNER" -eq 0 ]] && echo yes || echo no)
DATABASE_URL set:  $([[ -n "${DATABASE_URL:-}" ]] && echo yes || echo no)
DRILL_PG_URL set:  $([[ -n "${CLAWQL_DRILL_PG_URL:-}" ]] && echo yes || echo no)
PG dump reuse:     ${CLAWQL_DRILL_PG_DUMP_PATH:-"(none)"}
Tombstones store:  ${TOMBSTONES_PATH:-"(none)"}
Vault Raft snap:   ${CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT:-0}
NATS store dir:    ${CLAWQL_DRILL_NATS_STORE_DIR:-"(none)"}
Skip verify:       ${SKIP_VERIFY}
EOF
}

hash_tree() {
  local root="$1" out="$2"
  mkdir -p "$(dirname "$out")"
  if [[ ! -d "$root" ]]; then
    : >"$out"
    return 0
  fi
  # Portable-ish: sort paths, hash regular files only. Skip ephemeral DBs rebuildable from Memory/.
  (
    cd "$root"
    find . -type f \
      ! -name 'memory.db' \
      ! -name 'memory.db-*' \
      ! -name 'catalog.sqlite' \
      ! -name 'catalog.sqlite-*' \
      ! -name '*.tmp' \
      ! -name '.DS_Store' \
      -print0 |
      sort -z |
      xargs -0 -r sha256sum
  ) >"$out"
}

sqlite_integrity() {
  local db="$1"
  [[ -f "$db" ]] || return 0
  if ! command -v sqlite3 >/dev/null 2>&1; then
    log "sqlite3 not installed — skip integrity_check for $(basename "$db")"
    return 0
  fi
  local result
  result="$(sqlite3 "$db" 'PRAGMA integrity_check;' 2>&1)" || die "sqlite3 failed on $db: $result"
  [[ "$result" == "ok" ]] || die "SQLite integrity_check failed for $db: $result"
  log "SQLite integrity_check ok: $db"
}

count_files() {
  local root="$1"
  [[ -d "$root" ]] || { echo 0; return; }
  find "$root" -type f | wc -l | tr -d ' '
}

verify_home() {
  local src="$1" dst="$2"
  hash_tree "$src" "$MANIFEST_SRC"
  hash_tree "$dst" "$MANIFEST_DST"

  if [[ -n "$TOMBSTONES_PATH" && -f "$TOMBSTONES_PATH" ]]; then
    log "tombstones replayed — skipping raw source/restored diff (erased items intentionally removed)"
  else
    if ! diff -u "$MANIFEST_SRC" "$MANIFEST_DST" >"${SCRATCH}/manifests/diff.txt"; then
      die "sha256 manifest mismatch after restore (see ${SCRATCH}/manifests/diff.txt)"
    fi
    log "sha256 manifest match ($(wc -l <"$MANIFEST_DST" | tr -d ' ') files)"
  fi

  # Spot-check common launch trees when present.
  for rel in orgs Memory Documents worm vault nats Auth sources Dashboard; do
    if [[ -d "$src/$rel" ]]; then
      [[ -d "$dst/$rel" ]] || die "missing restored tree: $rel"
    fi
  done

  # SQLite integrity on restored copies (source may be live — check restored only).
  while IFS= read -r -d '' db; do
    sqlite_integrity "$db"
  done < <(find "$dst" -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) -print0 2>/dev/null || true)

  # Prefer clawql doctor against scratch home when available (non-fatal warn).
  if command -v clawql >/dev/null 2>&1; then
    if CLAWQL_HOME="$dst" clawql doctor >/dev/null 2>&1; then
      log "clawql doctor ok against restored home"
    else
      log "clawql doctor reported issues against restored home (non-fatal for drill)"
    fi
  fi
}

backup_home() {
  mkdir -p "$BACKUP_DIR"
  if [[ -n "$EXISTING_ARCHIVE" ]]; then
    [[ -f "$EXISTING_ARCHIVE" ]] || die "archive not found: $EXISTING_ARCHIVE"
    ARCHIVE_OUT="$(cd / && realpath -m "$EXISTING_ARCHIVE")"
    if [[ -z "$BACKUP_CREATED_AT" && -f "${ARCHIVE_OUT}.meta.json" ]]; then
      BACKUP_CREATED_AT="$(node -e '
        const fs = require("node:fs");
        const meta = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (typeof meta.createdAt === "string") process.stdout.write(meta.createdAt);
      ' "${ARCHIVE_OUT}.meta.json")"
    fi
    log "reusing archive: $ARCHIVE_OUT"
    return 0
  fi
  [[ -d "$HOME_SRC" ]] || die "CLAWQL_HOME does not exist: $HOME_SRC"
  if [[ -z "$BACKUP_CREATED_AT" ]]; then
    BACKUP_CREATED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  fi
  log "creating archive from $HOME_SRC (backupCreatedAt=${BACKUP_CREATED_AT}, excluding .exports)"
  tar \
    --exclude='.exports' \
    --exclude='*/.exports' \
    --exclude='*/orgs/*/.exports' \
    -C "$(dirname "$HOME_SRC")" -czf "$ARCHIVE_OUT" "$(basename "$HOME_SRC")"
  log "wrote $ARCHIVE_OUT ($(du -h "$ARCHIVE_OUT" | awk '{print $1}'))"

  if [[ "$ENCRYPT_BACKUP" -eq 1 ]]; then
    [[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]] || die "--encrypt requires CLAWQL_BACKUP_ENCRYPTION_KEY"
    node scripts/ops/backup-bundle-crypto.mjs encrypt "$ARCHIVE_OUT" "$ARCHIVE_ENC_OUT" >/dev/null
    rm -f "$ARCHIVE_OUT"
    ARCHIVE_OUT="$ARCHIVE_ENC_OUT"
    sha256sum "$ARCHIVE_OUT" >"${ARCHIVE_OUT}.sha256"
    log "encrypted archive at rest (AES-256-GCM) → $ARCHIVE_OUT"
  fi
  printf '{"version":1,"createdAt":"%s"}\n' "$BACKUP_CREATED_AT" >"${ARCHIVE_OUT}.meta.json"
}

snapshot_vault_and_nats() {
  if [[ "${CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT:-0}" == "1" ]]; then
    command -v vault >/dev/null 2>&1 || die "CLAWQL_DRILL_VAULT_RAFT_SNAPSHOT=1 requires vault CLI on PATH"
    [[ -n "${VAULT_ADDR:-}" && -n "${VAULT_TOKEN:-}" ]] || die "Vault Raft snapshot requires VAULT_ADDR and VAULT_TOKEN"
    vault operator raft snapshot save "$VAULT_SNAP_OUT"
    if [[ "$ENCRYPT_BACKUP" -eq 1 ]]; then
      node scripts/ops/backup-bundle-crypto.mjs encrypt "$VAULT_SNAP_OUT" "${VAULT_SNAP_OUT}.enc" >/dev/null
      rm -f "$VAULT_SNAP_OUT"
      VAULT_SNAP_OUT="${VAULT_SNAP_OUT}.enc"
    fi
    log "captured Vault Raft snapshot → $VAULT_SNAP_OUT"
  fi

  if [[ -n "${CLAWQL_DRILL_NATS_STORE_DIR:-}" ]]; then
    [[ -d "$CLAWQL_DRILL_NATS_STORE_DIR" ]] || die "CLAWQL_DRILL_NATS_STORE_DIR not found: $CLAWQL_DRILL_NATS_STORE_DIR"
    tar -C "$(dirname "$CLAWQL_DRILL_NATS_STORE_DIR")" -czf "$NATS_SNAP_OUT" "$(basename "$CLAWQL_DRILL_NATS_STORE_DIR")"
    if [[ "$ENCRYPT_BACKUP" -eq 1 ]]; then
      node scripts/ops/backup-bundle-crypto.mjs encrypt "$NATS_SNAP_OUT" "${NATS_SNAP_OUT}.enc" >/dev/null
      rm -f "$NATS_SNAP_OUT"
      NATS_SNAP_OUT="${NATS_SNAP_OUT}.enc"
    fi
    log "captured NATS JetStream store snapshot → $NATS_SNAP_OUT"
  fi
}

restore_home() {
  mkdir -p "$SCRATCH"
  rm -rf "$RESTORE_HOME"
  mkdir -p "$RESTORE_HOME"
  local tar_input="$ARCHIVE_OUT"
  if [[ "$ARCHIVE_OUT" == *.enc ]]; then
    [[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]] || die "Encrypted archive requires CLAWQL_BACKUP_ENCRYPTION_KEY"
    tar_input="${SCRATCH}/decrypted-home.tar.gz"
    node scripts/ops/backup-bundle-crypto.mjs decrypt "$ARCHIVE_OUT" "$tar_input" >/dev/null
    log "decrypted archive (AES-256-GCM verified)"
  fi
  # Archive contains basename(HOME_SRC); extract then normalize into RESTORE_HOME.
  local tmp_extract="${SCRATCH}/extract"
  rm -rf "$tmp_extract"
  mkdir -p "$tmp_extract"
  tar -xzf "$tar_input" -C "$tmp_extract"
  if [[ "$tar_input" != "$ARCHIVE_OUT" ]]; then
    rm -f "$tar_input"
  fi
  local extracted
  extracted="$(find "$tmp_extract" -mindepth 1 -maxdepth 1 -type d | head -n1)"
  [[ -n "$extracted" ]] || die "archive did not contain a top-level directory"
  # Move contents (not the wrapper dir name) into RESTORE_HOME.
  shopt -s dotglob nullglob
  mv "$extracted"/* "$RESTORE_HOME"/
  shopt -u dotglob nullglob
  log "restored home → $RESTORE_HOME ($(count_files "$RESTORE_HOME") files)"
}

dump_postgres() {
  if [[ -n "${CLAWQL_DRILL_PG_DUMP_PATH:-}" ]]; then
    [[ -f "$CLAWQL_DRILL_PG_DUMP_PATH" ]] || die "CLAWQL_DRILL_PG_DUMP_PATH not found"
    PG_DUMP_OUT="$(cd / && realpath -m "$CLAWQL_DRILL_PG_DUMP_PATH")"
    log "reusing postgres dump: $PG_DUMP_OUT"
    return 0
  fi
  [[ -n "${DATABASE_URL:-}" ]] || die "--with-postgres requires DATABASE_URL or CLAWQL_DRILL_PG_DUMP_PATH"
  command -v pg_dump >/dev/null 2>&1 || die "pg_dump not found on PATH"
  mkdir -p "$BACKUP_DIR"

  command -v pg_dumpall >/dev/null 2>&1 || die "pg_dumpall not found on PATH"
  if ! pg_dumpall --roles-only --no-role-passwords --file="$PG_ROLES_OUT" --dbname="$DATABASE_URL"; then
    die "pg_dumpall --roles-only --no-role-passwords failed (refusing incomplete Postgres dump without roles)"
  fi
  if [[ "${CLAWQL_BACKUP_VERIFY_ROLES:-1}" == "1" ]] && psql "$DATABASE_URL" -Atc "SELECT to_regclass('public.clawql_state') IS NOT NULL;" 2>/dev/null | grep -qx t; then
    node scripts/ops/postgres-roles-dump.mjs verify "$PG_ROLES_OUT"
  fi
  log "dumped & verified cluster roles → $PG_ROLES_OUT"

  log "dumping Postgres (read-only) from DATABASE_URL → $PG_DUMP_OUT"
  if [[ "$PG_NO_OWNER" -eq 1 ]]; then
    pg_dump --no-owner --no-acl --format=plain --exclude-table-data=public.clawql_preview_frames --file="$PG_DUMP_OUT" "$DATABASE_URL"
  else
    # Preserve owners, ACLs, RLS policies, FORCE ROW LEVEL SECURITY, and append-only triggers
    # while excluding ephemeral UNLOGGED preview frames (`public.clawql_preview_frames`).
    pg_dump --format=plain --exclude-table-data=public.clawql_preview_frames --file="$PG_DUMP_OUT" "$DATABASE_URL"
  fi
  log "wrote postgres dump ($(du -h "$PG_DUMP_OUT" | awk '{print $1}'))"

  if [[ "$ENCRYPT_BACKUP" -eq 1 ]]; then
    node scripts/ops/backup-bundle-crypto.mjs encrypt "$PG_DUMP_OUT" "${PG_DUMP_OUT}.enc" >/dev/null
    rm -f "$PG_DUMP_OUT"
    PG_DUMP_OUT="${PG_DUMP_OUT}.enc"
    sha256sum "$PG_DUMP_OUT" >"${PG_DUMP_OUT}.sha256"
    log "encrypted postgres dump at rest (AES-256-GCM) → $PG_DUMP_OUT"
  fi
}

restore_postgres_scratch() {
  [[ -n "${CLAWQL_DRILL_PG_URL:-}" ]] || die "Postgres restore requires CLAWQL_DRILL_PG_URL (scratch only)"
  [[ "$CONFIRM_POSTGRES" -eq 1 ]] || die "refusing Postgres restore without --confirm-postgres"
  command -v psql >/dev/null 2>&1 || die "psql not found on PATH"
  [[ -f "$PG_DUMP_OUT" ]] || die "postgres dump missing: $PG_DUMP_OUT"
  local sql_input="$PG_DUMP_OUT"
  if [[ "$PG_DUMP_OUT" == *.enc ]]; then
    [[ -n "${CLAWQL_BACKUP_ENCRYPTION_KEY:-}" ]] || die "Encrypted Postgres dump requires CLAWQL_BACKUP_ENCRYPTION_KEY"
    sql_input="${SCRATCH}/decrypted-postgres.sql"
    node scripts/ops/backup-bundle-crypto.mjs decrypt "$PG_DUMP_OUT" "$sql_input" >/dev/null
    log "decrypted postgres dump (AES-256-GCM verified)"
  fi
  log "restoring dump into scratch CLAWQL_DRILL_PG_URL (not production)"
  # Strip PG 17+ client header (`SET transaction_timeout = 0;`) if restoring into PG <=16.
  local pg_major=""
  pg_major="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "SHOW server_version_num;" 2>/dev/null || true)"
  local effective_sql="$sql_input"
  if [[ -n "$pg_major" && "$pg_major" -lt 170000 ]] && grep -q '^SET transaction_timeout = 0;$' "$sql_input"; then
    effective_sql="${SCRATCH}/compat-postgres.sql"
    grep -v '^SET transaction_timeout = 0;$' "$sql_input" >"$effective_sql"
  fi
  # Use ON_ERROR_STOP; dump expects an empty scratch DB.
  psql "$CLAWQL_DRILL_PG_URL" -v ON_ERROR_STOP=1 -f "$effective_sql" >/dev/null
  if [[ "$effective_sql" != "$sql_input" ]]; then
    rm -f "$effective_sql"
  fi
  if [[ "$sql_input" != "$PG_DUMP_OUT" ]]; then
    rm -f "$sql_input"
  fi
  log "postgres restore into scratch URL complete"
}

verify_postgres_scratch() {
  [[ -n "${CLAWQL_DRILL_PG_URL:-}" ]] || return 0
  command -v psql >/dev/null 2>&1 || die "psql not found on PATH"
  local ok=0
  if psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT 1" >/dev/null 2>&1; then
    ok=1
  fi
  [[ "$ok" -eq 1 ]] || die "scratch Postgres did not accept SELECT 1"
  local tables
  tables="$(psql "$CLAWQL_DRILL_PG_URL" -Atc \
    "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'clawql_%' ORDER BY 1;" \
    2>/dev/null || true)"
  if [[ -n "$tables" ]]; then
    log "scratch Postgres clawql_* tables:"
    printf '%s\n' "$tables" | sed 's/^/  - /'
  else
    log "scratch Postgres has no clawql_* tables (ok if dump was empty / non-ClawQL)"
  fi

  if psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT to_regclass('public.clawql_state') IS NOT NULL;" | grep -qx t; then
    local state_ok
    state_ok="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "
      SELECT
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'clawql_state'
            AND c.relrowsecurity AND c.relforcerowsecurity
        )
        AND (
          SELECT count(*) FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'clawql_state'
            AND policyname IN ('clawql_state_tenant_iso', 'clawql_state_system_iso', 'clawql_state_path_reader_iso')
        ) = 3;
    ")"
    [[ "$state_ok" == "t" ]] || die "restored clawql_state failed forced-RLS / policy verification"
    local state_rows
    state_rows="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT count(*) FROM clawql_state;")"
    log "clawql_state verified (forced RLS + 3 policies intact, rows=${state_rows})"
  fi

  if psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT to_regclass('public.clawql_audit_chain') IS NOT NULL;" | grep -qx t; then
    local audit_ok
    audit_ok="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "
      SELECT
        EXISTS (
          SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'clawql_audit_chain'
            AND c.relrowsecurity AND c.relforcerowsecurity
        )
        AND EXISTS (
          SELECT 1 FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'clawql_audit_chain'
            AND policyname = 'clawql_audit_chain_tenant_iso'
        )
        AND EXISTS (
          SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'clawql_audit_chain'
            AND NOT t.tgisinternal AND t.tgname = 'clawql_audit_chain_abort_update'
        )
        AND EXISTS (
          SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'clawql_audit_chain'
            AND NOT t.tgisinternal AND t.tgname = 'clawql_audit_chain_abort_delete'
        );
    ")"
    [[ "$audit_ok" == "t" ]] || die "restored clawql_audit_chain failed forced-RLS / append-only trigger verification"
    local audit_rows
    audit_rows="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT count(*) FROM clawql_audit_chain;")"
    log "clawql_audit_chain verified (forced RLS + tenant policy + append-only triggers intact, rows=${audit_rows})"
  fi

  if psql "$CLAWQL_DRILL_PG_URL" -Atc \
    "SELECT to_regclass('public.clawql_pg_schema_migrations') IS NOT NULL;" | grep -qx t; then
    local n
    n="$(psql "$CLAWQL_DRILL_PG_URL" -Atc "SELECT count(*) FROM clawql_pg_schema_migrations;")"
    log "clawql_pg_schema_migrations rows: $n"
  fi
}

replay_tombstones() {
  [[ -n "$TOMBSTONES_PATH" ]] || return 0
  [[ -f "$TOMBSTONES_PATH" ]] || die "tombstones store not found: $TOMBSTONES_PATH"
  log "replaying erasure tombstones ($TOMBSTONES_PATH, backupCreatedAt=${BACKUP_CREATED_AT:-"(all)"}) against restored scratch target"
  local replay_args=(--home "$RESTORE_HOME" --tombstones "$TOMBSTONES_PATH")
  if [[ -n "$BACKUP_CREATED_AT" ]]; then
    replay_args+=(--backup-created-at "$BACKUP_CREATED_AT")
  fi
  CLAWQL_HOME="$RESTORE_HOME" npx tsx scripts/ops/apply-erasure-tombstones.ts "${replay_args[@]}"
}

write_report() {
  local started="$1" ended="$2" status="$3" rto_ms="${4:-0}"
  mkdir -p "$(dirname "$REPORT")"
  cat >"$REPORT" <<EOF
ClawQL backup/restore drill report
=================================
UTC start:      ${started}
UTC end:        ${ended}
Status:         ${status}
Mode:           ${MODE}
Measured RTO:   ${rto_ms} ms
Encrypted:      $([[ "$ENCRYPT_BACKUP" -eq 1 ]] && echo "yes (AES-256-GCM)" || echo no)
Source home:    ${HOME_SRC}
Scratch:        ${SCRATCH}
Archive:        ${ARCHIVE_OUT}
Restored home:  ${RESTORE_HOME}
Postgres:       $([[ "$WITH_POSTGRES" -eq 1 ]] && echo enabled || echo skipped)
PG dump:        ${PG_DUMP_OUT}
Tombstones:     ${TOMBSTONES_PATH:-"(none)"}
Source files:   $(count_files "$HOME_SRC")
Restored files: $(count_files "$RESTORE_HOME")
EOF
  log "report → $REPORT"
}

refuse_prod_targets
plan

if [[ "$MODE" == "dry-run" ]]; then
  log "dry-run only — pass --run or --e2e to execute (still never writes into CLAWQL_HOME / production DB)"
  exit 0
fi

if [[ "$MODE" == "e2e" ]]; then
  [[ "$CONFIRM_POSTGRES" -eq 1 ]] || die "--e2e requires --confirm-postgres (creates/drops throwaway Postgres DBs)"
  mkdir -p "$SCRATCH"
  npx tsx scripts/ops/backup-restore-e2e.ts --scratch "$SCRATCH"
  if [[ "${CLAWQL_DRILL_CLEAN:-0}" == "1" ]]; then
    log "CLAWQL_DRILL_CLEAN=1 — removing scratch $SCRATCH"
    rm -rf "$SCRATCH"
  fi
  exit 0
fi

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$SCRATCH" "$BACKUP_DIR" "${SCRATCH}/manifests"
trap 'write_report "$STARTED" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "FAILED" "0"; exit 1' ERR

backup_home
snapshot_vault_and_nats
if [[ "$WITH_POSTGRES" -eq 1 ]]; then
  dump_postgres
fi

RTO_START_MS="$(now_ms)"
restore_home
if [[ "$WITH_POSTGRES" -eq 1 && -n "${CLAWQL_DRILL_PG_URL:-}" ]]; then
  restore_postgres_scratch
elif [[ "$WITH_POSTGRES" -eq 1 ]]; then
  log "Postgres dump written; no CLAWQL_DRILL_PG_URL — skipping restore (dump-only is safe)"
fi

replay_tombstones

if [[ "$SKIP_VERIFY" -eq 0 ]]; then
  verify_home "$HOME_SRC" "$RESTORE_HOME"
  if [[ "$WITH_POSTGRES" -eq 1 && -n "${CLAWQL_DRILL_PG_URL:-}" ]]; then
    verify_postgres_scratch
  fi
else
  log "skipping integrity verify (--skip-verify)"
fi
RTO_END_MS="$(now_ms)"
RTO_MS="$((RTO_END_MS - RTO_START_MS))"

ENDED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
trap - ERR
write_report "$STARTED" "$ENDED" "PASSED" "$RTO_MS"
log "PASSED (Measured RTO=${RTO_MS} ms)"

if [[ "${CLAWQL_DRILL_CLEAN:-0}" == "1" ]]; then
  log "CLAWQL_DRILL_CLEAN=1 — removing scratch $SCRATCH"
  rm -rf "$SCRATCH"
fi
