import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { ManagedSession } from "@/lib/managed/session";

import { loadManagedUsageLimitsEffect, saveManagedUsageLimitsEffect } from "./usage-limits";

describe("managed usage limits", () => {
  it("persists and reloads Dashboard/usage-limits.json", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-usage-limits-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session: ManagedSession = {
      mode: "mock",
      userId: "tester",
      email: "tester@example.com",
      displayName: "Tester",
      role: "Org admin",
      initials: "TE",
      orgId: "org_limits_roundtrip",
      orgName: "Limits Org",
      planLabel: "Developer",
    };

    const saved = await Effect.runPromise(
      saveManagedUsageLimitsEffect({
        session,
        patch: {
          monthBudget: 4200,
          hardStop: true,
          teamBudgets: [{ team: "Ops", amount: 500 }],
        },
        env,
      })
    );
    expect(saved.ok).toBe(true);
    expect(saved.limits.monthBudget).toBe(4200);
    expect(saved.limits.hardStop).toBe(true);

    const loaded = await Effect.runPromise(
      loadManagedUsageLimitsEffect({
        orgId: session.orgId,
        env,
      })
    );
    expect(loaded?.monthBudget).toBe(4200);
    expect(loaded?.hardStop).toBe(true);
    expect(loaded?.teamBudgets).toEqual([{ team: "Ops", amount: 500 }]);
  });
});
