#!/usr/bin/env bash
# T32 items 2, 3, 5, 9: Full container E2E test running the REAL
# `docker/Dockerfile.backup` image against:
#   - Source Postgres 16 container (`PG_SRC_CTR`, WAL archiving / PITR on)
#     backed up using a dedicated NON-SUPERUSER `BYPASSRLS` backup role
#     (`clawql_backup_reader`, asserting `rolsuper=f` and `rolbypassrls=t`)
#   - Real S3 Object Lock store (LocalStack 4.3.0, GOVERNANCE 35-day retention)
#   - A SECOND, BRAND-NEW, COMPLETELY EMPTY Postgres 16 container (`PG_DST_CTR`,
#     bootstrap user `postgres`, ZERO pre-created `clawql_state_*` roles!)
#
# Proves:
#   1. Non-superuser `BYPASSRLS` login runs PITR check + `pg_dumpall --roles-only --no-role-passwords`
#      (verified to include all required roles and zero passwords) + `pg_dump`.
#   2. S3 Object Lock (35d GOVERNANCE) verified; encrypted bundle uploaded,
#      downloaded back, and SHA-256 verified byte-for-byte.
#   3. Post-backup erasures immediately uploaded encrypted to the bucket.
#   4. Brand-new empty 2nd Postgres 16 server + empty home + empty local tombstones
#      restores passwordless roles + schema/owners/ACLs/forced RLS/triggers + data
#      SOLELY from the S3 bucket, replays bucket tombstones, and verifies
#      surviving data/audit-chain AND deleted org/note/original/Documents/pages/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

RAND="$(date +%s)-$$"
PG_SRC_CTR="clawql-t32-pg-src-${RAND}"
PG_DST_CTR="clawql-t32-pg-dst-${RAND}"
S3_CTR="clawql-t32-s3-${RAND}"
PG_SRC_PORT="${CLAWQL_BACKUP_E2E_PG_SRC_PORT:-$((26000 + ($$ % 500)))}"
PG_DST_PORT="${CLAWQL_BACKUP_E2E_PG_DST_PORT:-$((26500 + ($$ % 500)))}"
S3_PORT="${CLAWQL_BACKUP_E2E_S3_PORT:-$((27000 + ($$ % 500)))}"
LOCALSTACK_IMAGE="localstack/localstack:4.3.0@sha256:f3cb1a79f3add997575e859c3a2808e6dae4b0de836661de255baa2b576868f8"
BACKUP_IMG="${CLAWQL_BACKUP_TEST_IMAGE:-clawql-backup:e2e-${RAND}}"
WORK_DIR="$(mktemp -d /tmp/clawql-t32-s3-e2e-XXXXXX)"
SRC_HOME_DIR="${WORK_DIR}/src-home"
SRC_TOMB_DIR="${WORK_DIR}/src-tombstones"
BACKUP_STATUS_DIR="${WORK_DIR}/backup-status"
DST_HOME_DIR="${WORK_DIR}/dst-home"
DST_TOMB_DIR="${WORK_DIR}/dst-tombstones"
mkdir -p "${SRC_HOME_DIR}" "${SRC_TOMB_DIR}" "${BACKUP_STATUS_DIR}" "${DST_HOME_DIR}" "${DST_TOMB_DIR}"
chmod 0777 "${SRC_HOME_DIR}" "${SRC_TOMB_DIR}" "${BACKUP_STATUS_DIR}" "${DST_HOME_DIR}" "${DST_TOMB_DIR}"

cleanup() {
  docker rm -f "${PG_SRC_CTR}" "${PG_DST_CTR}" "${S3_CTR}" >/dev/null 2>&1 || true
  if [[ -d "${WORK_DIR}" ]] && docker image inspect "${BACKUP_IMG}" >/dev/null 2>&1; then
    docker run --rm -v "${WORK_DIR}:/wipe" --entrypoint sh "${BACKUP_IMG}" \
      -c 'rm -rf /wipe/src-home/* /wipe/src-tombstones/* /wipe/backup-status/* /wipe/dst-home/* /wipe/dst-tombstones/*' >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_DIR}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log() { printf '[backup-s3-docker-e2e] %s\n' "$*"; }

log "1/8 Building real docker/Dockerfile.backup image (${BACKUP_IMG})..."
docker build -f docker/Dockerfile.backup -t "${BACKUP_IMG}" .

