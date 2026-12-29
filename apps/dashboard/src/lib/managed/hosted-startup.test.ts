import { describe, expect, it } from "vitest";

import { assertHostedConsoleStartup } from "./hosted-startup";

const VALID_HOSTED_ENV = {
  CLAWQL_MANAGED_MULTI_TENANT: "1",
  CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
  CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
  CLAWQL_RATE_LIMIT_HMAC_SECRET: "a9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a392",
  CLAWQL_SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
  CLAWQL_HOME: "/app/.clawql",
  CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
};

describe("hosted console startup", () => {
  // The chart's managed profile always sets CLAWQL_HOSTED_BILLING=1 and refuses an override.
  it.each(["CLAWQL_MANAGED_MULTI_TENANT", "CLAWQL_CONSOLE_ORIGIN", "CLAWQL_PASSKEY_RP_ID"])(
    "OPS-03: with the production profile's settings minus %s, refuses to start and names it",
    (setting) => {
      const profile = { ...VALID_HOSTED_ENV, CLAWQL_HOSTED_BILLING: "1" };
      expect(() => assertHostedConsoleStartup(profile)).not.toThrow();
      expect(() => assertHostedConsoleStartup({ ...profile, [setting]: undefined })).toThrow(
        setting
      );
    }
  );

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
        CLAWQL_RATE_LIMIT_HMAC_SECRET: VALID_HOSTED_ENV.CLAWQL_RATE_LIMIT_HMAC_SECRET,
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/tombstones.enc.json",
      })
    ).toThrow(/CLAWQL_PASSKEY_RP_ID/);
  });

  it("refuses to start hosted mode when CLAWQL_RATE_LIMIT_HMAC_SECRET is missing, too short, a placeholder, or only other secrets are set", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/tombstones.enc.json",
        // Must NEVER accept connection or JWT secrets as a substitute!
        CLAWQL_CONNECTION_SECRETS_KEY: "0".repeat(64),
        CLAWQL_SUPABASE_JWT_SECRET: "j".repeat(64),
      })
    ).toThrow(/CLAWQL_RATE_LIMIT_HMAC_SECRET/);

    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "too-short-secret",
      })
    ).toThrow(/at least 32 characters/);

    expect(() =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        CLAWQL_RATE_LIMIT_HMAC_SECRET: "changeme-0123456789abcdef0123456789abcdef",
      })
    ).toThrow(/placeholder/i);
  });

  it.each([undefined, "", "   "])(
    "refuses to start hosted mode when CLAWQL_SUPABASE_SERVICE_ROLE_KEY is %j",
    (value) => {
      expect(() =>
        assertHostedConsoleStartup({ ...VALID_HOSTED_ENV, CLAWQL_SUPABASE_SERVICE_ROLE_KEY: value })
      ).toThrow(/CLAWQL_SUPABASE_SERVICE_ROLE_KEY is required/);
    }
  );

  it.each([
    "CLAWQL_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY",
  ])("refuses to start hosted mode when %s exposes the service role key", (name) => {
    const start = () =>
      assertHostedConsoleStartup({
        ...VALID_HOSTED_ENV,
        [name]: VALID_HOSTED_ENV.CLAWQL_SUPABASE_SERVICE_ROLE_KEY,
      });
    expect(start).toThrow(new RegExp(`same value as ${name}, which is public`));
    expect(start).not.toThrow(new RegExp(VALID_HOSTED_ENV.CLAWQL_SUPABASE_SERVICE_ROLE_KEY));
  });

  it("refuses to start hosted mode when CLAWQL_ERASURE_TOMBSTONES_PATH is missing", () => {
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_RATE_LIMIT_HMAC_SECRET: VALID_HOSTED_ENV.CLAWQL_RATE_LIMIT_HMAC_SECRET,
        CLAWQL_SUPABASE_SERVICE_ROLE_KEY: VALID_HOSTED_ENV.CLAWQL_SUPABASE_SERVICE_ROLE_KEY,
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
        CLAWQL_RATE_LIMIT_HMAC_SECRET: VALID_HOSTED_ENV.CLAWQL_RATE_LIMIT_HMAC_SECRET,
        CLAWQL_SUPABASE_SERVICE_ROLE_KEY: VALID_HOSTED_ENV.CLAWQL_SUPABASE_SERVICE_ROLE_KEY,
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/app/.clawql/.clawql/erasure-tombstones.json",
      })
    ).toThrow(/must not be inside CLAWQL_HOME/);

    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_RATE_LIMIT_HMAC_SECRET: VALID_HOSTED_ENV.CLAWQL_RATE_LIMIT_HMAC_SECRET,
        CLAWQL_SUPABASE_SERVICE_ROLE_KEY: VALID_HOSTED_ENV.CLAWQL_SUPABASE_SERVICE_ROLE_KEY,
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
