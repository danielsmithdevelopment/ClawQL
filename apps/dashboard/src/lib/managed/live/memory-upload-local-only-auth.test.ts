import {
  DATA_LOCAL_ONLY_LABEL,
  decideDocumentRelease,
  destinationFromAiProvider,
} from "clawql-core/data-policy";
import { runWithMcpRequestContext } from "clawql-core";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { seedState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { createOrg } from "clawql-payments";
import { readIfcLabelsFromMarkdown as readIfcLabels } from "clawql-memory/edit/ifc-note-labels";
import { filterMemoryRecallResult } from "clawql-memory/recall/document-release";

import {
  setManagedMemoryUploadLocalOnlyEffect,
  setUploadLocalOnlyLabel,
} from "./memory-upload";

const UNIQUE = "localOnlyToggleRecall_8c12";

async function seedOrg(orgId: string, home: string, billingAdmin = "admin_1") {
  await createOrg(
    { orgId, billingAdminTenantId: billingAdmin, planId: "internal" },
    { CLAWQL_HOME: home, CLAWQL_CREDITS_ENABLED: "1" }
  );
}

function session(userId: string, orgId: string) {
  return {
    mode: "mock" as const,
    userId,
    email: `${userId}@example.com`,
    displayName: userId,
    role: "Member",
    initials: "UU",
    orgId,
    orgName: "Test Org",
    planLabel: "Team",
  };
}

describe("set_upload_local_only authorization and recall", () => {
  it("returns not_found when the requester cannot read a private note", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-upload-lo-auth-"));
    const orgId = "org_auth";
    const env = { CLAWQL_HOME: home, CLAWQL_MANAGED_ORG_ID: orgId, CLAWQL_CREDITS_ENABLED: "1" };
    await seedOrg(orgId, home);
    const vault = join(home, "orgs", orgId);
    const rel = "Memory/uploads/private.md";
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, rel),
      `---\nvisibility: "private"\nownerUserId: "owner_a"\nifc_labels: ["source:untrusted-upload"]\n---\n${UNIQUE}\n`,
      "utf8"
    );
    await expect(
      Effect.runPromise(
        setManagedMemoryUploadLocalOnlyEffect({
          session: session("stranger", orgId),
          notePath: rel,
          localOnly: true,
          env,
        })
      )
    ).rejects.toThrow(/note_not_found/);
  });

  it("lets a colleague turn local-only on but not off", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-upload-lo-colleague-"));
    const orgId = "org_colleague";
    const env = { CLAWQL_HOME: home, CLAWQL_MANAGED_ORG_ID: orgId, CLAWQL_CREDITS_ENABLED: "1" };
    await seedOrg(orgId, home, "admin_1");
    const vault = join(home, "orgs", orgId);
    const rel = "Memory/uploads/shared.md";
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, rel),
      `---\nownerUserId: "owner_a"\nifc_labels: ["source:untrusted-upload"]\n---\n${UNIQUE}\n`,
      "utf8"
    );
    await Effect.runPromise(
      setManagedMemoryUploadLocalOnlyEffect({
        session: session("colleague_b", orgId),
        notePath: rel,
        localOnly: true,
        env,
      })
    );
    await expect(
      Effect.runPromise(
        setManagedMemoryUploadLocalOnlyEffect({
          session: session("colleague_b", orgId),
          notePath: rel,
          localOnly: false,
          env,
        })
      )
    ).rejects.toThrow(/not_owner/);
    await Effect.runPromise(
      setManagedMemoryUploadLocalOnlyEffect({
        session: session("owner_a", orgId),
        notePath: rel,
        localOnly: false,
        env,
      })
    );
  });

  it("updates labels, memory.db, and recall release immediately after local-only is enabled", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-upload-lo-recall-"));
    const orgId = "org_recall";
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_ORG_ID: orgId,
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_OBSIDIAN_VAULT_PATH: join(home, "orgs", orgId),
    };
    await seedOrg(orgId, home);
    const vault = join(home, "orgs", orgId);
    const rel = "Memory/uploads/contract.md";
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await mkdir(join(vault, "Dashboard"), { recursive: true });
    const cloudPolicy = {
      version: 1 as const,
      documents: "cloud_allowed" as const,
      allowedProviders: ["anthropic"],
      changedBy: "admin",
      changedAt: new Date().toISOString(),
    };
    await seedState(join(vault, "Dashboard", "data-policy.json"), cloudPolicy, env);
    await writeFile(
      join(vault, rel),
      `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nThe secret word is ${UNIQUE}.\n`,
      "utf8"
    );

    const beforeLabels = await readIfcLabelsFromFile(join(vault, rel));
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: beforeLabels,
        isDocument: true,
        destination: destinationFromAiProvider("anthropic"),
      }).release
    ).toBe(true);

    await Effect.runPromise(
      setManagedMemoryUploadLocalOnlyEffect({
        session: session("reader", orgId),
        notePath: rel,
        localOnly: true,
        env,
      })
    );

    const afterLabels = await readIfcLabelsFromFile(join(vault, rel));
    expect(afterLabels).toContain(DATA_LOCAL_ONLY_LABEL);
    expect(
      decideDocumentRelease({
        policy: cloudPolicy,
        labels: afterLabels,
        isDocument: true,
        destination: destinationFromAiProvider("anthropic"),
      }).release
    ).toBe(false);

    await access(join(vault, "memory.db"), constants.F_OK);

    const withheldAfter = await runWithMcpRequestContext(
      { orgId, ownerUserId: "reader", aiProvider: "anthropic" },
      async () => {
        const ifcLabels = await readIfcLabelsFromFile(join(vault, rel));
        return filterMemoryRecallResult({
          ok: true,
          results: [
            {
              path: rel,
              score: 1,
              depth: 0,
              reason: "keyword",
              snippet: UNIQUE,
              ifcLabels,
            },
          ],
        });
      }
    );
    expect(withheldAfter.results).toEqual([]);
    expect(withheldAfter.withheld).toBe(1);
  });
});

async function readIfcLabelsFromFile(abs: string): Promise<string[]> {
  return readIfcLabels(await readFile(abs, "utf8"));
}

describe("setUploadLocalOnlyLabel", () => {
  it("adds and removes data:local-only on upload frontmatter", () => {
    const base = `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nBody\n`;
    const stamped = setUploadLocalOnlyLabel(base, true);
    expect(stamped).toContain(DATA_LOCAL_ONLY_LABEL);
    const cleared = setUploadLocalOnlyLabel(stamped, false);
    expect(cleared).not.toContain(DATA_LOCAL_ONLY_LABEL);
  });
});