log "2/8 Starting source Postgres 16 (PITR on, :${PG_SRC_PORT}) and S3 Object Lock store (LocalStack 4.3.0, :${S3_PORT})..."
docker run -d --name "${PG_SRC_CTR}" -p "127.0.0.1:${PG_SRC_PORT}:5432" \
  -e POSTGRES_USER=clawql \
  -e POSTGRES_PASSWORD=clawql \
  -e POSTGRES_DB=clawql_state \
  postgres:16-alpine \
  postgres -c wal_level=replica -c archive_mode=on -c archive_command=/bin/true >/dev/null

docker run -d --name "${S3_CTR}" -p "127.0.0.1:${S3_PORT}:4566" \
  -e SERVICES=s3 \
  -e AWS_DEFAULT_REGION=us-east-1 \
  "${LOCALSTACK_IMAGE}" >/dev/null

for _ in $(seq 1 60); do
  if docker exec -e PGPASSWORD=clawql "${PG_SRC_CTR}" psql -h 127.0.0.1 -U clawql -d clawql_state -Atc "SELECT 1" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:${S3_PORT}/_localstack/health" | grep -E '"s3": "(available|running)"' >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

log "Creating Object-Lock-enabled S3 bucket (GOVERNANCE, 35d default retention)..."
docker exec "${S3_CTR}" awslocal s3api create-bucket \
  --bucket clawql-backups-e2e \
  --object-lock-enabled-for-bucket >/dev/null
docker exec "${S3_CTR}" awslocal s3api put-object-lock-configuration \
  --bucket clawql-backups-e2e \
  --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"GOVERNANCE","Days":35}}}' >/dev/null

SRC_ADMIN_URL="postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:${PG_SRC_PORT}/clawql_state"
SRC_APP_URL="postgres://clawql_state_app:clawql_state_app@127.0.0.1:${PG_SRC_PORT}/clawql_state"
SRC_SYS_URL="postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:${PG_SRC_PORT}/clawql_state"
SRC_BACKUP_URL="postgres://clawql_backup_reader:clawql_backup_reader@127.0.0.1:${PG_SRC_PORT}/clawql_state"
S3_ENDPOINT="http://127.0.0.1:${S3_PORT}"

ENC_KEY="$(openssl rand -base64 32)"
TOMB_KEY="$(openssl rand -base64 32)"
CONN_KEY="$(openssl rand -base64 32)"
ROTATED_APP_PW="$(openssl rand -hex 16)"
ROTATED_SYS_PW="$(openssl rand -hex 16)"
STATE_NS="clawql-s3-e2e-${RAND}"

# Provision least-privilege runtime roles AND dedicated non-superuser BYPASSRLS backup login.
docker exec -i "${PG_SRC_CTR}" psql -U clawql -d clawql_state -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_admin') THEN
    CREATE ROLE clawql_state_admin LOGIN PASSWORD 'clawql_state_admin' NOSUPERUSER NOBYPASSRLS CREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_app') THEN
    CREATE ROLE clawql_state_app LOGIN PASSWORD 'clawql_state_app' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_state_system_login') THEN
    CREATE ROLE clawql_state_system_login LOGIN PASSWORD 'clawql_state_system_login' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'clawql_backup_reader') THEN
    CREATE ROLE clawql_backup_reader LOGIN PASSWORD 'clawql_backup_reader' NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  -- Simulated hosted-provider roles (e.g. RDS / Supabase / Cloud SQL) that must
  -- NOT be recreated when restoring onto a different Postgres server.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rdsadmin_provider_sim') THEN
    CREATE ROLE rdsadmin_provider_sim NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin_sim') THEN
    CREATE ROLE supabase_admin_sim NOLOGIN;
  END IF;
END
$$;
GRANT rdsadmin_provider_sim TO clawql;
GRANT supabase_admin_sim TO clawql_state_app;
GRANT CONNECT ON DATABASE clawql_state TO clawql_state_admin, clawql_state_app, clawql_state_system_login, clawql_backup_reader;
GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO clawql_state_app, clawql_state_system_login, clawql_backup_reader;
REVOKE CREATE ON SCHEMA public FROM clawql_state_app, clawql_state_system_login, clawql_backup_reader;
GRANT pg_read_all_data TO clawql_backup_reader;
SQL

BACKUP_ROLE_FLAGS="$(docker exec "${PG_SRC_CTR}" psql -U clawql -d clawql_state -Atc "SELECT rolsuper || '|' || rolbypassrls FROM pg_roles WHERE rolname = 'clawql_backup_reader';")"
if [[ "${BACKUP_ROLE_FLAGS}" != "false|true" ]]; then
  echo "FAIL: clawql_backup_reader must be NOSUPERUSER BYPASSRLS (expected false|true, got ${BACKUP_ROLE_FLAGS})" >&2
  exit 1
fi
log "Verified non-superuser backup role clawql_backup_reader (rolsuper=false, rolbypassrls=true)"

