import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  breakAuditLog,
  damageState,
  readAuditLogText,
  readStateText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  loadManagedDocumentDataPolicyBundleEffect,
  loadManagedDocumentDataPolicyEffect,
  saveManagedDocumentDataPolicyEffect,
} from "./data-policy";

describe("managed document data policy", () => {
  it("treats a missing policy file as not chosen in the console bundle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-bundle-missing-"));
    const bundle = await Effect.runPromise(
      loadManagedDocumentDataPolicyBundleEffect({
        orgId: "org_a",
        env: { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" },
      })
    );
    expect(bundle.needsAdminChoice).toBe(true);
    expect(bundle.policy.documents).toBe("not_chosen");
    expect(bundle.policyLoadFailed).not.toBe(true);
  });

  it("marks policyLoadFailed when the stored JSON is corrupt", async () => {
    const { mkdir } = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-bundle-bad-"));
    const policyPath = join(dir, "orgs", "org_a", "Dashboard", "data-policy.json");
    await mkdir(join(dir, "orgs", "org_a", "Dashboard"), { recursive: true });
    await damageState(
      policyPath,
      { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" },
      "{not-json"
    );
    const bundle = await Effect.runPromise(
      loadManagedDocumentDataPolicyBundleEffect({
        orgId: "org_a",
        env: { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" },
      })
    );
    expect(bundle.policyLoadFailed).toBe(true);
    expect(bundle.policy.documents).toBe("not_chosen");
  });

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

  it("rejects unknown in allowedProviders and does not write the policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-unknown-"));
    const env = { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" };
    await expect(
      Effect.runPromise(
        saveManagedDocumentDataPolicyEffect({
          session: { orgId: "org_a", userId: "admin_1" } as never,
          documents: "cloud_allowed",
          allowedProviders: ["unknown"],
          env,
        })
      )
    ).rejects.toThrow(/unknown/);
    const loaded = await Effect.runPromise(
      loadManagedDocumentDataPolicyEffect({ orgId: "org_a", env })
    );
    expect(loaded.documents).toBe("local_only");
  });

  it("writes the audit record before the policy file changes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-audit-"));
    const env = { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" };
    await Effect.runPromise(
      saveManagedDocumentDataPolicyEffect({
        session: { orgId: "org_a", userId: "admin_1" } as never,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        env,
      })
    );
    const audit = await readAuditLogText({
      path: join(dir, "orgs", "org_a", "Dashboard", "audit-chain.jsonl"),
      orgId: "org_a",
      env,
    });
    expect(audit).toContain("data_policy.update");
    const policy = await readStateText(
      join(dir, "orgs", "org_a", "Dashboard", "data-policy.json"),
      { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" }
    );
    expect(policy).toContain("cloud_allowed");
  });

  it("does not save the policy when the durable audit record fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-data-policy-audit-fail-"));
    const env = { CLAWQL_HOME: dir, CLAWQL_MANAGED_ORG_ID: "org_a" };
    await breakAuditLog({
      path: join(dir, "orgs", "org_a", "Dashboard", "audit-chain.jsonl"),
      orgId: "org_a",
      env,
    });
    await expect(
      Effect.runPromise(
        saveManagedDocumentDataPolicyEffect({
          session: { orgId: "org_a", userId: "admin_1" } as never,
          documents: "cloud_allowed",
          allowedProviders: ["anthropic"],
          env,
        })
      )
    ).rejects.toThrow();
    const loaded = await Effect.runPromise(
      loadManagedDocumentDataPolicyEffect({ orgId: "org_a", env })
    );
    expect(loaded.documents).toBe("local_only");
  });
});
