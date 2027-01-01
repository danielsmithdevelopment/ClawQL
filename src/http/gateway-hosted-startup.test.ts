import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  assertGatewayHostedStartup,
  assertGatewayHostedStartupEffect,
} from "./gateway-hosted-startup.js";

const VALID_HOSTED_ENV = {
  CLAWQL_MANAGED_MULTI_TENANT: "1",
  CLAWQL_HOME: "/app/.clawql",
  CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
  CLAWQL_RATE_LIMIT_HMAC_SECRET: "a9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a392",
};

describe("gateway hosted startup guards", () => {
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
    await expect(assertGatewayHostedStartup(VALID_HOSTED_ENV)).resolves.toBeUndefined();
  });

  it("refuses hosted startup when CLAWQL_RATE_LIMIT_HMAC_SECRET is missing, short, or a placeholder", async () => {
    for (const secret of [undefined, "too-short", "changeme-0123456789abcdef0123456789abcdef"]) {
      await expect(
        assertGatewayHostedStartup({
          ...VALID_HOSTED_ENV,
          CLAWQL_RATE_LIMIT_HMAC_SECRET: secret,
          CLAWQL_CONNECTION_SECRETS_KEY: "0".repeat(64),
        })
      ).rejects.toThrow(/CLAWQL_RATE_LIMIT_HMAC_SECRET/);
    }
  });

  it("allows single-tenant gateway startup with any backend settings", async () => {
    await expect(assertGatewayHostedStartup({})).resolves.toBeUndefined();
    await expect(
      assertGatewayHostedStartup({
        CLAWQL_VECTOR_BACKEND: "postgres",
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_ENABLE_OUROBOROS_TOOLS: "1",
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_INFERENCE_STORE: "postgres",
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).resolves.toBeUndefined();
  });

  it("allows hosted multi-tenant startup when shared single-tenant tables are disabled", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_VECTOR_BACKEND: "sqlite",
        CLAWQL_PENDING_STORE: "postgres",
        CLAWQL_PENDING_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql_pending",
      })
    ).resolves.toBeUndefined();
  });

  it("refuses hosted production startup with tool-call enforcement switched off", async () => {
    const production = { ...VALID_HOSTED_ENV, NODE_ENV: "production" };
    await expect(assertGatewayHostedStartup(production)).resolves.toBeUndefined();
    for (const [setting, value] of [
      ["CLAWQL_ALLOW_NO_ENFORCEMENT", "1"],
      ["CLAWQL_OPERATION_RISK_ENFORCE", "0"],
      ["CLAWQL_CAPABILITY_LIFECYCLE", "off"],
      ["CLAWQL_ENABLE_SESSION_IFC", "0"],
    ] as const) {
      await expect(assertGatewayHostedStartup({ ...production, [setting]: value })).rejects.toThrow(
        setting
      );
    }
  });

  it("refuses hosted gateway startup when Vault is configured but unreachable", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        VAULT_ADDR: "http://127.0.0.1:1",
        VAULT_TOKEN: "unused",
      })
    ).rejects.toThrow(/Vault is not usable.*Refusing to start/);
    await expect(
      assertGatewayHostedStartup({ ...VALID_HOSTED_ENV, VAULT_KUBERNETES_ROLE: "clawql-gateway" })
    ).rejects.toThrow(/VAULT_ADDR is not set/);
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
      ...VALID_HOSTED_ENV,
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

  it("refuses hosted startup when CLAWQL_VECTOR_BACKEND=postgres", async () => {
    const env = {
      ...VALID_HOSTED_ENV,
      CLAWQL_VECTOR_BACKEND: "postgres",
    };
    await expect(assertGatewayHostedStartup(env)).rejects.toThrow(/CLAWQL_VECTOR_BACKEND=postgres/);
    const exit = await Effect.runPromiseExit(assertGatewayHostedStartupEffect(env));
    expect(exit._tag).toBe("Failure");
  });

  it("refuses hosted startup when CLAWQL_MEMORY_PG_URL or CLAWQL_VECTOR_DATABASE_URL is set", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).rejects.toThrow(/CLAWQL_MEMORY_PG_URL/);

    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_VECTOR_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).rejects.toThrow(/CLAWQL_VECTOR_DATABASE_URL/);
  });

  it("refuses hosted startup when Ouroboros tools or Postgres store are enabled", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_ENABLE_OUROBOROS_TOOLS: "1",
      })
    ).rejects.toThrow(/clawql_ouroboros_events/);

    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_INSTANCE_SPEC: JSON.stringify({ ouroboros: { enabled: true } }),
      })
    ).rejects.toThrow(/clawql_ouroboros_events/);

    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).rejects.toThrow(/clawql_ouroboros_events/);
  });

  it("refuses hosted startup when Postgres inference store is configured", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_INFERENCE_STORE: "postgres",
      })
    ).rejects.toThrow(/clawql_inference_calls/);

    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).rejects.toThrow(/clawql_inference_calls/);
  });

  it("refuses hosted startup when Postgres payments audit store is configured", async () => {
    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_PAYMENTS_AUDIT_STORE: "postgres",
      })
    ).rejects.toThrow(/clawql_payments_audit/);

    await expect(
      assertGatewayHostedStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).rejects.toThrow(/clawql_payments_audit/);
  });
});