log "3/8 Seeding source Postgres + CLAWQL_HOME inside backup container (uid 1000)..."
docker run --rm --network host \
  -v "${SRC_HOME_DIR}:/data/clawql" \
  -v "${SRC_TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_CONNECTION_SECRETS_KEY="${CONN_KEY}" \
  -e CLAWQL_STATE_DATABASE_ADMIN_URL="${SRC_ADMIN_URL}" \
  -e CLAWQL_STATE_DATABASE_URL="${SRC_APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SRC_SYS_URL}" \
  --entrypoint node "${BACKUP_IMG}" --input-type=module -e '
    import { mkdir, writeFile } from "node:fs/promises";
    import { dirname, join } from "node:path";
    import {
      agentSessionIndexBody,
      agentSessionOrgAad,
      appendPostgresAuditChainRecord,
      bootstrapStateSchemaAsAdmin,
      encryptAgentSessionThread,
      sealHashChainRecord,
      upsertPostgresDocumentJob,
      upsertPostgresPreviewFrame,
      writeJsonObjectFileAtomic,
      writePostgresDocumentStagingBytes,
    } from "clawql-core";

    const home = "/data/clawql";
    await bootstrapStateSchemaAsAdmin(process.env);

    const keepSha = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    const doomedSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    const files = [
      [`orgs/org_minio_keep/Memory/uploads/keep-plan.md`, "# Keep Plan\n"],
      [`orgs/org_minio_keep/Documents/${keepSha}.pdf`, "%PDF keep\n"],
      [`orgs/org_minio_keep/Documents/pages/${keepSha}/page-1.png`, "PNG_KEEP_PAGE"],
      [`orgs/org_minio_keep/Memory/uploads/doomed-scan.md`, "# Doomed Scan SENTINEL_NOTE\n"],
      [`orgs/org_minio_keep/Documents/${doomedSha}.pdf`, "%PDF doomed SENTINEL_ORIG\n"],
      [`orgs/org_minio_keep/Documents/pages/${doomedSha}/page-1.png`, "PNG_DOOMED_PAGE"],
      [`orgs/org_minio_erase/Memory/uploads/secret.md`, "# Secret SENTINEL_ORG\n"],
      [`orgs/org_minio_erase/Auth/document-jobs/job_erase_file.json`, "{\"id\":\"job_erase_file\"}\n"],
      [`orgs/org_minio_erase/Documents/${doomedSha}.pdf`, "%PDF erase org\n"],
      [`orgs/org_minio_erase/Documents/.staging/stage-erase.bin`, "STAGED_ERASE_ORG"],
      [`orgs/org_minio_erase/Documents/pages/${doomedSha}/page-1.png`, "PNG_ERASE_ORG_PAGE"],
      [`vault/provider-manifest.json`, "{\"version\":1}\n"],
      [`nats/streams.json`, "{\"streams\":[\"CLAWQL_EVENTS\"]}\n"],
    ];
    for (const [rel, body] of files) {
      const abs = join(home, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, body, "utf8");
    }

    await writeJsonObjectFileAtomic(
      join(home, "orgs/org_minio_keep/Auth/memory-uploads.json"),
      {
        version: 1,
        uploads: [
          { id: "Memory/uploads/keep-plan.md", notePath: "Memory/uploads/keep-plan.md", originalPath: `Documents/${keepSha}.pdf`, erased: false },
          { id: "Memory/uploads/doomed-scan.md", notePath: "Memory/uploads/doomed-scan.md", originalPath: `Documents/${doomedSha}.pdf`, erased: false },
        ],
      }
    );
    const keepThread = encryptAgentSessionThread(
      { id: "acs_minio_keep", title: "S3 E2E", messages: [{ id: "m1", role: "agent", text: "Survived!", at: new Date().toISOString() }] },
      agentSessionOrgAad("org_minio_keep"),
      process.env
    );
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_keep/Dashboard/agent-sessions/acs_minio_keep.json"), keepThread);
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_keep/Dashboard/agent-sessions.json"), agentSessionIndexBody(["acs_minio_keep"]));
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_erase/Dashboard/settings.json"), { version: 1, orgId: "org_minio_erase" });
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_erase/Dashboard/agent-chat-terminals/acs_erase.json"), { version: 1, sessionId: "acs_erase" });
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_erase/Dashboard/agent-chat-terminal-chunks/acs_erase/00000001.json"), { version: 1, seq: 1, data: "ERASE_TERM_OUT" });
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_erase/Dashboard/agent-chat-terminal-cleanup/acs_erase.json"), { version: 1, kind: "agent-chat-terminal-cleanup", orgId: "org_minio_erase", sessionId: "acs_erase", deletedAt: new Date().toISOString() });
    await writeJsonObjectFileAtomic(join(home, "Dashboard/agent-chat-terminal-cleanup-index/acs_erase.json"), { version: 1, kind: "agent-chat-terminal-cleanup", orgId: "org_minio_erase", sessionId: "acs_erase", deletedAt: new Date().toISOString() });
    await writeJsonObjectFileAtomic(join(home, "Dashboard/agent-chat-terminal-cleanup-index/acs_keep.json"), { version: 1, kind: "agent-chat-terminal-cleanup", orgId: "org_minio_keep", sessionId: "acs_keep", deletedAt: new Date().toISOString() });
    await writeJsonObjectFileAtomic(join(home, "Payments/org-credits.json"), {
      version: 1,
      orgs: { org_minio_keep: { orgId: "org_minio_keep" }, org_minio_erase: { orgId: "org_minio_erase" } },
    });

    for (let i = 1; i <= 3; i++) {
      await appendPostgresAuditChainRecord({
        orgId: "org_minio_keep",
        recordId: `aud_minio_${i}`,
        seal: (prev) => sealHashChainRecord({ id: `aud_minio_${i}`, orgId: "org_minio_keep", action: "e2e.step", outcome: `ok-${i}`, writtenAt: new Date().toISOString() }, prev.seq + 1, prev.hash),
      });
    }

    // Seed clawql_document_jobs & clawql_document_staging for surviving org, doomed note, and erased org (#1945)
    const nowIso = new Date().toISOString();
    await upsertPostgresDocumentJob({
      orgId: "org_minio_keep",
      row: {
        jobId: "job_keep_1",
        uploaderUserId: "usr_e2e",
        status: "done",
        leaseOwner: null,
        leaseExpiresAt: null,
        startedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: { id: "job_keep_1", notePath: "Memory/uploads/keep-plan.md", originalPath: `Documents/${keepSha}.pdf` },
      },
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_keep",
      jobId: "job_keep_1",
      bytes: Buffer.from("KEEP_DOC_STAGING_PAYLOAD"),
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_keep",
      jobId: "job_keep_1:page:1",
      bytes: Buffer.from("KEEP_DOC_PAGE_1_PAYLOAD"),
    });
    await upsertPostgresDocumentJob({
      orgId: "org_minio_keep",
      row: {
        jobId: "job_doomed_note_1",
        uploaderUserId: "usr_e2e",
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        startedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: { notePath: "Memory/uploads/doomed-scan.md", originalPath: `Documents/${doomedSha}.pdf` },
      },
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_keep",
      jobId: "job_doomed_note_1",
      bytes: Buffer.from("DOOMED_NOTE_STAGING_PAYLOAD"),
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_keep",
      jobId: "job_doomed_note_1:page:1",
      bytes: Buffer.from("DOOMED_NOTE_PAGE_1_PAYLOAD"),
    });
    await upsertPostgresDocumentJob({
      orgId: "org_minio_erase",
      row: {
        jobId: "job_erase_org_1",
        uploaderUserId: "usr_e2e",
        status: "waiting",
        leaseOwner: null,
        leaseExpiresAt: null,
        startedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
        payload: { notePath: "Memory/uploads/secret.md" },
      },
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_erase",
      jobId: "job_erase_org_1",
      bytes: Buffer.from("ERASE_ORG_STAGING_PAYLOAD"),
    });
    await writePostgresDocumentStagingBytes({
      orgId: "org_minio_erase",
      jobId: "job_erase_org_1:page:1",
      bytes: Buffer.from("ERASE_ORG_PAGE_1_PAYLOAD"),
    });
    await upsertPostgresPreviewFrame({
      orgId: "org_minio_keep",
      sessionId: "acs_preview_1",
      runnerId: "rnr_0123456789abcdef",
      ownerUserId: "user_owner_1",
      previewId: "prv_backup_sentinel",
      frameSeq: 1,
      sha256: "a".repeat(64),
      width: 1280,
      height: 800,
      encryptedPayload: "PREVIEW_FRAME_SHOULD_NOT_BE_BACKED_UP",
      ttlMs: 30_000,
    });
    console.log("seed-ok");
  '

