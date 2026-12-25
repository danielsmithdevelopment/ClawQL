/**
 * Identity store against Postgres JSON state. Skips unless
 * CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdtemp, rm } from "node:fs/promises";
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

import { IdentityStoreService, identityStoreLayerForPath } from "./store.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("IdentityStoreService Postgres", () => {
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

  it("signs in from Postgres after the old identity file is deleted", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-identities-pg-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();

    const path = join(home, "Auth", "identities.json");
    const layer = identityStoreLayerForPath(path);
    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* IdentityStoreService;
        return yield* svc.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-signin-1",
          email: "signin@example.test",
        });
      }).pipe(Effect.provide(layer))
    );

    await rm(path, { force: true });

    const again = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* IdentityStoreService;
        return yield* svc.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-signin-1",
        });
      }).pipe(Effect.provide(layer))
    );
    expect(again.userId).toBe(created.userId);
    await rm(home, { recursive: true, force: true });
  });

  it("after migrate and deleting the old files, sign-in still finds the same user", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-identities-migrate-"));
    process.env.CLAWQL_HOME = home;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    await resetStatePostgresPoolForTests();

    const path = join(home, "Auth", "identities.json");
    const fileLayer = identityStoreLayerForPath(path);
    const created = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* IdentityStoreService;
        return yield* svc.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-migrated",
          email: "migrated@example.test",
        });
      }).pipe(Effect.provide(fileLayer))
    );

    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await migrateJsonStateFromFiles({ home });
    await rm(path, { force: true });

    const layer = identityStoreLayerForPath(path);
    const signedIn = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* IdentityStoreService;
        return yield* svc.getOrCreateFromLinkedIdentity({
          provider: "supabase",
          subject: "sb-migrated",
        });
      }).pipe(Effect.provide(layer))
    );
    expect(signedIn.userId).toBe(created.userId);
    await rm(home, { recursive: true, force: true });
  });
});
