import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetOrgCreditsForTests } from "clawql-payments";
import { resetPaymentsEffectRuntimeForTests } from "clawql-payments/plugin";

import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const outage = vi.hoisted(() => ({ failOnLookup: 0, lookups: 0 }));

vi.mock("@/lib/managed/org-actor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/managed/org-actor")>();
  return {
    ...actual,
    resolveOrgMemberAliasesEffect: (
      ...args: Parameters<typeof actual.resolveOrgMemberAliasesEffect>
    ) =>
      Effect.suspend(() => {
        outage.lookups += 1;
        return outage.lookups === outage.failOnLookup
          ? Effect.fail(new actual.IdentityAliasLookupError({ message: "identity store down" }))
          : actual.resolveOrgMemberAliasesEffect(...args);
      }),
  };
});

import { consumePairingCodeEffect, issuePairingCodeEffect, listRunnersEffect } from "./runners";

const ORG = "org_pairing_outage";

describe("pairing when the identity store fails after the code is used", () => {
  let stub: SupabaseStub;
  const previousEnv = { ...process.env };

  beforeEach(async () => {
    stub = await startSupabaseStub();
    applyManagedEnv({
      home: await makeClawqlHome("clawql-pairing-outage-"),
      stub,
      extra: { CLAWQL_CREDITS_ENABLED: "1", CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com" },
    });
    resetPaymentsEffectRuntimeForTests();
    await resetOrgCreditsForTests(process.env);
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({ orgId: ORG, userId: "user-a", email: "a@example.test" });
  });

  afterEach(async () => {
    resetPaymentsEffectRuntimeForTests();
    await stub.close();
    process.env = { ...previousEnv };
  });

  it("leaves no computer behind and lets the same code be retried", async () => {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: "user-a" })
    );
    const pair = () =>
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "0.1.0",
      });

    // Lookup 1 is before the code is used, lookup 2 is after.
    outage.lookups = 0;
    outage.failOnLookup = 2;
    const failed = await Effect.runPromise(pair().pipe(Effect.flip));
    expect(failed.reason).toBe("unavailable");
    expect(await Effect.runPromise(listRunnersEffect({ orgId: ORG }))).toEqual([]);

    const paired = await Effect.runPromise(pair());
    const runners = await Effect.runPromise(listRunnersEffect({ orgId: ORG }));
    expect(runners.map((row) => row.id)).toEqual([paired.runnerId]);
  });
});