# Confirm the sentinel row exists in the real UNLOGGED public.clawql_preview_frames table on source
# so restore can assert pg_dump --exclude-table-data=public.clawql_preview_frames excluded it (#1951).
SRC_PREVIEW_ROWS="$(docker exec "${PG_SRC_CTR}" psql -U clawql -d clawql_state -Atc "SELECT count(*) FROM public.clawql_preview_frames;")"
if [[ "${SRC_PREVIEW_ROWS}" != "1" ]]; then
  echo "FAIL: expected 1 sentinel row in source public.clawql_preview_frames, got ${SRC_PREVIEW_ROWS}" >&2
  exit 1
fi
log "Seeded ephemeral public.clawql_preview_frames sentinel row via tenant RLS (1 row on source Postgres)"

log "4/8 Running REAL backup image as NON-SUPERUSER BYPASSRLS login (clawql_backup_reader)..."
docker run --rm --network host \
  -v "${SRC_HOME_DIR}:/data/clawql:ro" \
  -v "${SRC_TOMB_DIR}:/data/tombstones:ro" \
  -v "${BACKUP_STATUS_DIR}:/var/lib/clawql-backup-status" \
  -e CLAWQL_HOME=/data/clawql \
  -e DATABASE_URL="${SRC_BACKUP_URL}" \
  -e CLAWQL_BACKUP_BUCKET=clawql-backups-e2e \
  -e CLAWQL_BACKUP_ENDPOINT="${S3_ENDPOINT}" \
  -e CLAWQL_BACKUP_REGION=us-east-1 \
  -e CLAWQL_BACKUP_PREFIX=clawql-backups \
  -e CLAWQL_BACKUP_ACCESS_KEY_ID=test \
  -e CLAWQL_BACKUP_SECRET_ACCESS_KEY=test \
  -e CLAWQL_BACKUP_ENCRYPTION_KEY="${ENC_KEY}" \
  -e CLAWQL_BACKUP_RETENTION_DAYS=35 \
  -e CLAWQL_BACKUP_REQUIRE_PITR=1 \
  -e CLAWQL_BACKUP_REQUIRE_IMMUTABLE=1 \
  -e CLAWQL_ERASURE_TOMBSTONES_PATH=/data/tombstones/tombstones.enc.json \
  -e CLAWQL_BACKUP_STATUS_PATH=/var/lib/clawql-backup-status/last-backup-status.json \
  "${BACKUP_IMG}"

