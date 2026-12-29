import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../../../scripts/testing/postgres-state/state-store.mjs";

import { runWithMcpRequestContext } from "clawql-core";
import { handleMemoryRecallToolInput, handleReadAroundToolInput } from "../plugin/memory-plugin.js";
import { filterMemoryRecallResult, filterReadAroundResult } from "./document-release.js";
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
      `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\nOrdinary note handbook-ok.\n`,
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
    await seedState(join(home, "orgs", "org-a", "Dashboard", "data-policy.json"), {
      version: 1,
      documents: "cloud_allowed",
      allowedProviders: ["openai"],
      changedBy: "admin",
      changedAt: "2026-12-24T00:00:00.000Z",
    });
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

  it("ignores a provider sent as a memory_recall tool argument", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const out = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleMemoryRecallToolInput({
        query: UNIQUE,
        sources: ["vault"],
        minScore: 0.05,
        aiProvider: "openai",
      })
    );
    const body = JSON.parse(out.content[0]!.text) as {
      withheld?: number;
      results?: { snippet?: string; path?: string }[];
      hits?: { snippet?: string; path?: string }[];
    };
    const leaked = [...(body.results ?? []), ...(body.hits ?? [])].some(
      (hit) => (hit.path ?? "").includes("uploads") || (hit.snippet ?? "").includes(UNIQUE)
    );
    expect(leaked).toBe(false);
    expect(body.withheld ?? 0).toBeGreaterThan(0);
  });

  it("withholds read_around document text when the key has no aiProvider", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const out = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleReadAroundToolInput({
        path: "Memory/uploads/contract.md",
        aiProvider: "openai",
      })
    );
    const body = JSON.parse(out.content[0]!.text) as {
      ok?: boolean;
      content?: string;
      withheld?: number;
    };
    expect(body.ok).toBe(false);
    expect(body.content ?? "").not.toContain(UNIQUE);
    expect(JSON.stringify(body)).not.toContain(UNIQUE);
    expect(body.withheld).toBe(1);
  });

  it("filterReadAroundResult withholds an uploaded document without a provider", async () => {
    await setupVault();
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterReadAroundResult({
        ok: true,
        path: "Memory/uploads/contract.md",
        content: `The secret word is ${UNIQUE}.`,
        ifcLabels: ["source:untrusted-upload"],
      })
    );
    expect(filtered.ok).toBe(false);
    expect(JSON.stringify(filtered)).not.toContain(UNIQUE);
    expect(filtered.withheld).toBe(1);
  });

  it("filters withheld document titles and paths out of indexSurvey", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        query: "Contract",
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            { title: "Contract", path: "Memory/uploads/contract.md", score: 5 },
            { title: "Handbook", path: "Memory/handbook.md", score: 1 },
          ],
          recentLog: [
            {
              timestamp: "2026-12-24T00:00:00.000Z",
              title: "Contract",
              path: "Memory/uploads/contract.md",
            },
          ],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.path)).toEqual([
      "Memory/handbook.md",
    ]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain("uploads/contract");
  });

  it("filters pathless indexSurvey titles that name a withheld document", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        query: "Contract",
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            { title: "Contract", score: 5 },
            { title: "Handbook", score: 1 },
          ],
          recentLog: [
            {
              timestamp: "2026-12-24T00:00:00.000Z",
              title: "Contract",
            },
          ],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain("Contract");
  });

  it("drops a pathless survey row when the withheld document H1 differs from its title and filename", async () => {
    const { vault } = await setupVault();
    await writeFile(
      join(vault, "Memory", "uploads", "vendor-nda.md"),
      `---\ntitle: Internal Upload\nifc_labels: ["source:untrusted-upload"]\n---\n# Secret Vendor Agreement\nThe secret word is ${UNIQUE}.\n`,
      "utf8"
    );
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        query: "Secret Vendor Agreement",
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            { title: "Secret Vendor Agreement", score: 5 },
            { title: "Handbook", score: 1 },
          ],
          recentLog: [
            {
              timestamp: "2026-12-24T00:00:00.000Z",
              title: "Secret Vendor Agreement",
            },
          ],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain("Secret Vendor Agreement");
  });

  it("drops a pathless survey row whose catalog display title rewrites the withheld document H1", async () => {
    const { vault } = await setupVault();
    await writeFile(
      join(vault, "Memory", "uploads", "vendor-deal.md"),
      `---\ntitle: Internal Upload\nifc_labels: ["source:untrusted-upload"]\n---\n# Secret | Vendor <Deal> [[T24a]]\nThe secret word is ${UNIQUE}.\n`,
      "utf8"
    );
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const displayTitle = "Secret — Vendor ‹Deal› T24a";
    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterMemoryRecallResult({
        ok: true,
        query: displayTitle,
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            {
              title: displayTitle,
              path: "Memory/uploads/vendor-deal.md",
              score: 6,
            },
            { title: displayTitle, score: 5 },
            { title: "Handbook", score: 1 },
          ],
          recentLog: [
            {
              timestamp: "2026-12-24T00:00:00.000Z",
              title: displayTitle,
            },
          ],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain(displayTitle);
  });

  it("search finds vault notes and withholds documents without a provider", async () => {
    const { vault } = await setupVault();
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const out = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      searchVaultNotesForMcp({ query: "Contract", limit: 10 })
    );
    expect(out.notes.some((n) => n.path.includes("uploads"))).toBe(false);
    expect(out.notes.some((n) => n.snippet.includes(UNIQUE))).toBe(false);
    expect(out.withheld).toBeGreaterThan(0);
  });
});
