/**
 * Org export API-key metadata against Postgres JSON state.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createIssuedApiKeyStore } from "clawql-auth";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { Effect } from "effect";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";

import { buildOrgDataExportZipEffect } from "./org-export";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("buildOrgDataExportZipEffect Postgres api keys", () => {
  const saved = new Map<string, string | undefined>();
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_STATE_DATABASE_URL",
    "CLAWQL_STATE_SYSTEM_DATABASE_URL",
    "CLAWQL_STATE_DATABASE_ADMIN_URL",
  ] as const;

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const key of envKeys) {
      const previous = saved.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    saved.clear();
  });

  it("includes key metadata after the api-keys file is deleted and omits the secret", async () => {
    for (const key of envKeys) saved.set(key, process.env[key]);
    const home = await mkdtemp(join(tmpdir(), "clawql-export-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();

    const orgId = "org_export_pg";
    const orgRoot = join(home, "orgs", orgId);
    await mkdir(join(orgRoot, "Auth"), { recursive: true });
    const path = join(orgRoot, "Auth", "api-keys.json");
    const store = createIssuedApiKeyStore({ path });
    const issued = await Effect.runPromise(
      store.issue({
        subjectId: "user-export",
        orgId,
        role: "member",
        scope: ["execute"],
        label: "export-pg",
      }),
    );
    await rm(path, { force: true });
    await rm(join(orgRoot, "Auth"), { recursive: true, force: true });

    const session = {
      ...MOCK_MANAGED_SESSION,
      orgId,
      orgName: "Export Postgres Org",
      role: "Billing admin",
    };
    const result = await Effect.runPromise(
      buildOrgDataExportZipEffect({ session, env: process.env }),
    );
    const unzipped = unzipSync(result.bytes);
    const names = Object.keys(unzipped);
    expect(names).toContain("metadata/api-keys.json");
    expect(names).toContain("org-home/Auth/api-keys.json");

    const keysMeta = JSON.parse(strFromU8(unzipped["metadata/api-keys.json"]!)) as {
      keys: Array<Record<string, unknown>>;
    };
    expect(keysMeta.keys).toHaveLength(1);
    expect(keysMeta.keys[0]?.id).toBe(issued.record.id);
    expect(keysMeta.keys[0]?.label).toBe("export-pg");
    expect(keysMeta.keys[0]?.secret).toBeUndefined();
    expect(keysMeta.keys[0]?.secretHash).toBeUndefined();
    expect(keysMeta.keys[0]?.salt).toBeUndefined();

    const zipText = Object.values(unzipped)
      .map((u8) => strFromU8(u8))
      .join("\n");
    expect(zipText).not.toContain(issued.secret);
    expect(zipText).not.toContain(issued.record.secretHash);
    expect(zipText).not.toContain(issued.record.salt);

    await rm(home, { recursive: true, force: true });
  });
});
