import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { ManagedSession } from "@/lib/managed/session";

import {
  loadManagedUsageLimitsEffect,
  resolveUsageLimitsPathEffect,
  saveManagedUsageLimitsEffect,
} from "./usage-limits";

function testSession(orgId: string): ManagedSession {
  return {
    mode: "mock",
    userId: "tester",
    email: "tester@example.com",
    displayName: "Tester",
    role: "Org admin",
    initials: "TE",
    orgId,
    orgName: "Limits Org",
    planLabel: "Developer",
  };
}

describe("managed usage limits", () => {
  it("persists and reloads Dashboard/usage-limits.json (monthly budget only)", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-usage-limits-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_limits_roundtrip");

    const saved = await Effect.runPromise(
      saveManagedUsageLimitsEffect({
        session,
        patch: {
          monthBudget: 4200,
        },
        env,
      })
    );
    expect(saved.ok).toBe(true);
    expect(saved.limits.monthBudget).toBe(4200);
    expect(saved.limits).not.toHaveProperty("hardStop");
    expect(saved.limits).not.toHaveProperty("teamBudgets");

    const path = await Effect.runPromise(
      resolveUsageLimitsPathEffect({ orgId: session.orgId, env })
    );
    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(raw.monthBudget).toBe(4200);
    expect(raw).not.toHaveProperty("hardStop");
    expect(raw).not.toHaveProperty("teamBudgets");

    const loaded = await Effect.runPromise(
      loadManagedUsageLimitsEffect({
        orgId: session.orgId,
        env,
      })
    );
    expect(loaded?.monthBudget).toBe(4200);
  });

  it("fails closed on corrupt usage-limits.json for load and save", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-usage-limits-corrupt-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_limits_corrupt");
    const path = await Effect.runPromise(
      resolveUsageLimitsPathEffect({ orgId: session.orgId, env })
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{not-json\n", "utf8");
    chmodSync(path, 0o600);

    await expect(
      Effect.runPromise(loadManagedUsageLimitsEffect({ orgId: session.orgId, env }))
    ).rejects.toThrow(/corrupt JSON|Unexpected|JSON/i);

    await expect(
      Effect.runPromise(
        saveManagedUsageLimitsEffect({
          session,
          patch: { monthBudget: 100 },
          env,
        })
      )
    ).rejects.toThrow(/corrupt JSON|Unexpected|JSON/i);

    // Must not overwrite the corrupt file as if it were empty.
    expect(readFileSync(path, "utf8")).toBe("{not-json\n");
  });

  it("fails closed on unsupported version instead of treating as empty", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-usage-limits-ver-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_limits_ver");
    const path = await Effect.runPromise(
      resolveUsageLimitsPathEffect({ orgId: session.orgId, env })
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify({ version: 99, monthBudget: 1, updatedAt: "2020-01-01T00:00:00.000Z" }, null, 2)}\n`,
      "utf8"
    );

    await expect(
      Effect.runPromise(loadManagedUsageLimitsEffect({ orgId: session.orgId, env }))
    ).rejects.toThrow(/unsupported version/i);

    await expect(
      Effect.runPromise(
        saveManagedUsageLimitsEffect({
          session,
          patch: { monthBudget: 200 },
          env,
        })
      )
    ).rejects.toThrow(/unsupported version/i);

    const still = JSON.parse(readFileSync(path, "utf8")) as { version: number };
    expect(still.version).toBe(99);
  });

  it("ignores legacy hardStop/teamBudgets fields on read without claiming them live", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-usage-limits-legacy-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const session = testSession("org_limits_legacy");
    const path = await Effect.runPromise(
      resolveUsageLimitsPathEffect({ orgId: session.orgId, env })
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          version: 1,
          monthBudget: 900,
          hardStop: true,
          teamBudgets: [{ team: "Ops", amount: 50 }],
          updatedAt: "2020-01-01T00:00:00.000Z",
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    const loaded = await Effect.runPromise(
      loadManagedUsageLimitsEffect({ orgId: session.orgId, env })
    );
    expect(loaded?.monthBudget).toBe(900);
    expect(loaded).not.toHaveProperty("hardStop");
    expect(loaded).not.toHaveProperty("teamBudgets");

    await Effect.runPromise(
      saveManagedUsageLimitsEffect({
        session,
        patch: { monthBudget: 950 },
        env,
      })
    );
    const rewritten = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(rewritten.monthBudget).toBe(950);
    expect(rewritten).not.toHaveProperty("hardStop");
    expect(rewritten).not.toHaveProperty("teamBudgets");
  });
});
