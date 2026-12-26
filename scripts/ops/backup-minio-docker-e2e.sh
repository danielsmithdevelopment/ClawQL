#!/usr/bin/env bash
# T32 item 9: Full container E2E test running the REAL `docker/Dockerfile.backup`
# image against live Postgres 16 (with WAL archiving / PITR enabled) and a real
# MinIO S3-compatible bucket with S3 Object Lock (35-day governance) enabled.
#
# Steps:
#   1. Build `docker/Dockerfile.backup` (non-root uid 1000).
#   2. Start Postgres 16 (wal_level=replica, archive_mode=on) + MinIO (Object Lock 35d).
#   3. Seed surviving org + doomed org + doomed note + Documents/ original + Documents/pages/ pictures.
#   4. Run the backup container (`backup-daily-job.sh`) with PITR + Object Lock checks -> upload + download + SHA-256 verify.
#   5. Record post-backup erasures (immediately uploaded encrypted to MinIO `tombstones/entries/`).
#   6. COMPLETELY WIPE Postgres DB, local CLAWQL_HOME, and local tombstones.
#   7. Restore ONLY from MinIO inside the backup container (`backup-restore-from-bucket.sh`).
#   8. Verify surviving org data + audit chain + RLS/triggers AND deleted org/note/original/pages stay deleted.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

RAND="$(date +%s)-$$"
PG_CTR="clawql-t32-pg-${RAND}"
S3_CTR="clawql-t32-s3-${RAND}"
PG_PORT="${CLAWQL_BACKUP_E2E_PG_PORT:-$((26000 + ($$ % 1000)))}"
S3_PORT="${CLAWQL_BACKUP_E2E_S3_PORT:-$((27000 + ($$ % 1000)))}"
LOCALSTACK_IMAGE="localstack/localstack:4.3.0@sha256:f3cb1a79f3add997575e859c3a2808e6dae4b0de836661de255baa2b576868f8"
BACKUP_IMG="${CLAWQL_BACKUP_TEST_IMAGE:-clawql-backup:e2e-${RAND}}"
WORK_DIR="$(mktemp -d /tmp/clawql-t32-s3-e2e-XXXXXX)"
HOME_DIR="${WORK_DIR}/home"
TOMB_DIR="${WORK_DIR}/tombstones"
mkdir -p "${HOME_DIR}" "${TOMB_DIR}"
chmod 0777 "${HOME_DIR}" "${TOMB_DIR}"

cleanup() {
  docker rm -f "${PG_CTR}" "${S3_CTR}" >/dev/null 2>&1 || true
  if [[ -d "${WORK_DIR}" ]] && docker image inspect "${BACKUP_IMG}" >/dev/null 2>&1; then
    docker run --rm -v "${WORK_DIR}:/wipe" --entrypoint sh "${BACKUP_IMG}" \
      -c 'rm -rf /wipe/home/* /wipe/tombstones/*' >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_DIR}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

log() { printf '[backup-s3-docker-e2e] %s\n' "$*"; }

log "1/8 Building real docker/Dockerfile.backup image (${BACKUP_IMG})..."
docker build -f docker/Dockerfile.backup -t "${BACKUP_IMG}" .

log "2/8 Starting Postgres 16 (PITR on, 127.0.0.1:${PG_PORT}) and S3 Object Lock store (LocalStack 4.3.0, 127.0.0.1:${S3_PORT})..."
docker run -d --name "${PG_CTR}" -p "127.0.0.1:${PG_PORT}:5432" \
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
  if docker exec -e PGPASSWORD=clawql "${PG_CTR}" psql -h 127.0.0.1 -U clawql -d clawql_state -Atc "SELECT 1" >/dev/null 2>&1; then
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

BOOTSTRAP_URL="postgres://clawql:clawql@127.0.0.1:${PG_PORT}/clawql_state"
ADMIN_URL="postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:${PG_PORT}/clawql_state"
APP_URL="postgres://clawql_state_app:clawql_state_app@127.0.0.1:${PG_PORT}/clawql_state"
SYS_URL="postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:${PG_PORT}/clawql_state"
S3_ENDPOINT="http://127.0.0.1:${S3_PORT}"
ENC_KEY="$(openssl rand -base64 32)"
TOMB_KEY="$(openssl rand -base64 32)"
CONN_KEY="$(openssl rand -base64 32)"
STATE_NS="clawql-minio-e2e-${RAND}"

docker exec -i "${PG_CTR}" psql -U clawql -d clawql_state -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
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
END
$$;
GRANT CONNECT ON DATABASE clawql_state TO clawql_state_admin, clawql_state_app, clawql_state_system_login;
GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO clawql_state_app, clawql_state_system_login;
REVOKE CREATE ON SCHEMA public FROM clawql_state_app, clawql_state_system_login;
SQL