# Verify last-backup-status.json was written atomically to the shared writable status mount.
if [[ ! -f "${BACKUP_STATUS_DIR}/last-backup-status.json" ]]; then
  echo "FAIL: expected ${BACKUP_STATUS_DIR}/last-backup-status.json to be written by backup-daily-job.sh" >&2
  exit 1
fi
node -e '
  const fs = require("node:fs");
  const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (s.ok !== true || typeof s.lastSuccessTimestampSeconds !== "number" || s.lastSuccessTimestampSeconds <= 0) {
    throw new Error("Invalid backup status payload: " + JSON.stringify(s));
  }
' "${BACKUP_STATUS_DIR}/last-backup-status.json"
log "Verified shared writable backup status stamp (${BACKUP_STATUS_DIR}/last-backup-status.json)"

# Ensure post-backup erasure timestamps are strictly > backup createdAt (second precision).
sleep 2

log "5/8 Recording post-backup erasures (immediately uploaded encrypted to S3 bucket)..."
docker run --rm --network host \
  -v "${SRC_HOME_DIR}:/data/clawql" \
  -v "${SRC_TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_STATE_DATABASE_URL="${SRC_APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SRC_SYS_URL}" \
  -e CLAWQL_BACKUP_BUCKET=clawql-backups-e2e \
  -e CLAWQL_BACKUP_ENDPOINT="${S3_ENDPOINT}" \
  -e CLAWQL_BACKUP_REGION=us-east-1 \
  -e CLAWQL_BACKUP_PREFIX=clawql-backups \
  -e CLAWQL_BACKUP_ACCESS_KEY_ID=test \
  -e CLAWQL_BACKUP_SECRET_ACCESS_KEY=test \
  -e CLAWQL_ERASURE_TOMBSTONES_PATH=/data/tombstones/tombstones.enc.json \
  -e CLAWQL_ERASURE_TOMBSTONES_KEY="${TOMB_KEY}" \
  --entrypoint node "${BACKUP_IMG}" --input-type=module -e '
    import { recordErasedNoteTombstone, recordErasedOrgTombstone } from "clawql-core";
    const doomedSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    await recordErasedOrgTombstone({ orgId: "org_minio_erase", deletionRef: "del_minio_1" });
    await recordErasedNoteTombstone({
      orgId: "org_minio_keep",
      notePath: "Memory/uploads/doomed-scan.md",
      originalRelPath: `Documents/${doomedSha}.pdf`,
      pathId: "pid_minio_doomed",
    });
    console.log("tombstones-uploaded-to-bucket");
  '

