import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  readState,
  seedState,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  cancelPasskeyRecoveryEffect,
  completePasskeyRecoveryEffect,
  listPasskeyRecoveryEffect,
  requestPasskeyRecoveryEffect,
} from "./passkey-recovery";

async function seedHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await mkdtemp(join(tmpdir(), "pkr-"));
  const dash = join(home, "orgs", "org-recover", "Dashboard");
  await mkdir(dash, { recursive: true });
  await seedState(
    join(dash, "webauthn-credentials.json"),
    {
      credentials: [
        { subjectId: "user_recover", credentialId: "dead", canApprove: true },
        { subjectId: "user_other", credentialId: "keep", canApprove: true },
      ],
    },
    { CLAWQL_HOME: home }
  );
  return {
    home,
    env: {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_PASSKEY_RECOVERY_HOLD_MS: "50",
      CLAWQL_SUPPORT_RECOVERY_TOKEN: "support-recovery-test",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    },
  };
}

describe("passkey recovery hold", () => {
  it("cancel during the hold leaves credentials in place", async () => {
    const { env } = await seedHome();
    const requested = await Effect.runPromise(
      requestPasskeyRecoveryEffect({
        orgId: "org-recover",
        subjectId: "user_recover",
        subjectEmail: "recover@example.test",
        requestedBy: "recover@example.test",
        reason: "lost both approval keys",
        env,
        nowMs: 1_000,
      })
    );
    expect(requested.notices.length).toBeGreaterThan(0);
    const cancelled = await Effect.runPromise(
      cancelPasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        cancelledBy: "admin@example.test",
        env,
        nowMs: 1_010,
      })
    );
    expect(cancelled.status).toBe("cancelled");
    const store = await readState<{ credentials: Array<{ subjectId: string }> }>(
      join(env.CLAWQL_HOME!, "orgs", "org-recover", "Dashboard", "webauthn-credentials.json"),
      env
    );
    expect(store.credentials.some((row) => row.subjectId === "user_recover")).toBe(true);
  });

  it("clears only the subject after the hold, and refuses complete during the hold", async () => {
    const { env } = await seedHome();
    const requested = await Effect.runPromise(
      requestPasskeyRecoveryEffect({
        orgId: "org-recover",
        subjectId: "user_recover",
        subjectEmail: "recover@example.test",
        requestedBy: "recover@example.test",
        reason: "lost both approval keys",
        env,
        nowMs: 5_000,
      })
    );
    const early = await Effect.runPromiseExit(
      completePasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        supportToken: "support-recovery-test",
        env,
        nowMs: 5_010,
      })
    );
    expect(early._tag).toBe("Failure");
    const done = await Effect.runPromise(
      completePasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        supportToken: "support-recovery-test",
        env,
        nowMs: 5_100,
      })
    );
    expect(done.removed).toBe(1);
    expect(done.request.status).toBe("completed");
    const store = await readState<{ credentials: Array<{ subjectId: string }> }>(
      join(env.CLAWQL_HOME!, "orgs", "org-recover", "Dashboard", "webauthn-credentials.json"),
      env
    );
    expect(store.credentials.map((row) => row.subjectId)).toEqual(["user_other"]);
  });

  it("resumes cleanly from 'completing' after a crash before old passkeys were removed", async () => {
    const { env } = await seedHome();
    const credsPath = join(
      env.CLAWQL_HOME!,
      "orgs",
      "org-recover",
      "Dashboard",
      "webauthn-credentials.json"
    );
    const requested = await Effect.runPromise(
      requestPasskeyRecoveryEffect({
        orgId: "org-recover",
        subjectId: "user_recover",
        subjectEmail: "recover@example.test",
        requestedBy: "recover@example.test",
        reason: "lost both approval keys",
        env,
        nowMs: 10_000,
      })
    );

    // Simulate a process crash right after persisting "completing" and before removing old passkeys.
    const crashed = await Effect.runPromiseExit(
      completePasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        supportToken: "support-recovery-test",
        env,
        nowMs: 10_100,
        beforeClearCredentialsForTests: () => {
          throw new Error("simulated crash before clearing old passkeys");
        },
      })
    );
    expect(crashed._tag).toBe("Failure");

    // Request is persisted in "completing" (never "completed"), and old passkeys are still present.
    const midFlight = await Effect.runPromise(
      listPasskeyRecoveryEffect({ orgId: "org-recover", env })
    );
    expect(midFlight.find((r) => r.id === requested.id)?.status).toBe("completing");
    expect(midFlight.find((r) => r.id === requested.id)?.completedAt).toBeUndefined();
    const beforeRetry = await readState<{
      credentials: Array<{ subjectId: string }>;
    }>(credsPath, env);
    expect(beforeRetry.credentials.some((row) => row.subjectId === "user_recover")).toBe(true);

    // Cannot cancel once completion has entered "completing".
    const cancelAttempt = await Effect.runPromiseExit(
      cancelPasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        cancelledBy: "admin@example.test",
        env,
        nowMs: 10_105,
      })
    );
    expect(cancelAttempt._tag).toBe("Failure");

    // Retry resumes from "completing", removes old passkeys, and reaches "completed".
    const resumed = await Effect.runPromise(
      completePasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        supportToken: "support-recovery-test",
        env,
        nowMs: 10_200,
      })
    );
    expect(resumed.removed).toBe(1);
    expect(resumed.request.status).toBe("completed");
    expect(resumed.request.completedAt).toBeTruthy();

    const afterRetry = await readState<{
      credentials: Array<{ subjectId: string }>;
    }>(credsPath, env);
    expect(afterRetry.credentials.map((row) => row.subjectId)).toEqual(["user_other"]);

    // Subsequent completion attempt after "completed" is refused.
    const duplicate = await Effect.runPromiseExit(
      completePasskeyRecoveryEffect({
        orgId: "org-recover",
        requestId: requested.id,
        supportToken: "support-recovery-test",
        env,
        nowMs: 10_300,
      })
    );
    expect(duplicate._tag).toBe("Failure");
  });
});
