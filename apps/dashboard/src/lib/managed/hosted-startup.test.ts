import { describe, expect, it } from "vitest";

import { assertHostedConsoleStartup } from "./hosted-startup";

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
    expect(() =>
      assertHostedConsoleStartup({
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
        CLAWQL_HOME: "/app/.clawql",
        CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
      })
    ).not.toThrow();
  });

  it("keeps single-tenant installs starting without the hosted settings", () => {
    expect(() => assertHostedConsoleStartup({})).not.toThrow();
  });

  it("refuses hosted startup when CLAWQL_BACKUPS_ENABLED=1 and bucket, credentials, or encryption key are missing", () => {
    const baseHosted = {
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      CLAWQL_PASSKEY_RP_ID: "cloud.ontologiql.com",
      CLAWQL_HOME: "/app/.clawql",
      CLAWQL_ERASURE_TOMBSTONES_PATH: "/var/lib/clawql-tombstones/erasure-tombstones.enc.json",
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
});