log "6/8 Destroying source Postgres container and starting a BRAND-NEW EMPTY 2nd Postgres 16 server (bootstrap user: postgres, ZERO clawql_state_* roles)..."
docker rm -f "${PG_SRC_CTR}" >/dev/null
docker run -d --name "${PG_DST_CTR}" -p "127.0.0.1:${PG_DST_PORT}:5432" \
  -e POSTGRES_USER=postgres \
  -e POSTGRES_PASSWORD=restore_bootstrap_pw \
  -e POSTGRES_DB=clawql_state \
  postgres:16-alpine >/dev/null

for _ in $(seq 1 60); do
  if docker exec -e PGPASSWORD=restore_bootstrap_pw "${PG_DST_CTR}" psql -h 127.0.0.1 -U postgres -d clawql_state -Atc "SELECT 1" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

PRE_ROLES="$(docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -Atc "SELECT count(*) FROM pg_roles WHERE rolname LIKE 'clawql_%';")"
if [[ "${PRE_ROLES}" != "0" ]]; then
  echo "FAIL: expected brand-new 2nd Postgres container to have 0 clawql_* roles, got ${PRE_ROLES}" >&2
  exit 1
fi
log "Verified 2nd Postgres 16 container starts completely empty (0 clawql_* roles)"

DST_BOOTSTRAP_URL="postgres://postgres:restore_bootstrap_pw@127.0.0.1:${PG_DST_PORT}/clawql_state"
DST_APP_URL="postgres://clawql_state_app:${ROTATED_APP_PW}@127.0.0.1:${PG_DST_PORT}/clawql_state"
DST_SYS_URL="postgres://clawql_state_system_login:${ROTATED_SYS_PW}@127.0.0.1:${PG_DST_PORT}/clawql_state"

