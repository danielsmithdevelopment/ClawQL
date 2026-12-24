import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runWithMcpRequestContext } from "clawql-core";
import { filterMemoryRecallResult } from "./document-release.js";
import { searchVaultNotesForMcp } from "./search-notes.js";

const UNIQUE = "uniqDocWordT24a_9f3c";

describe("document release on recall and search", () => {
  const dirs: string[] = [];
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  afterEach(async () => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function setupVault() {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-"));
    dirs.push(home);
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const vault = join(home, "orgs", "org-a");
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await mkdir(join(home, "orgs", "org-a", "Dashboard"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "uploads", "contract.md"),
      `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nThe secret word is ${UNIQUE}.\n`,
      "utf8"
    );
    await writeFile(
      join(vault, "Memory", "handbook.md"),
      `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\nOrdinary note ${UNIQUE}.\n`,
      "utf8"
    );
    return { home, vault };
  }

  it("withholds uploaded document text when the key has no aiProvider", async () => {
    await setupVault();
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        results: [
          {
            path: "Memory/uploads/contract.md",
            score: 1,
            depth: 0,
            reason: "keyword",
            snippet: UNIQUE,
            ifcLabels: ["source:untrusted-upload"],
          },
        ],
      })
    );
    expect(filtered.results).toEqual([]);
    expect(filtered.withheld).toBe(1);
    expect(filtered.withheldSetting).toBe("aiProvider");
    expect(JSON.stringify(filtered)).not.toContain("cqk_");
  });

  it("releases the document when the key records an allowed provider", async () => {
    const { home } = await setupVault();
    await writeFile(
      join(home, "orgs", "org-a", "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["openai"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      }),
      "utf8"
    );
    const filtered = await runWithMcpRequestContext({ orgId: "org-a", aiProvider: "openai" }, () =>
      filterMemoryRecallResult({
        ok: true,
        results: [
          {
            path: "Memory/uploads/contract.md",
            score: 1,
            depth: 0,
            reason: "keyword",
            snippet: UNIQUE,
            ifcLabels: ["source:untrusted-upload"],
          },
        ],
      })
    );
    expect(filtered.results?.[0]?.snippet).toBe(UNIQUE);
    expect(filtered.withheld).toBe(0);
  });

  it("does not take a provider from anywhere except request claims", async () => {
    await setupVault();
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        query: "openai",
        results: [
          {
            path: "Memory/uploads/contract.md",
            score: 1,
            depth: 0,
            reason: "keyword",
            snippet: UNIQUE,
            ifcLabels: ["source:untrusted-upload"],
          },
        ],
      })
    );
    expect(filtered.withheld).toBe(1);
  });

  it("search finds vault notes and withholds documents without a provider", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const out = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      searchVaultNotesForMcp({ query: UNIQUE, limit: 10 })
    );
    expect(out.notes.some((n) => n.path.includes("handbook"))).toBe(true);
    expect(out.notes.some((n) => n.snippet.includes(UNIQUE) && n.path.includes("uploads"))).toBe(
      false
    );
    expect(out.withheld).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toContain(UNIQUE + "-never");
    const ordinary = out.notes.find((n) => n.path.includes("handbook"));
    expect(ordinary?.snippet).toContain(UNIQUE);
  });
});
