import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  createIssuedApiKeyStore,
  IdentityStoreService,
  identityStoreLayerForPath,
} from "clawql-auth";
import { resolveAtrClaimsFromHeaders } from "clawql-auth/gateway";
import {
  acquireStatePostgresTestLock,
  hashJsonObject,
  migrateJsonStateFromFiles,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { runStateMigrate } from "./state-cli.js";

const dbUrl = stateDatabaseUrl();

describe("clawql state migrate", () => {
  it("refuses to run without --from-files", async () => {
    expect(await runStateMigrate({})).toBe(1);
  });
});

describe.skipIf(!dbUrl)("clawql state migrate --from-files", () => {
  const saved: Record<string, string | undefined> = {};

  function stash(key: string): void {
    if (!(key in saved)) saved[key] = process.env[key];
  }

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

  it("dry-run reports count and SHA-256 hash without writing rows or changing permissions", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-dryrun-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      const idPath = join(home, "Auth", "identities.json");
      const body = { version: 1, users: [] };
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(idPath, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });

      const dry = await migrateJsonStateFromFiles({ home, dryRun: true });
      const row = dry.stores.find((s) => s.path === idPath);
      expect(row?.count).toBe(2);
      expect(row?.hash).toBe(hashJsonObject(body));
      expect(await readJsonObjectFile(idPath)).toBeNull();
      expect((await stat(idPath)).mode & 0o777).not.toBe(0o444);
      expect(await runStateMigrate({ fromFiles: true, dryRun: true, home, json: true })).toBe(0);
      expect(await readJsonObjectFile(idPath)).toBeNull();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("migrates a store, marks files read-only (0o444), and is safe to run twice", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      const idPath = join(home, "Auth", "identities.json");
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(idPath, `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`);
      expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
      expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
      expect((await stat(idPath)).mode & 0o777).toBe(0o444);
      expect(await readJsonObjectFile(idPath)).toEqual({ version: 1, users: [] });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("migrates --home when CLAWQL_HOME points at a different directory", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const otherHome = await mkdtemp(join(tmpdir(), "clawql-state-cli-other-"));
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-home-"));
    process.env.CLAWQL_HOME = otherHome;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(
        join(home, "Auth", "identities.json"),
        `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`
      );
      expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
    } finally {
      await rm(otherHome, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("aborts cleanly when any store file is corrupt without partially migrating earlier stores", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-corrupt-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
      "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    try {
      const validEarlier = join(home, "Auth", "api-keys.json");
      const corruptLater = join(home, "Auth", "identities.json");
      await mkdir(join(home, "Auth"), { recursive: true });
      await writeFile(validEarlier, `${JSON.stringify({ version: 1, keys: [] }, null, 2)}\n`, {
        mode: 0o600,
      });
      await writeFile(corruptLater, '{"half":', "utf8");

      expect(await runStateMigrate({ fromFiles: true, home })).toBe(1);
      // Pre-flight validation ensures zero rows were written and earlier files stay writable.
      expect(await readJsonObjectFile(validEarlier)).toBeNull();
      expect((await stat(validEarlier)).mode & 0o777).not.toBe(0o444);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("after migrate and deleting old JSON files, new API key works, revoked API key is refused, and sign-in works", async () => {
    stash("CLAWQL_HOME");
    stash("CLAWQL_STATE_DATABASE_URL");
    stash("CLAWQL_STATE_SYSTEM_DATABASE_URL");
    const home = await mkdtemp(join(tmpdir(), "clawql-state-cli-post-"));
    process.env.CLAWQL_HOME = home;
    delete process.env.CLAWQL_STATE_DATABASE_URL;
    await resetStatePostgresPoolForTests();
    try {
      // Seed file-mode API keys and identities before migration.
      const keysPath = join(home, "Auth", "api-keys.json");
      const idsPath = join(home, "Auth", "identities.json");
      const fileKeys = createIssuedApiKeyStore({ path: keysPath });
      const migratedKey = await Effect.runPromise(
        fileKeys.issue({ subjectId: "alice", orgId: "acme" })
      );
      const createdUser = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* IdentityStoreService;
          return yield* svc.getOrCreateFromLinkedIdentity({
            provider: "supabase",
            subject: "sb-cli-migrated",
            email: "alice@acme.test",
          });
        }).pipe(Effect.provide(identityStoreLayerForPath(idsPath)))
      );

      // Turn on Postgres mode, run `ontologiql state migrate --from-files` twice, and delete old JSON files.
      process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ??
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
      await resetStatePostgresPoolForTests();
      await truncateStateTableForTests();
      expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
      expect(await runStateMigrate({ fromFiles: true, home })).toBe(0);
      expect((await stat(keysPath)).mode & 0o777).toBe(0o444);
      expect((await stat(idsPath)).mode & 0o777).toBe(0o444);

      await rm(join(home, "Auth"), { recursive: true, force: true });

      // Migrated key works, new key works, revoked key is refused on the next request.
      const pgKeys = createIssuedApiKeyStore({ path: keysPath });
      const migratedClaims = await resolveAtrClaimsFromHeaders(
        { authorization: `Bearer ${migratedKey.secret}` },
        { mode: "apiKey", apiKeyClaimsResolver: pgKeys.asClaimsResolver() }
      );
      expect(migratedClaims.ok).toBe(true);

      const newKey = await Effect.runPromise(pgKeys.issue({ subjectId: "bob", orgId: "acme" }));
      const newClaims = await resolveAtrClaimsFromHeaders(
        { "x-api-key": newKey.secret },
        { mode: "apiKey", apiKeyClaimsResolver: pgKeys.asClaimsResolver() }
      );
      expect(newClaims.ok).toBe(true);

      await Effect.runPromise(pgKeys.revoke(newKey.record.id));
      const revokedClaims = await resolveAtrClaimsFromHeaders(
        { "x-api-key": newKey.secret },
        { mode: "apiKey", apiKeyClaimsResolver: pgKeys.asClaimsResolver() }
      );
      expect(revokedClaims.ok).toBe(false);

      // Sign-in still resolves the migrated identity with zero local files on disk.
      const signedIn = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* IdentityStoreService;
          return yield* svc.getOrCreateFromLinkedIdentity({
            provider: "supabase",
            subject: "sb-cli-migrated",
          });
        }).pipe(Effect.provide(identityStoreLayerForPath(idsPath)))
      );
      expect(signedIn.userId).toBe(createdUser.userId);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
