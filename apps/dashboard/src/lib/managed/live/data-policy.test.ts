import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  loadManagedDocumentDataPolicyEffect,
  saveManagedDocumentDataPolicyEffect,
} from "./data-policy";

describe("managed document data policy", () => {
  it("fails closed to local_only when the file is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-"));
    const policy = await Effect.runPromise(
      loadManagedDocumentDataPolicyEffect({
        orgId: "org_a",
        env: { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" },
      })
    );
    expect(policy.documents).toBe("local_only");
  });

  it("saves an admin choice under the org Dashboard path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-save-"));
    const env = { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" };
    const saved = await Effect.runPromise(
      saveManagedDocumentDataPolicyEffect({
        session: {
          orgId: "org_a",
          userId: "admin_1",
        } as never,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        env,
      })
    );
    expect(saved.documents).toBe("cloud_allowed");
    const loaded = await Effect.runPromise(
      loadManagedDocumentDataPolicyEffect({ orgId: "org_a", env })
    );
    expect(loaded.allowedProviders).toEqual(["anthropic"]);
    expect(loaded.changedBy).toBe("admin_1");
  });
});
