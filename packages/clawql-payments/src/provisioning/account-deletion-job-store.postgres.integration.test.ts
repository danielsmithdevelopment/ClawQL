/**
 * Account-deletion jobs against Postgres JSON state.
 * Skips unless CLAWQL_STATE_DATABASE_URL is set.
 */
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";

import {
  AccountDeletionJobStoreService,
  createAccountDeletionJobStoreLayer,
  emptyAccountDeletionStepsEffect,
  generateAccountDeletionJobIdEffect,
  type AccountDeletionJob,
} from "./account-deletion-job-store.js";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("account deletion jobs on Postgres", () => {
  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
  });

  async function withStore<T>(
    fn: (input: {
      home: string;
      path: string;
      layer: Layer.Layer<AccountDeletionJobStoreService>;
    }) => Promise<T>
  ): Promise<T> {
    const home = await mkdtemp(join(tmpdir(), "clawql-deletion-jobs-pg-"));
    const previousHome = process.env.CLAWQL_HOME;
    const previousUrl = process.env.CLAWQL_STATE_DATABASE_URL;
    const previousSystem = process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    if (!process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL) {
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    }
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    const path = join(home, "Auth", "account-deletion-jobs.json");
    try {
      return await fn({
        home,
        path,
        layer: createAccountDeletionJobStoreLayer({ path }),
      });
    } finally {
      if (previousHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = previousHome;
      if (previousUrl === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
      else process.env.CLAWQL_STATE_DATABASE_URL = previousUrl;
      if (previousSystem === undefined) delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
      else process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = previousSystem;
      await rm(home, { recursive: true, force: true });
    }
  }

  async function sampleJob(userId: string): Promise<AccountDeletionJob> {
    const now = new Date().toISOString();
    return {
      jobId: await Effect.runPromise(generateAccountDeletionJobIdEffect()),
      clawqlUserId: userId,
      status: "pending",
      orgIds: ["org_delete"],
      stripeCustomerIds: [],
      supabaseSubjects: [],
      steps: await Effect.runPromise(emptyAccountDeletionStepsEffect()),
      identityDeleted: false,
      wormWritten: false,
      createdAt: now,
      updatedAt: now,
    };
  }

  it("reads a saved job from Postgres after the old file is deleted", async () => {
    await withStore(async ({ path, layer }) => {
      const job = await sampleJob("usr_pg_delete");
      await Effect.runPromise(
        AccountDeletionJobStoreService.pipe(
          Effect.flatMap((store) => store.create(job)),
          Effect.provide(layer)
        )
      );
      await unlink(path).catch(() => undefined);
      const loaded = await Effect.runPromise(
        AccountDeletionJobStoreService.pipe(
          Effect.flatMap((store) => store.get(job.jobId)),
          Effect.provide(layer)
        )
      );
      expect(loaded?.clawqlUserId).toBe("usr_pg_delete");
    });
  });

  it("keeps both jobs when two creates run together", async () => {
    await withStore(async ({ layer }) => {
      const first = await sampleJob("usr_one");
      const second = await sampleJob("usr_two");
      await Promise.all([
        Effect.runPromise(
          AccountDeletionJobStoreService.pipe(
            Effect.flatMap((store) => store.create(first)),
            Effect.provide(layer)
          )
        ),
        Effect.runPromise(
          AccountDeletionJobStoreService.pipe(
            Effect.flatMap((store) => store.create(second)),
            Effect.provide(layer)
          )
        ),
      ]);
      const one = await Effect.runPromise(
        AccountDeletionJobStoreService.pipe(
          Effect.flatMap((store) => store.get(first.jobId)),
          Effect.provide(layer)
        )
      );
      const two = await Effect.runPromise(
        AccountDeletionJobStoreService.pipe(
          Effect.flatMap((store) => store.get(second.jobId)),
          Effect.provide(layer)
        )
      );
      expect(one?.jobId).toBe(first.jobId);
      expect(two?.jobId).toBe(second.jobId);
    });
  });
});
