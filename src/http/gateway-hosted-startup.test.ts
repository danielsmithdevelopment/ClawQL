import { describe, expect, it } from "vitest";

import { assertGatewayHostedStartup } from "./gateway-hosted-startup.js";

describe("gateway hosted startup guards (T32 items 5 & 7)", () => {
  it("refuses hosted gateway startup when CLAWQL_ERASURE_TOMBSTONES_PATH is missing", async () => {
    await expect(
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_HOME: "/app/.clawql",
      })
    ).rejects.toThrow(/CLAWQL_ERASURE_TOMBSTONES_PATH/);
  });

  it("refuses hosted gateway startup when CLAWQL_ERASURE_TOMBSTONES_PATH is inside CLAWQL_HOME", async () => {
    await expect(
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/app/.clawql/.clawql/tombstones.json",
      })
    ).rejects.toThrow(/must not be inside CLAWQL_HOME/);
  });

  it("allows hosted gateway startup when CLAWQL_ERASURE_TOMBSTONES_PATH is outside CLAWQL_HOME", async () => {
    await expect(
      assertGatewayHostedStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
      })
    ).resolves.toBeUndefined();
  });

  it("allows single-tenant gateway startup without hosted settings", async () => {
    await expect(assertGatewayHostedStartup({})).resolves.toBeUndefined();
  });

  it("refuses gateway startup when CLAWQL_BACKUP_REQUIRE_IMMUTABLE=1 and bucket is unconfigured", async () => {
    await expect(
      assertGatewayHostedStartup({
        CLAWQL_BACKUP_REQUIRE_IMMUTABLE: "1",
      })
    ).rejects.toThrow(/CLAWQL_BACKUP_BUCKET/);
  });

  it("refuses gateway startup when CLAWQL_BACKUPS_ENABLED=1 and bucket, credentials, or encryption key are missing", async () => {
    const base = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_HOME: "/app/.clawql",
      CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
      CLAWQL_BACKUPS_ENABLED: "1",
    };

    await expect(assertGatewayHostedStartup(base)).rejects.toThrow(/CLAWQL_BACKUP_BUCKET/);
    await expect(
      assertGatewayHostedStartup({ ...base, CLAWQL_BACKUP_BUCKET: "clawql-backups-prod" })
    ).rejects.toThrow(/Backup bucket credentials/);
    await expect(
      assertGatewayHostedStartup({
        ...base,
        CLAWQL_BACKUP_BUCKET: "clawql-backups-prod",
        CLAWQL_BACKUP_ACCESS_KEY_ID: "ak-test",
        CLAWQL_BACKUP_SECRET_ACCESS_KEY: "sk-test",
      })
    ).rejects.toThrow(/CLAWQL_BACKUP_ENCRYPTION_KEY/);
    await expect(
      assertGatewayHostedStartup({
        ...base,
        CLAWQL_BACKUP_BUCKET: "clawql-backups-prod",
        CLAWQL_BACKUP_ACCESS_KEY_ID: "ak-test",
        CLAWQL_BACKUP_SECRET_ACCESS_KEY: "sk-test",
        CLAWQL_BACKUP_ENCRYPTION_KEY: "enc-key-test",
      })
    ).resolves.toBeUndefined();
  });
});