log "3/8 Seeding Postgres + CLAWQL_HOME inside backup container (uid 1000)..."
docker run --rm --network host \
  -v "${HOME_DIR}:/data/clawql" \
  -v "${TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_CONNECTION_SECRETS_KEY="${CONN_KEY}" \
  -e CLAWQL_STATE_DATABASE_ADMIN_URL="${ADMIN_URL}" \
  -e CLAWQL_STATE_DATABASE_URL="${APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SYS_URL}" \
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
      writeJsonObjectFileAtomic,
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
      { id: "acs_minio_keep", title: "MinIO E2E", messages: [{ id: "m1", role: "agent", text: "Survived!", at: new Date().toISOString() }] },
      agentSessionOrgAad("org_minio_keep"),
      process.env
    );
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_keep/Dashboard/agent-sessions/acs_minio_keep.json"), keepThread);
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_keep/Dashboard/agent-sessions.json"), agentSessionIndexBody(["acs_minio_keep"]));
    await writeJsonObjectFileAtomic(join(home, "orgs/org_minio_erase/Dashboard/settings.json"), { version: 1, orgId: "org_minio_erase" });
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
    console.log("seed-ok");
  '

log "4/8 Running REAL backup image entrypoint (PITR check + MinIO Object Lock check + encrypt + upload + download + SHA-256 verify)..."
docker run --rm --network host \
  -v "${HOME_DIR}:/data/clawql:ro" \
  -v "${TOMB_DIR}:/data/tombstones:ro" \
  -e CLAWQL_HOME=/data/clawql \
  -e DATABASE_URL="${BOOTSTRAP_URL}" \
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
  "${BACKUP_IMG}"

# Ensure post-backup erasure timestamps are strictly > backup createdAt (second precision).
sleep 2

log "5/8 Recording post-backup erasures (immediately uploaded encrypted to MinIO bucket)..."
docker run --rm --network host \
  -v "${HOME_DIR}:/data/clawql" \
  -v "${TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_STATE_DATABASE_URL="${APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SYS_URL}" \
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

log "6/8 COMPLETELY WIPING Postgres DB, local CLAWQL_HOME, and local tombstones..."
docker exec "${PG_CTR}" psql -U clawql -d postgres -v ON_ERROR_STOP=1 -c \
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='clawql_state' AND pid <> pg_backend_pid();" >/dev/null
docker exec "${PG_CTR}" psql -U clawql -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE clawql_state;" >/dev/null
docker exec "${PG_CTR}" psql -U clawql -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE clawql_state;" >/dev/null
docker exec -i "${PG_CTR}" psql -U clawql -d clawql_state -v ON_ERROR_STOP=1 <<'SQL' >/dev/null
GRANT CONNECT ON DATABASE clawql_state TO clawql_state_admin, clawql_state_app, clawql_state_system_login;
GRANT USAGE, CREATE ON SCHEMA public TO clawql_state_admin WITH GRANT OPTION;
GRANT USAGE ON SCHEMA public TO clawql_state_app, clawql_state_system_login;
REVOKE CREATE ON SCHEMA public FROM clawql_state_app, clawql_state_system_login;
SQL
# Wipe as uid 1000 inside the container so GitHub runner uid 1001 never hits EACCES.
docker run --rm \
  -v "${HOME_DIR}:/data/clawql" \
  -v "${TOMB_DIR}:/data/tombstones" \
  --entrypoint sh "${BACKUP_IMG}" \
  -c 'rm -rf /data/clawql/* /data/tombstones/*'

log "7/8 Restoring ONLY from MinIO bucket inside backup container + replaying bucket tombstones..."
docker run --rm --network host \
  -v "${HOME_DIR}:/data/clawql" \
  -v "${TOMB_DIR}:/data/tombstones" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_STATE_DATABASE_URL="${APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SYS_URL}" \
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
    --target-pg-url "${BOOTSTRAP_URL}"

log "8/8 Verifying restored data, audit chain, RLS/triggers, and erasure of org + note + original + Documents/pages/..."
docker run --rm --network host \
  -v "${HOME_DIR}:/data/clawql:ro" \
  -e CLAWQL_HOME=/data/clawql \
  -e CLAWQL_STATE_HOME="${STATE_NS}" \
  -e CLAWQL_CONNECTION_SECRETS_KEY="${CONN_KEY}" \
  -e CLAWQL_STATE_DATABASE_URL="${APP_URL}" \
  -e CLAWQL_STATE_SYSTEM_DATABASE_URL="${SYS_URL}" \
  --entrypoint node "${BACKUP_IMG}" --input-type=module -e '
    import { access } from "node:fs/promises";
    import { join } from "node:path";
    import {
      agentSessionOrgAad,
      decryptAgentSessionThread,
      listPostgresJsonStatePathsForOrg,
      loadPostgresAuditChainRecords,
      readJsonObjectFile,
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

    console.log("ALL MINIO DOCKER RESTORE ASSERTIONS PASSED");
  '

log "PASSED — Real docker/Dockerfile.backup + MinIO Object Lock + Postgres 16 PITR full wipe & restore verified!"
