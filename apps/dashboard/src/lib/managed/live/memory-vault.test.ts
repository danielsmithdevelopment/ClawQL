import { Effect } from "effect";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CLAWQL_TAINTED_TAG,
  filterVaultNotes,
  getOrgVaultNoteEffect,
  listOrgVaultNotesEffect,
  MEMORY_VIEWER_CAP_MESSAGE,
  MEMORY_VIEWER_MAX_NOTES,
  readNoteLabelsFromFrontmatter,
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
    expect(listed.capped).toBe(false);
    expect(listed.notes.map((n) => n.id).sort()).toEqual([
      "Memory/eng/alpha.md",
      "Memory/handbook.md",
    ]);
    expect(listed.notes.find((n) => n.id === "Memory/handbook.md")?.title).toBe("Team handbook");

    const filtered = filterVaultNotes(listed.notes, { query: "alpha" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.id).toBe("Memory/eng/alpha.md");

    const detail = await Effect.runPromise(
      getOrgVaultNoteEffect("Memory/handbook.md", { orgId: "org_a", env }),
    );
    expect(detail?.summary).toMatch(/Onboarding/);
  });

  it("surfaces ifc_labels and clawql-tainted as visible labels (not stripped)", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-labels-"));
    await seedOrgVault(home, "org_taint", {
      "external.md": [
        "---",
        'ifc_labels: ["source:untrusted-web", "source:untrusted"]',
        `tags: ["${CLAWQL_TAINTED_TAG}"]`,
        "---",
        "# External brief",
        "",
        "Came from the open web.",
        "",
      ].join("\n"),
    });
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const listed = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_taint", env }));
    const note = listed.notes[0];
    expect(note?.labels).toEqual(
      expect.arrayContaining(["source:untrusted-web", "source:untrusted", CLAWQL_TAINTED_TAG]),
    );
    expect(note?.badge).toBe("Tainted");
    expect(note?.badgeTone).toBe("warn");

    const parsed = readNoteLabelsFromFrontmatter(
      [
        "---",
        'ifc_labels: ["source:untrusted-web"]',
        `tags: ["${CLAWQL_TAINTED_TAG}"]`,
        "---",
        "body",
      ].join("\n"),
    );
    expect(parsed).toEqual(expect.arrayContaining(["source:untrusted-web", CLAWQL_TAINTED_TAG]));
  });

  it(`caps at ${MEMORY_VIEWER_MAX_NOTES} notes and reports capped`, async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-cap-"));
    const files: Record<string, string> = {};
    for (let i = 0; i < MEMORY_VIEWER_MAX_NOTES + 3; i += 1) {
      const name = `n${String(i).padStart(4, "0")}.md`;
      files[name] = `# Note ${i}\n\nBody ${i}.\n`;
    }
    await seedOrgVault(home, "org_cap", files);
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    const listed = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_cap", env }));
    expect(listed.capped).toBe(true);
    expect(listed.notes).toHaveLength(MEMORY_VIEWER_MAX_NOTES);
    expect(MEMORY_VIEWER_CAP_MESSAGE).toBe("Showing first 500 notes");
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
    expect(a.notes.map((n) => n.id)).toEqual(["Memory/secret.md"]);
    expect(b.notes.map((n) => n.id)).toEqual(["Memory/other.md"]);
  });

  it("returns empty when Memory/ is missing", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mem-empty-"));
    const env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
    };
    const listed = await Effect.runPromise(listOrgVaultNotesEffect({ orgId: "org_new", env }));
    expect(listed).toEqual({ notes: [], capped: false });
  });
});
