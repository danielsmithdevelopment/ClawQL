/**
 * A paired computer checks in on every call. When the runner store cannot be written at that
 * moment, the console must answer 503 so the computer tries again, not 500.
 */
import { chmod } from "node:fs/promises";
import { dirname } from "node:path";

import { stateDatabaseUrl } from "clawql-core";
import { resetOrgCreditsForTests } from "clawql-payments";
import { resetPaymentsEffectRuntimeForTests } from "clawql-payments/plugin";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { breakStateWrites } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { POST as postRunnerHello } from "@/app/api/runner/v1/hello/route";
import { firstEffectFailureError } from "@/lib/effect-exit-message";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

import {
  authenticateRunnerTokenEffect,
  consumePairingCodeEffect,
  issuePairingCodeEffect,
  RunnerStoreError,
} from "./runners";

const ORG = "org_touch_outage";

describe("runner check-in when the runner store cannot be written", () => {
  let stub: SupabaseStub;
  let storeDir = "";
  let repairRow: (() => Promise<void>) | undefined;
  const previousEnv = { ...process.env };

  beforeEach(async () => {
    stub = await startSupabaseStub();
    applyManagedEnv({
      home: await makeClawqlHome("clawql-touch-outage-"),
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_CREDITS_ENABLED: "1",
      },
    });
    resetPaymentsEffectRuntimeForTests();
    await resetOrgCreditsForTests(process.env);
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({ orgId: ORG, userId: "user-a", email: "a@example.test" });
  });

  afterEach(async () => {
    if (storeDir) await chmod(storeDir, 0o700).catch(() => undefined);
    storeDir = "";
    await repairRow?.();
    repairRow = undefined;
    resetPaymentsEffectRuntimeForTests();
    await stub.close();
    process.env = { ...previousEnv };
  });

  async function pairedToken(): Promise<string> {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: "user-a" })
    );
    const paired = await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      })
    );
    return paired.token;
  }

  /** Reads still work. Writes are refused: to a new file in this folder, or to the row. */
  async function makeStoreReadOnly(): Promise<void> {
    const storePath = await Effect.runPromise(
      resolveManagedStorePathEffect({ orgId: ORG, segments: ["Dashboard", "runners.json"] })
    );
    if (stateDatabaseUrl()) {
      repairRow = await breakStateWrites(storePath);
      return;
    }
    storeDir = dirname(storePath);
    await chmod(storeDir, 0o500);
  }

  const checkIn = async (token: string) => {
    const exit = await Effect.runPromiseExit(authenticateRunnerTokenEffect({ token }));
    if (!Exit.isFailure(exit)) return "ok";
    const failure = firstEffectFailureError(exit.cause);
    return failure instanceof RunnerStoreError ? failure.reason : "no typed failure";
  };

  it("reports the outage as a store failure, not a crash", async () => {
    const token = await pairedToken();
    expect(await checkIn(token)).toBe("ok");
    await makeStoreReadOnly();
    expect(await checkIn(token)).toBe("unavailable");
  });

  it("answers the computer with 503 while the store is read-only", async () => {
    const token = await pairedToken();
    const hello = () =>
      postRunnerHello(
        new Request("http://127.0.0.1:3040/api/runner/v1/hello", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            capabilities: {
              agents: [],
              projects: [],
              sandbox: "none",
              runnerVersion: "0.1.0",
              protocolVersion: 1,
            },
          }),
        })
      );
    expect((await hello()).status).toBe(200);
    await makeStoreReadOnly();
    expect((await hello()).status).toBe(503);
    if (repairRow) await repairRow();
    else await chmod(storeDir, 0o700);
    expect((await hello()).status).toBe(200);
  });
});
