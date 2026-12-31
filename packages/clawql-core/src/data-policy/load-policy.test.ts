import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { damageState, seedState } from "../../../../scripts/testing/postgres-state/state-store.mjs";

import { loadDocumentDataPolicyEffect } from "./load-policy.js";

describe("loadDocumentDataPolicyEffect", () => {
  it("treats a missing file as local_only", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-policy-missing-"));
    const policy = await Effect.runPromise(
      loadDocumentDataPolicyEffect({
        orgId: "org-a",
        env: { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    );
    expect(policy.documents).toBe("local_only");
  });

  it("treats a broken file as local_only", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-policy-broken-"));
    const dir = join(home, "orgs", "org-a", "Dashboard");
    await mkdir(dir, { recursive: true });
    await damageState(join(dir, "data-policy.json"), { CLAWQL_HOME: home }, "{not-json");
    const policy = await Effect.runPromise(
      loadDocumentDataPolicyEffect({
        orgId: "org-a",
        env: { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      })
    );
    expect(policy.documents).toBe("local_only");
  });

  it("keeps two orgs on opposite settings", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-policy-two-orgs-"));
    for (const [org, documents] of [
      ["org-a", "cloud_allowed"],
      ["org-b", "local_only"],
    ] as const) {
      const dir = join(home, "orgs", org, "Dashboard");
      await mkdir(dir, { recursive: true });
      await seedState(
        join(dir, "data-policy.json"),
        {
          version: 1,
          documents,
          allowedProviders: documents === "cloud_allowed" ? ["openai"] : [],
          changedBy: "admin",
          changedAt: "2026-12-24T00:00:00.000Z",
        },
        { CLAWQL_HOME: home }
      );
    }
    const env = { CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const a = await Effect.runPromise(loadDocumentDataPolicyEffect({ orgId: "org-a", env }));
    const b = await Effect.runPromise(loadDocumentDataPolicyEffect({ orgId: "org-b", env }));
    expect(a.documents).toBe("cloud_allowed");
    expect(a.allowedProviders).toEqual(["openai"]);
    expect(b.documents).toBe("local_only");
  });
});
