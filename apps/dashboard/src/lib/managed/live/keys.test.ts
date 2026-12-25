import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  issueManagedKeyEffect,
  listManagedKeysEffect,
  mapIssuedKeyToUi,
  revokeManagedKeyEffect,
  setManagedKeyAiProviderEffect,
} from "./keys";

describe("managed keys live layer", () => {
  it("maps issued records into UI rows", () => {
    expect(
      mapIssuedKeyToUi({
        id: "key_1",
        label: "billing-sync",
        teamId: "Operations",
        scope: ["execute", "search", "memory"],
        expiresAt: "2027-01-03T00:00:00.000Z",
      })
    ).toMatchObject({
      id: "key_1",
      name: "billing-sync",
      keyGroup: "Operations",
      canUse: "Tools, Memory",
    });
  });

  it("issues and lists keys against a temp store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-keys-"));
    const env = {
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_HOME: dir,
      CLAWQL_MANAGED_ORG_ID: "org_test",
    };

    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "ci-bot",
        subjectId: "user_ci",
        scope: ["execute", "search"],
        env,
      })
    );
    expect(issued.secret.length).toBeGreaterThan(10);
    expect(issued.key.name).toBe("ci-bot");
    expect(issued.source).toBe("live");

    const listed = await Effect.runPromise(listManagedKeysEffect({ orgId: "org_test", env }));
    expect(listed.source).toBe("live");
    expect(listed.keys.some((k) => k.id === issued.key.id)).toBe(true);
  });

  it("refuses issue when source is fixture", async () => {
    const exit = await Effect.runPromiseExit(
      issueManagedKeyEffect({
        name: "blocked",
        subjectId: "user_ci",
        env: { CLAWQL_MANAGED_DATA_SOURCE: "fixture" },
      })
    );
    expect(exit._tag).toBe("Failure");
  });

  it("refuses cross-org revoke (IDOR) on a shared single-tenant store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-keys-idor-"));
    // No CLAWQL_MANAGED_ORG_ID → flat home; org field still guards revoke.
    const env = {
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_HOME: dir,
    };
    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "victim-key",
        subjectId: "user_victim",
        orgId: "org_acme",
        env,
      })
    );
    const cross = await Effect.runPromise(
      revokeManagedKeyEffect({
        keyId: issued.key.id,
        orgId: "org_attacker",
        env,
      }).pipe(Effect.flip)
    );
    expect(cross.reason).toBe("org_mismatch");
    const same = await Effect.runPromise(
      revokeManagedKeyEffect({
        keyId: issued.key.id,
        orgId: "org_acme",
        env,
      })
    );
    expect(same.ok).toBe(true);
  });

  it("partitions keys by org so org B cannot list org A (CC1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-keys-mt-"));
    const env = {
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_HOME: dir,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "acme-bot",
        subjectId: "user_a",
        orgId: "org_a",
        env,
      })
    );
    const listedA = await Effect.runPromise(listManagedKeysEffect({ orgId: "org_a", env }));
    expect(listedA.keys.some((k) => k.id === issued.key.id)).toBe(true);
    const listedB = await Effect.runPromise(listManagedKeysEffect({ orgId: "org_b", env }));
    expect(listedB.keys.some((k) => k.id === issued.key.id)).toBe(false);
  });

  it("writes the aiProvider audit record before the key changes", async () => {
    const { readFile } = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-keys-audit-"));
    const env = {
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_HOME: dir,
      CLAWQL_MANAGED_ORG_ID: "org_test",
    };
    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "provider-bot",
        subjectId: "user_ci",
        scope: ["execute"],
        env,
      })
    );
    const updated = await Effect.runPromise(
      setManagedKeyAiProviderEffect({
        keyId: issued.key.id,
        orgId: "org_test",
        aiProvider: "anthropic",
        actor: "admin_1",
        env,
      })
    );
    expect(updated.aiProvider).toBe("anthropic");
    const audit = await readFile(
      join(dir, "orgs", "org_test", "Dashboard", "audit-chain.jsonl"),
      "utf8"
    );
    expect(audit).toContain("api_key.ai_provider");
  });

  it("does not change aiProvider when the durable audit record fails", async () => {
    const { mkdir, readFile, rm } = await import("node:fs/promises");
    const dir = mkdtempSync(join(tmpdir(), "clawql-managed-keys-audit-fail-"));
    const env = {
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_HOME: dir,
      CLAWQL_MANAGED_ORG_ID: "org_test",
    };
    const issued = await Effect.runPromise(
      issueManagedKeyEffect({
        name: "provider-bot",
        subjectId: "user_ci",
        scope: ["execute"],
        env,
      })
    );
    await rm(join(dir, "orgs", "org_test", "Dashboard", "audit-chain.jsonl"), { force: true });
    await mkdir(join(dir, "orgs", "org_test", "Dashboard", "audit-chain.jsonl"), {
      recursive: true,
    });
    await expect(
      Effect.runPromise(
        setManagedKeyAiProviderEffect({
          keyId: issued.key.id,
          orgId: "org_test",
          aiProvider: "anthropic",
          actor: "admin_1",
          env,
        })
      )
    ).rejects.toThrow();
    const store = await readFile(join(dir, "orgs", "org_test", "Auth", "api-keys.json"), "utf8");
    expect(store).not.toContain("anthropic");
  });
});