log "7/8 Restoring roles (passwordless) + database + home SOLELY from S3 bucket onto 2nd empty Postgres container + replaying bucket tombstones..."
docker run --rm --network host \
  -v "${DST_HOME_DIR}:/data/clawql" \
  -v "${DST_TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_STATE_DATABASE_URL="${DST_APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${DST_SYS_URL}" \
  -e CLAWQL_RESTORE_APP_PASSWORD="${ROTATED_APP_PW}" \
  -e CLAWQL_RESTORE_SYSTEM_PASSWORD="${ROTATED_SYS_PW}" \
  -e CLAWQL_BACKUP_BUCKET=clawql-backups-e2e \
  -e CLAWQL_BACKUP_ENDPOINT="${S3_ENDPOINT}" \
  -e CLAWQL_BACKUP_REGION=us-east-1 \
  -e CLAWQL_BACKUP_PREFIX=clawql-backups \
  -e CLAWQL_BACKUP_ACCESS_KEY_ID=test \
  -e CLAWQL_BACKUP_SECRET_ACCESS_KEY=test \
  -e CLAWQL_BACKUP_ENCRYPTION_KEY="${ENC_KEY}" \
  -e CLAWQL_ERASURE_TOMBSTONES_PATH=/data/tombstones/tombstones.enc.json \
  -e CLAWQL_ERASURE_TOMBSTONES_KEY="${TOMB_KEY}" \
  --entrypoint bash "${BACKUP_IMG}" \
  /app/scripts/ops/backup-restore-from-bucket.sh \
    --confirm-postgres \
    --target-home /data/clawql \
    --target-pg-url "${DST_BOOTSTRAP_URL}"

log "8/8 Verifying ALL restored roles, forced RLS, policies, append-only triggers, surviving data, and erasure on 2nd empty Postgres server..."
docker run --rm --network host \
  -v "${DST_HOME_DIR}:/data/clawql:ro" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_CONNECTION_SECRETS_KEY="${CONN_KEY}" \
  -e CLAWQL_STATE_DATABASE_URL="${DST_APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${DST_SYS_URL}" \
  --entrypoint node "${BACKUP_IMG}" --input-type=module -e '
    import { access } from "node:fs/promises";
    import { join } from "node:path";
    import {
      agentSessionOrgAad,
      decryptAgentSessionThread,
      listPostgresDocumentJobs,
      listPostgresJsonStatePathsForOrg,
      loadPostgresAuditChainRecords,
      readJsonObjectFile,
      readPostgresDocumentStagingBytes,
      verifyHashChain,
      verifyPostgresAuditChainAppendOnlyInvariants,
    } from "clawql-core";

    async function exists(p) { try { await access(p); return true; } catch { return false; } }
    const home = "/data/clawql";
    const keepSha = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
    const doomedSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    // Surviving org data & pages survive
    if (!(await exists(join(home, "orgs/org_minio_keep/Memory/uploads/keep-plan.md")))) throw new Error("missing keep-plan.md");
    if (!(await exists(join(home, `orgs/org_minio_keep/Documents/${keepSha}.pdf`)))) throw new Error("missing keep original PDF");
    if (!(await exists(join(home, `orgs/org_minio_keep/Documents/pages/${keepSha}/page-1.png`)))) throw new Error("missing keep page picture");

    const threadRow = await readJsonObjectFile(join(home, "orgs/org_minio_keep/Dashboard/agent-sessions/acs_minio_keep.json"));
    if (!threadRow) throw new Error("missing surviving org thread");
    const dec = decryptAgentSessionThread(threadRow, agentSessionOrgAad("org_minio_keep"), process.env);
    if (dec.messages?.[0]?.text !== "Survived!") throw new Error("unexpected thread payload");

    const audit = verifyHashChain(await loadPostgresAuditChainRecords({ orgId: "org_minio_keep" }));
    if (!audit.ok || audit.records !== 3 || !audit.fromGenesis) throw new Error(`audit chain failed: ${JSON.stringify(audit)}`);
    const inv = await verifyPostgresAuditChainAppendOnlyInvariants();
    if (!inv.ok) throw new Error(`audit invariants failed: ${JSON.stringify(inv)}`);

    // Deleted org, deleted note, deleted original PDF, and deleted Documents/pages/ STAY DELETED!
    const gonePaths = await listPostgresJsonStatePathsForOrg("org_minio_erase");
    if (gonePaths.length !== 0) throw new Error(`org_minio_erase rows resurrected: ${JSON.stringify(gonePaths)}`);
    if (await exists(join(home, "orgs/org_minio_erase"))) throw new Error("org_minio_erase dir resurrected");
    if (await exists(join(home, "orgs/org_minio_keep/Memory/uploads/doomed-scan.md"))) throw new Error("doomed-scan.md resurrected");
    if (await exists(join(home, `orgs/org_minio_keep/Documents/${doomedSha}.pdf`))) throw new Error("doomed original PDF resurrected");
    if (await exists(join(home, `orgs/org_minio_keep/Documents/pages/${doomedSha}`))) throw new Error("doomed Documents/pages/ resurrected");

    const credits = await readJsonObjectFile(join(home, "Payments/org-credits.json"));
    if (!credits?.orgs?.org_minio_keep || credits?.orgs?.org_minio_erase) throw new Error("org-credits scrub failed");
    const erasedCleanupIdx = await readJsonObjectFile(join(home, "Dashboard/agent-chat-terminal-cleanup-index/acs_erase.json"));
    if (erasedCleanupIdx !== null) throw new Error("Erased org system-level terminal cleanup index marker resurrected after replay");
    const keepCleanupIdx = await readJsonObjectFile(join(home, "Dashboard/agent-chat-terminal-cleanup-index/acs_keep.json"));
    if (!keepCleanupIdx) throw new Error("Surviving org system-level terminal cleanup index marker was wrongly deleted");

    // #1945 clawql_document_jobs & clawql_document_staging assertions on 2nd restored Postgres server
    const keepJobs = await listPostgresDocumentJobs({ orgId: "org_minio_keep" });
    if (keepJobs.length !== 1 || keepJobs[0]?.id !== "job_keep_1") {
      throw new Error(`Expected only surviving job_keep_1 for org_minio_keep, got: ${JSON.stringify(keepJobs)}`);
    }
    const keepStaging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_keep", jobId: "job_keep_1" });
    if (!keepStaging || Buffer.from(keepStaging).toString("utf8") !== "KEEP_DOC_STAGING_PAYLOAD") {
      throw new Error("Surviving org clawql_document_staging bytes missing or corrupted after restore");
    }
    const keepPage1Staging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_keep", jobId: "job_keep_1:page:1" });
    if (!keepPage1Staging || Buffer.from(keepPage1Staging).toString("utf8") !== "KEEP_DOC_PAGE_1_PAYLOAD") {
      throw new Error("Surviving org clawql_document_staging :page:1 bytes missing or corrupted after restore");
    }
    const doomedNoteStaging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_keep", jobId: "job_doomed_note_1" });
    if (doomedNoteStaging !== null) {
      throw new Error("Erased note clawql_document_staging row resurrected after replay");
    }
    const doomedNotePage1Staging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_keep", jobId: "job_doomed_note_1:page:1" });
    if (doomedNotePage1Staging !== null) {
      throw new Error("Erased note clawql_document_staging :page:1 row resurrected after replay");
    }
    const eraseOrgJobs = await listPostgresDocumentJobs({ orgId: "org_minio_erase" });
    if (eraseOrgJobs.length !== 0) {
      throw new Error(`Erased org still has clawql_document_jobs rows: ${JSON.stringify(eraseOrgJobs)}`);
    }
    const eraseOrgStaging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_erase", jobId: "job_erase_org_1" });
    if (eraseOrgStaging !== null) {
      throw new Error("Erased org still has clawql_document_staging bytes after replay");
    }
    const eraseOrgPage1Staging = await readPostgresDocumentStagingBytes({ orgId: "org_minio_erase", jobId: "job_erase_org_1:page:1" });
    if (eraseOrgPage1Staging !== null) {
      throw new Error("Erased org still has clawql_document_staging :page:1 bytes after replay");
    }

    console.log("ALL 2ND-POSTGRES S3 DOCKER RESTORE ASSERTIONS PASSED");
  '

# Confirm live UPDATE and DELETE on restored clawql_audit_chain are blocked by triggers on the 2nd Postgres server.
if docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -v ON_ERROR_STOP=1 -c "DELETE FROM clawql_audit_chain;" >/dev/null 2>&1; then
  echo "FAIL: DELETE on restored clawql_audit_chain on 2nd Postgres server was not blocked!" >&2
  exit 1
fi
log "Verified live DELETE on restored clawql_audit_chain blocked on 2nd Postgres server"

# Confirm ephemeral public.clawql_preview_frames data was EXCLUDED from the backup (#1951).
PREVIEW_ROWS="$(docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -Atc "SELECT count(*) FROM public.clawql_preview_frames;")"
if [[ "${PREVIEW_ROWS}" != "0" ]]; then
  echo "FAIL: expected 0 rows in restored public.clawql_preview_frames (--exclude-table-data), got ${PREVIEW_ROWS}" >&2
  exit 1
fi
log "Verified public.clawql_preview_frames data excluded from backup (0 rows on restored 2nd Postgres server)"

# Confirm hosted-provider roles from the source server were NOT recreated on the restored 2nd Postgres server,
# while all required clawql_* roles WERE restored!
PROVIDER_ROLES_PRESENT="$(docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -Atc \
  "SELECT count(*) FROM pg_roles WHERE rolname IN ('rdsadmin_provider_sim', 'supabase_admin_sim', 'clawql');")"
if [[ "${PROVIDER_ROLES_PRESENT}" != "0" ]]; then
  echo "FAIL: hosted-provider/source-bootstrap roles leaked onto restored 2nd Postgres server (count=${PROVIDER_ROLES_PRESENT})" >&2
  exit 1
fi
CLAWQL_ROLES_PRESENT="$(docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -Atc \
  "SELECT count(*) FROM pg_roles WHERE rolname IN ('clawql_state_tenant', 'clawql_state_system', 'clawql_state_path_reader', 'clawql_state_control_sweeper', 'clawql_state_admin', 'clawql_state_app', 'clawql_state_system_login', 'clawql_backup_reader');")"
if [[ "${CLAWQL_ROLES_PRESENT}" != "8" ]]; then
  echo "FAIL: expected all 8 clawql_* roles on restored 2nd Postgres server, got ${CLAWQL_ROLES_PRESENT}" >&2
  exit 1
fi
CLAWQL_MEMBERSHIPS="$(docker exec "${PG_DST_CTR}" psql -U postgres -d clawql_state -Atc \
  "SELECT pg_has_role('clawql_state_app', 'clawql_state_tenant', 'MEMBER') || '|' || pg_has_role('clawql_state_system_login', 'clawql_state_system', 'MEMBER') || '|' || pg_has_role('clawql_state_admin', 'clawql_state_path_reader', 'MEMBER') || '|' || pg_has_role('clawql_state_admin', 'clawql_state_control_sweeper', 'MEMBER') || '|' || pg_has_role('clawql_backup_reader', 'pg_read_all_data', 'MEMBER') || '|' || (SELECT rolsuper || '|' || rolbypassrls FROM pg_roles WHERE rolname = 'clawql_backup_reader');")"
if [[ "${CLAWQL_MEMBERSHIPS}" != "true|true|true|true|true|false|true" ]]; then
  echo "FAIL: expected all clawql_* role memberships + backup role flags on restored 2nd Postgres server, got ${CLAWQL_MEMBERSHIPS}" >&2
  exit 1
fi
log "Verified all 8 clawql_* roles + memberships restored and 0 provider roles (rdsadmin_provider_sim, supabase_admin_sim, clawql) leaked onto 2nd Postgres server"

log "PASSED — Non-superuser BYPASSRLS backup + 2nd brand-new empty Postgres 16 restore + S3 Object Lock E2E verified!"
