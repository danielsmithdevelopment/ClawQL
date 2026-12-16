import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  cancelPasskeyRecoveryEffect,
  completePasskeyRecoveryEffect,
  requestPasskeyRecoveryEffect,
} from "./passkey-recovery";

async function seedHome(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await mkdtemp(join(tmpdir(), "pkr-"));
  const dash = join(home, "orgs", "org-recover", "Dashboard");
  await mkdir(dash, { recursive: true });
  await writeFile(
    join(dash, "webauthn-credentials.json"),
    JSON.stringify({
      credentials: [
        { subjectId: "user_recover", credentialId: "dead", canApprove: true },
        { subjectId: "user_other", credentialId: "keep", canApprove: true },
      ],
    })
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
    const store = JSON.parse(
      await readFile(
        join(env.CLAWQL_HOME!, "orgs", "org-recover", "Dashboard", "webauthn-credentials.json"),
        "utf8"
      )
    ) as { credentials: Array<{ subjectId: string }> };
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
    const store = JSON.parse(
      await readFile(
        join(env.CLAWQL_HOME!, "orgs", "org-recover", "Dashboard", "webauthn-credentials.json"),
        "utf8"
      )
    ) as { credentials: Array<{ subjectId: string }> };
    expect(store.credentials.map((row) => row.subjectId)).toEqual(["user_other"]);
  });
});
