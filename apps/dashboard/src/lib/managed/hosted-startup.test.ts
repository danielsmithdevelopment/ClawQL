import { describe, expect, it } from "vitest";

import { assertHostedConsoleStartup } from "./hosted-startup";

const VALID_HOSTED_ENV = {
  CLAWQL_MANAGED_MULTI_TENANT: "1",
  CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
  CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
  CLAWQL_HOME: "/app/.clawql",
  CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
};

describe("hosted console startup", () => {
  it("refuses to start hosted mode without CLAWQL_CONSOLE_ORIGIN", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/tombstones.enc.json",
      })
    ).toThrow(/CLAWQL_CONSOLE_ORIGIN/);
  });

  it("refuses to start hosted mode without CLAWQL_PASSKEY_RP_ID", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/tombstones.enc.json",
      })
    ).toThrow(/CLAWQL_PASSKEY_RP_ID/);
  });

  it("refuses to start hosted mode when CLAWQL_ERASURE_TOMBSTONES_PATH is missing", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
      })
    ).toThrow(/CLAWQL_ERASURE_TOMBSTONES_PATH/);
  });

  it("refuses to start hosted mode when CLAWQL_ERASURE_TOMBSTONES_PATH resolves inside CLAWQL_HOME", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/app/.clawql/.clawql/erasure-tombstones.json",
      })
    ).toThrow(/must not be inside CLAWQL_HOME/);

    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/other/../../../app/.clawql/tombstones.json",
      })
    ).toThrow(/must not be inside CLAWQL_HOME/);
  });

  it("refuses CLAWQL_HOSTED_BILLING=1 without CLAWQL_MANAGED_MULTI_TENANT=1", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_HOSTED_BILLING: "1",
      })
    ).toThrow(/CLAWQL_HOSTED_BILLING/);
  });

  it("starts when hosted mode has console origin, passkey RP id, and out-of-band tombstones path", () => {
    expect(() => assertHostedConsoleStartup(VALID_HOSTED_ENV)).not.toThrow();
  });

  it("keeps single-tenant installs starting without the hosted settings", () => {
    expect(() => assertHostedConsoleStartup({})).not.toThrow();
  });

  it("refuses hosted startup when CLAWQL_BACKUPS_ENABLED=1 and bucket, credentials, or encryption key are missing", () => {
    const baseHosted = {
      ...VALID_HOSTED_ENV,
      CLAWQL_BACKUPS_ENABLED: "1",
    };

    expect(() => assertHostedConsoleStartup(baseHosted)).toThrow(/CLAWQL_BACKUP_BUCKET/);

    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_BACKUP_BUCKET: "clawql-backups-prod",
      })
    ).toThrow(/Backup bucket credentials/);

    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_BACKUP_BUCKET: "clawql-backups-prod",
        CLAWQL_BACKUP_ACCESS_KEY_ID: "ak-test",
        CLAWQL_BACKUP_SECRET_ACCESS_KEY: "sk-test",
      })
    ).toThrow(/CLAWQL_BACKUP_ENCRYPTION_KEY/);

    expect(() =>
      assertHostedConsoleStartup({
        ...baseHosted,
        CLAWQL_BACKUP_BUCKET: "clawql-backups-prod",
        CLAWQL_BACKUP_ACCESS_KEY_ID: "ak-test",
        CLAWQL_BACKUP_SECRET_ACCESS_KEY: "sk-test",
        CLAWQL_BACKUP_ENCRYPTION_KEY: "enc-key-test",
      })
    ).not.toThrow();
  });

  it("refuses hosted mode when CLAWQL_VECTOR_BACKEND=postgres", () => {
    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_VECTOR_BACKEND: "postgres",
      })
    ).toThrow(/CLAWQL_VECTOR_BACKEND=postgres/);
  });

  it("refuses hosted mode when CLAWQL_MEMORY_PG_URL or CLAWQL_VECTOR_DATABASE_URL is set", () => {
    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_MEMORY_PG_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_MEMORY_PG_URL/);

    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_VECTOR_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/CLAWQL_VECTOR_DATABASE_URL/);
  });

  it("refuses hosted mode when Ouroboros, Postgres inference, or Postgres payments audit are enabled", () => {
    expect(() =>
      assertHostedConsoleStartup({ ...VALID_HOSTED_ENV, CLAWQL_ENABLE_OUROBOROS_TOOLS: "1" })
    ).toThrow(/clawql_ouroboros_events/);
    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_OUROBOROS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_ouroboros_events/);
    expect(() =>
      assertHostedConsoleStartup({ ...VALID_HOSTED_ENV, CLAWQL_INFERENCE_STORE: "postgres" })
    ).toThrow(/clawql_inference_calls/);
    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_INFERENCE_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_inference_calls/);
    expect(() =>
      assertHostedConsoleStartup({ ...VALID_HOSTED_ENV, CLAWQL_PAYMENTS_AUDIT_STORE: "postgres" })
    ).toThrow(/clawql_payments_audit/);
    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_PAYMENTS_DATABASE_URL: "postgres://user:pass@localhost:5432/clawql",
      })
    ).toThrow(/clawql_payments_audit/);
  });
});
