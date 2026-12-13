import { Effect } from "effect";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  filterVaultNotes,
  getOrgVaultNoteEffect,
  listOrgVaultNotesEffect,
} from "./memory-vault";

async function seedOrgVault(home: string, orgId: string, files: Record<string, string>) {
  const root = join(home, "orgs", orgId, "Memory");
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body, "utf8");
  }
}

describe("org vault memory list/search", () => {
  it("lists and searches notes under org-scoped Memory/", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-vault-"));
    await seedOrgVault(home, "org_a", {
      "handbook.md": "---\ntype: context\n---\n# Team handbook\n\nOnboarding steps for agents.\n",
      "eng/alpha.md": "# Alpha river\n\nBrief on the alpha matter.\n",
    });
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const listed = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_a", env }));
    expect(listed.map((n) => n.id).sort()).toEqual([
      "Memory/eng/alpha.md",
      "Memory/handbook.md",
    ]);
    expect(listed.find((n) => n.id === "Memory/handbook.md")?.title).toBe("Team handbook");

    const filtered = filterVaultNotes(listed, { query: "alpha" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe("Memory/eng/alpha.md");

    const detail = await Effect.runPromise(
      getOrgVaultNoteEffect("Memory/handbook.md", { orgId: "org_a", env }),
    );
    expect(detail?.summary).toMatch(/Onboarding/);
  });

  it("partitions Memory/ so org B cannot see org A notes (CC1)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-part-"));
    await seedOrgVault(home, "org_a", {
      "secret.md": "# Org A secret\n\nConfidential A.\n",
    });
    await seedOrgVault(home, "org_b", {
      "other.md": "# Org B note\n\nOnly B.\n",
    });
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const a = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_a", env }));
    const b = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_b", env }));
    expect(a.map((n) => n.id)).toEqual(["Memory/secret.md"]);
    expect(b.map((n) => n.id)).toEqual(["Memory/other.md"]);
  });

  it("returns empty when Memory/ is missing", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-empty-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const listed = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_new", env }));
    expect(listed).toEqual([]);
  });
});
