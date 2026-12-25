/**
 * Issued API keys against Postgres JSON state. Skips unless
 * CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireStatePostgresTestLock,
  migrateJsonStateFromFiles,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";

import { resolveAtrClaimsFromHeaders } from "../gateway.js";
import { createIssuedApiKeyStore } from "./store.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("IssuedApiKeyStore Postgres", () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(saved)) delete saved[key];
  });

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

  async function withPostgresHome<T>(fn: (home: string, path: string) => Promise<T>): Promise<T> {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-api-keys-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    if (!process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL) {
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    }
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    const path = join(home, "Auth", "api-keys.json");
    try {
      return await fn(home, path);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  it("reads a newly issued key from Postgres after the old file is deleted", async () => {
    await withPostgresHome(async (home, path) => {
      const store = createIssuedApiKeyStore({ path });
      const issued = await Effect.runPromise(store.issue({ subjectId: "alice", orgId: "acme" }));
      await rm(path, { force: true });
      await rm(join(home, "Auth"), { recursive: true, force: true });

      const ok = await Effect.runPromise(store.validate(issued.secret));
      expect(ok.ok).toBe(true);

      const claims = await resolveAtrClaimsFromHeaders(
        { "x-api-key": issued.secret },
        { mode: "apiKey", apiKeyClaimsResolver: store.asClaimsResolver() }
      );
      expect(claims.ok).toBe(true);
      if (claims.ok) expect(claims.claims.orgId).toBe("acme");
    });
  });

  it("refuses a revoked key on the next request and does not answer from an old file", async () => {
    await withPostgresHome(async (_home, path) => {
      const store = createIssuedApiKeyStore({ path });
      const issued = await Effect.runPromise(store.issue({ subjectId: "bob", orgId: "acme" }));
      const accepted = await resolveAtrClaimsFromHeaders(
        { authorization: `Bearer ${issued.secret}` },
        { mode: "apiKey", apiKeyClaimsResolver: store.asClaimsResolver() }
      );
      expect(accepted.ok).toBe(true);

      await Effect.runPromise(store.revoke(issued.record.id));
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(
        path,
        `${JSON.stringify({ version: 1, keys: [{ ...issued.record, revokedAt: undefined }] }, null, 2)}\n`,
        "utf8"
      );

      const refused = await Effect.runPromise(store.validate(issued.secret));
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.reason).toBe("revoked");

      const next = await resolveAtrClaimsFromHeaders(
        { "x-api-key": issued.secret },
        { mode: "apiKey", apiKeyClaimsResolver: store.asClaimsResolver() }
      );
      expect(next.ok).toBe(false);
    });
  });

  it("after migrate and deleting the old files, a new key works and a revoked key is refused", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-api-keys-migrate-"));
    process.env.CLAWQL_HOME = home;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    await resetStatePostgresPoolForTests();

    const path = join(home, "Auth", "api-keys.json");
    const fileStore = createIssuedApiKeyStore({ path });
    const existing = await Effect.runPromise(
      fileStore.issue({ subjectId: "carol", orgId: "acme" })
    );

    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await migrateJsonStateFromFiles({ home });
    await rm(path, { force: true });

    const store = createIssuedApiKeyStore({ path });
    const still = await Effect.runPromise(store.validate(existing.secret));
    expect(still.ok).toBe(true);

    const fresh = await Effect.runPromise(store.issue({ subjectId: "dave", orgId: "acme" }));
    expect((await Effect.runPromise(store.validate(fresh.secret))).ok).toBe(true);

    await Effect.runPromise(store.revoke(fresh.record.id));
    const revoked = await Effect.runPromise(store.validate(fresh.secret));
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.reason).toBe("revoked");

    await rm(home, { recursive: true, force: true });
  });
});
