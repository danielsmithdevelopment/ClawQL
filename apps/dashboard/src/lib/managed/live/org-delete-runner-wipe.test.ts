/**
 * T35 step 4 — online runner immediate org.purge_local wipe AND offline runner
 * reported in offlineComputersNotifiedOnReconnect + wiped on next reconnect.
 */
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { ProvisionOrgService, resetOrgCreditsForTests } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, describe, expect, it } from "vitest";

import {
  authenticatePendingOrgWipeTokenEffect,
  scheduleOrgPurgeForRunnersEffect,
  waitForRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  revokeAllRunnersForOrgEffect,
} from "@/lib/managed/live/runners";

const tempDirs: string[] = [];

afterEach(async () => {
  resetOrgCreditsForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("connected-computer org.purge_local scheduling & reconnect delivery (T35 step 4)", () => {
  it("notifies online computers immediately, reports offline computers to admin, delivers org.purge_local on reconnect, clears pending wipe on ack, and refuses further sessions", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-org-wipe-runners-"));
    tempDirs.push(home);
    const orgId = "org_wipe_computers";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONSOLE_ORIGIN: "https://console.ontologiql.example",
    };

    await runPaymentsEffect(
      Effect.gen(function* () {
        const svc = yield* ProvisionOrgService;
        yield* svc.provisionOrg({
          orgName: "Wipe Computers Co",
          orgId,
          ownerEmail: "admin@wipe.example",
          planId: "internal",
          createdVia: "self_serve",
          billingMode: "credits_only",
          ownerMemberTenantId: "usr_admin",
          clawqlUserId: "usr_admin",
        });
      }),
      env
    );

    const now = new Date("2026-12-27T12:00:00.000Z");
    const offlineAt = new Date(now.getTime() - 10 * 60_000); // 10 min ago -> offline (>45s window)

    // Pair online runner (seen right now) and offline runner (seen 10 minutes ago).
    const onlinePair = await Effect.runPromise(
      issuePairingCodeEffect({ orgId, ownerUserId: "usr_admin", env, now })
    );
    const onlineRunner = await Effect.runPromise(
      consumePairingCodeEffect({
        code: onlinePair.code,
        label: "Online Mac Studio",
        platform: "darwin",
        runnerVersion: "8.0.0",
        env,
        now,
      })
    );

    const offlinePair = await Effect.runPromise(
      issuePairingCodeEffect({ orgId, ownerUserId: "usr_admin", env, now: offlineAt })
    );
    const offlineRunner = await Effect.runPromise(
      consumePairingCodeEffect({
        code: offlinePair.code,
        label: "Offline Laptop",
        platform: "darwin",
        runnerVersion: "8.0.0",
        env,
        now: offlineAt,
      })
    );

    // Schedule org.purge_local BEFORE revoking all runners (exact org-delete sequence).
    const scheduled = await Effect.runPromise(
      scheduleOrgPurgeForRunnersEffect({ orgId, env, now })
    );
    expect(scheduled.onlineComputersNotified).toEqual([
      { runnerId: onlineRunner.runnerId, label: "Online Mac Studio" },
    ]);
    expect(scheduled.offlineComputersNotifiedOnReconnect).toEqual([
      { runnerId: offlineRunner.runnerId, label: "Offline Laptop" },
    ]);

    // Revoke all runners and delete org home (simulating completed org deletion).
    await Effect.runPromise(revokeAllRunnersForOrgEffect({ orgId, env, now }));
    await rm(join(home, "orgs", orgId), { recursive: true, force: true });

    // Online computer polling immediately receives `org.purge_local`.
    const onlineCommands = await Effect.runPromise(
      waitForRunnerCommandsEffect({
        token: onlineRunner.token,
        ack: null,
        env,
        waitMs: 50,
      })
    );
    expect(onlineCommands).toHaveLength(1);
    expect(onlineCommands[0]?.envelope.event).toEqual({
      type: "org.purge_local",
      orgId,
      reason: "Organization deleted.",
    });

    // Offline computer reconnects later -> authenticates pending wipe & gets `org.purge_local`.
    const pendingHello = await Effect.runPromise(
      authenticatePendingOrgWipeTokenEffect({ token: offlineRunner.token, env })
    );
    expect(pendingHello?.runnerId).toBe(offlineRunner.runnerId);

    const offlineCommands = await Effect.runPromise(
      waitForRunnerCommandsEffect({
        token: offlineRunner.token,
        ack: 0,
        env,
        waitMs: 50,
      })
    );
    expect(offlineCommands).toHaveLength(1);
    expect(offlineCommands[0]?.envelope.event.type).toBe("org.purge_local");

    // Offline computer acknowledges `seq=1` -> pending wipe record is deleted and server returns 401!
    const ackExit = await Effect.runPromiseExit(
      waitForRunnerCommandsEffect({
        token: offlineRunner.token,
        ack: offlineCommands[0]!.seq,
        env,
        waitMs: 50,
      })
    );
    expect(ackExit._tag).toBe("Failure");
    await expect(
      access(join(home, "Dashboard", "runner-pending-org-wipe", `${offlineRunner.runnerId}.json`))
    ).rejects.toThrow();

    // Any further reconnect attempt is refused (no pending wipe left, runner revoked).
    expect(
      await Effect.runPromise(
        authenticatePendingOrgWipeTokenEffect({ token: offlineRunner.token, env })
      )
    ).toBeNull();
  });
});
