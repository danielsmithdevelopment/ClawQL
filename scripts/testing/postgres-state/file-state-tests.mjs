/**
 * What may still reach the disk while a suite runs with Postgres state. The
 * guard in `setup.mjs` fails a test file for any other state store it writes.
 */

/**
 * Known gap: these are on the Postgres allowlist, but their code reads or writes
 * the file directly, so they are files in both modes. Remove an entry when its
 * store moves to the shared helper. Paths are relative to `CLAWQL_HOME`.
 */
const STORES_STILL_ON_DISK = [
  /^(orgs\/[^/]+\/)?(Memory\/)?\.clawql\/erasure-(deny|tombstones)\.json$/,
  /^(orgs\/[^/]+\/)?\.clawql\/sync-local-hash-cache\.v1\.json$/,
  /^agents\/registry\/orgs\/[^/]+\/instances\.json$/,
  /^network\/(network|registry\/orgs\/[^/]+\/gateways)\.json$/,
  /^Inference\/(pipeline|tier-map|tier-map\.adapters)\.json$/,
  /^(Payments|Web)\/audit\.meta\.json$/,
  /^Payments\/accounting-map\.json$/,
  /^(orgs\/[^/]+\/)?sources\/[^/]+\/(spec|introspection|openapi)\.json$/,
  /^(ManagedGateway\/gateway|operation-risk|sandbox\/config|sync)\.json$/,
];

export function isStoreStillOnDisk(relativePath) {
  return STORES_STILL_ON_DISK.some((pattern) => pattern.test(relativePath));
}

/**
 * Test files about file mode itself. They still run, without the database URLs,
 * so they test the same thing in both runs. Each needs a reason.
 */
const FILE_STATE_TESTS = {
  "packages/clawql-core/src/utils/backup-erasure-tombstones.test.ts":
    "restores a file backup; backup-erasure-tombstones.postgres.integration.test.ts covers Postgres",
  "packages/clawql-core/src/utils/postgres-json-state.test.ts":
    "checks which environments select files and which select Postgres",
  "src/composition/gateway-auth-new-org.test.ts":
    "counts key folder listings and deletes a key folder; gateway-auth.postgres.integration.test.ts covers Postgres",
};

export function fileStateReason(testFile) {
  return FILE_STATE_TESTS[testFile] ?? null;
}
