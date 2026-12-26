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
});
