import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  acquireStatePostgresTestLock,
  readJsonObjectFile,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { addOrgMember, createOrg, deleteOrg, resetOrgCreditsForTests } from "clawql-payments";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

import {
  authenticateRunnerTokenEffect,
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  listRunnersEffect,
  revokeRunnerEffect,
} from "./runners";

const dbUrl = stateDatabaseUrl();

describe.skipIf(!dbUrl)("T07 pairing against Postgres state", () => {
  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  async function withPostgresHome(fn: () => Promise<void>): Promise<void> {
    const home = await mkdtemp(join(tmpdir(), "clawql-t07-pg-"));
    const previous = {
      home: process.env.CLAWQL_HOME,
      multi: process.env.CLAWQL_MANAGED_MULTI_TENANT,
      origin: process.env.CLAWQL_CONSOLE_ORIGIN,
      db: process.env.CLAWQL_STATE_DATABASE_URL,
      system: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL,
      credits: process.env.CLAWQL_CREDITS_ENABLED,
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONSOLE_ORIGIN = "https://cloud.ontologiql.com";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
    if (!process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL) {
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
    }
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    await resetOrgCreditsForTests(process.env);
    try {
      await fn();
    } finally {
      await resetStatePostgresPoolForTests();
      if (previous.home === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = previous.home;
      if (previous.multi === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = previous.multi;
      if (previous.origin === undefined) delete process.env.CLAWQL_CONSOLE_ORIGIN;
      else process.env.CLAWQL_CONSOLE_ORIGIN = previous.origin;
      if (previous.db === undefined) delete process.env.CLAWQL_STATE_DATABASE_URL;
      else process.env.CLAWQL_STATE_DATABASE_URL = previous.db;
      if (previous.system === undefined) delete process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
      else process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL = previous.system;
      if (previous.credits === undefined) delete process.env.CLAWQL_CREDITS_ENABLED;
      else process.env.CLAWQL_CREDITS_ENABLED = previous.credits;
      await rm(home, { recursive: true, force: true });
    }
  }

  async function provisionPgMember(orgId: string, userId: string): Promise<void> {
    await createOrg({
      orgId,
      billingAdminTenantId: "admin-pg",
      billingAdminEmail: "admin@pg.test",
      planId: "internal",
    });
    await addOrgMember({
      orgId,
      actorTenantId: "admin-pg",
      memberTenantId: userId,
      email: `${userId}@pg.test`,
      allocationRoleId: "employee",
      orgRole: "member",
      bypassSeatCheck: true,
    });
  }

  async function runnersStorePath(orgId: string): Promise<string> {
    return Effect.runPromise(
      resolveManagedStorePathEffect({
        orgId,
        segments: ["Dashboard", "runners.json"],
      })
    );
  }

  it("returns a usable token to exactly one of two simultaneous pairing attempts", async () => {
    await withPostgresHome(async () => {
      await provisionPgMember("org_pg_race", "user-a");
      for (let round = 0; round < 12; round++) {
        const issued = await Effect.runPromise(
          issuePairingCodeEffect({ orgId: "org_pg_race", ownerUserId: "user-a" })
        );
        const attempts = await Promise.all([
          Effect.runPromiseExit(
            consumePairingCodeEffect({
              code: issued.code,
              label: "one",
              platform: "linux",
              runnerVersion: "0.1.0",
            })
          ),
          Effect.runPromiseExit(
            consumePairingCodeEffect({
              code: issued.code,
              label: "two",
              platform: "linux",
              runnerVersion: "0.1.0",
            })
          ),
        ]);
        const wins = attempts.filter((row) => row._tag === "Success");
        expect(wins).toHaveLength(1);
        const win = wins[0];
        if (win?._tag !== "Success") throw new Error("expected one pairing winner");
        const authed = await Effect.runPromise(
          authenticateRunnerTokenEffect({ token: win.value.token, touch: false })
        );
        expect(authed.runner.id).toBe(win.value.runnerId);
        const listed = await Effect.runPromise(listRunnersEffect({ orgId: "org_pg_race" }));
        expect(listed).toHaveLength(round + 1);
      }
    });
  });

  it("refuses a token after the computer is disconnected", async () => {
    await withPostgresHome(async () => {
      await provisionPgMember("org_pg_revoke", "user-a");
      const issued = await Effect.runPromise(
        issuePairingCodeEffect({ orgId: "org_pg_revoke", ownerUserId: "user-a" })
      );
      const paired = await Effect.runPromise(
        consumePairingCodeEffect({
          code: issued.code,
          label: "box",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      );
      await Promise.all([
        Effect.runPromise(
          revokeRunnerEffect({
            orgId: "org_pg_revoke",
            runnerId: paired.runnerId,
            actorUserId: "user-a",
            actorIsAdmin: false,
          })
        ),
        Effect.runPromiseExit(authenticateRunnerTokenEffect({ token: paired.token, touch: true })),
      ]);
      const refused = await Effect.runPromiseExit(
        authenticateRunnerTokenEffect({ token: paired.token, touch: false })
      );
      expect(refused._tag).toBe("Failure");
    });
  });

  it("made-up org and deleted org create no Postgres row", async () => {
    await withPostgresHome(async () => {
      const madeUp = "org_pg_missing";
      const madeUpPart = Buffer.from(madeUp, "utf8").toString("base64url");
      const madeUpPair = await Effect.runPromiseExit(
        consumePairingCodeEffect({
          code: `clpair_${madeUpPart}.${"a".repeat(43)}`,
          label: "box",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      );
      expect(madeUpPair._tag).toBe("Failure");
      const madeUpPath = await runnersStorePath(madeUp);
      expect(await readJsonObjectFile(madeUpPath)).toBeNull();
      try {
        await access(madeUpPath);
        throw new Error("made-up org wrote a runners.json file");
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }

      await provisionPgMember("org_pg_gone", "user-a");
      const issued = await Effect.runPromise(
        issuePairingCodeEffect({ orgId: "org_pg_gone", ownerUserId: "user-a" })
      );
      const paired = await Effect.runPromise(
        consumePairingCodeEffect({
          code: issued.code,
          label: "gone box",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      );
      const unused = await Effect.runPromise(
        issuePairingCodeEffect({ orgId: "org_pg_gone", ownerUserId: "user-a" })
      );
      const gonePath = await runnersStorePath("org_pg_gone");
      expect(await readJsonObjectFile(gonePath)).not.toBeNull();
      await deleteOrg("org_pg_gone", process.env);
      await truncateStateTableForTests();
      const deletedPair = await Effect.runPromiseExit(
        consumePairingCodeEffect({
          code: unused.code,
          label: "recreate",
          platform: "linux",
          runnerVersion: "0.1.0",
        })
      );
      const deletedAuth = await Effect.runPromiseExit(
        authenticateRunnerTokenEffect({ token: paired.token, touch: true })
      );
      expect(deletedPair._tag).toBe("Failure");
      expect(deletedAuth._tag).toBe("Failure");
      expect(await readJsonObjectFile(gonePath)).toBeNull();
      try {
        await access(dirname(gonePath));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
    });
  });
});
