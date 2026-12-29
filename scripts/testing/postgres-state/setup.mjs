/**
 * Per-test-file setup for the Postgres state run. Points the process at the
 * least-privilege logins, and fails the file if a state store reaches the disk.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterAll, expect, vi } from "vitest";

import { fileStateReason, isStoreStillOnDisk } from "./file-state-tests.mjs";
import { applicationNameFor, stateTestUrls } from "./urls.mjs";

const repoRoot = join(import.meta.dirname, "../../..");
const testFile = relative(repoRoot, expect.getState().testPath).split(sep).join("/");
const urls = stateTestUrls();

if (fileStateReason(testFile)) {
  delete process.env.CLAWQL_STATE_DATABASE_URL;
  delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
} else {
  process.env.CLAWQL_STATE_DATABASE_URL = urls.app;
  process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = urls.system;
}
/** Tests must not get the login that owns the tables. */
delete process.env.CLAWQL_STATE_DATABASE_ADMIN_URL;
/** Without a home of its own, a test file would share the rows of `~/.ClawQL`. */
process.env.CLAWQL_HOME ??= fs.mkdtempSync(join(tmpdir(), "clawql-state-home-"));
/** Tags every connection, including child processes, so the ledger can name the test file. */
process.env.PGAPPNAME = applicationNameFor(testFile);

/** Read at call time, so a test that unsets the URL really gets file mode. */
globalThis.__clawqlStateTestEnv = () => {
  const env = {};
  for (const name of ["CLAWQL_STATE_DATABASE_URL", "CLAWQL_STATE_SYSTEM_DATABASE_URL"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
};

const jsonWrites = new Set();
const noteWrite = (path) => {
  if (typeof path === "string" && path.endsWith(".json")) jsonWrites.add(resolve(path));
};
const { renameSync, writeFileSync } = fs;
const { rename, writeFile } = fs.promises;
fs.writeFileSync = (path, ...rest) => {
  noteWrite(path);
  return writeFileSync(path, ...rest);
};
fs.renameSync = (from, to) => {
  noteWrite(to);
  return renameSync(from, to);
};
fs.promises.writeFile = (path, ...rest) => {
  noteWrite(path);
  return writeFile(path, ...rest);
};
fs.promises.rename = (from, to) => {
  noteWrite(to);
  return rename(from, to);
};
syncBuiltinESMExports();

afterAll(async () => {
  if (jsonWrites.size === 0 || fileStateReason(testFile)) return;
  const { isDiskOnlySecretStatePath, isPostgresAllowlistedStatePath, relativeStatePath } =
    await vi.importActual("clawql-core");
  /** Tests use many homes, so treat every parent folder as a possible one. */
  const isStateStore = (path) => {
    for (let home = dirname(path); home !== dirname(home); home = dirname(home)) {
      if (
        isPostgresAllowlistedStatePath(path, home) &&
        !isDiskOnlySecretStatePath(path, home) &&
        !isStoreStillOnDisk(relativeStatePath(path, home))
      ) {
        return true;
      }
    }
    return false;
  };
  /** Paths a test placed on disk on purpose, such as a leftover key file. */
  const fixtures = globalThis.__clawqlDiskStateFixtures ?? new Set();
  const onDisk = [...jsonWrites].filter((path) => isStateStore(path) && !fixtures.has(path));
  if (onDisk.length > 0) {
    throw new Error(
      `Postgres state mode: ${testFile} wrote ${onDisk.length} state store(s) to disk:\n` +
        onDisk.map((path) => `  ${path}`).join("\n") +
        "\nPass `env` through to the state helper, or seed with writeJsonObjectFileAtomic." +
        "\nIf the test is about files, list it in scripts/testing/postgres-state/file-state-tests.mjs."
    );
  }
});
