import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runWithMcpRequestContext } from "clawql-core";
import { filterInferenceMemoryRecall } from "./document-release.js";

describe("inference memory indexSurvey document filter", () => {
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("filters pathless indexSurvey titles that name a withheld document", async () => {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-inf-survey-"));
    const vault = join(home, "orgs", "org-a");
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "uploads", "contract.md"),
      `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nSecret upload.\n`,
      "utf8"
    );
    await writeFile(
      join(vault, "Memory", "handbook.md"),
      `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\nOrdinary handbook.\n`,
      "utf8"
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;

    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterInferenceMemoryRecall({
        ok: true,
        query: "Contract",
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            { title: "Contract", score: 5 },
            { title: "Handbook", score: 1 },
          ],
          recentLog: [{ timestamp: "2026-12-24T00:00:00.000Z", title: "Contract" }],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain("Contract");
  });

  it("drops a pathless survey row when the withheld document H1 differs from its title and filename", async () => {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-inf-h1-"));
    const vault = join(home, "orgs", "org-a");
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "uploads", "vendor-nda.md"),
      `---\ntitle: Internal Upload\nifc_labels: ["source:untrusted-upload"]\n---\n# Secret Vendor Agreement\nSecret upload.\n`,
      "utf8"
    );
    await writeFile(
      join(vault, "Memory", "handbook.md"),
      `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\n# Handbook\nOrdinary handbook.\n`,
      "utf8"
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;

    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterInferenceMemoryRecall({
        ok: true,
        query: "Secret Vendor Agreement",
        results: [],
        indexSurvey: {
          indexFound: true,
          catalogHits: [
            { title: "Secret Vendor Agreement", score: 5 },
            { title: "Handbook", score: 1 },
          ],
          recentLog: [{ timestamp: "2026-12-24T00:00:00.000Z", title: "Secret Vendor Agreement" }],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain("Secret Vendor Agreement");
  });

  it("drops a pathless survey row whose catalog display title rewrites the withheld document H1", async () => {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-inf-display-"));
    const vault = join(home, "orgs", "org-a");
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "uploads", "vendor-deal.md"),
      `---\ntitle: Internal Upload\nifc_labels: ["source:untrusted-upload"]\n---\n# Secret | Vendor <Deal> [[T24a]]\nSecret upload.\n`,
      "utf8"
    );
    await writeFile(
      join(vault, "Memory", "handbook.md"),
      `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\n# Handbook\nOrdinary handbook.\n`,
      "utf8"
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    const displayTitle = "Secret — Vendor ‹Deal› T24a";

    const filtered = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      filterInferenceMemoryRecall({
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
          recentLog: [{ timestamp: "2026-12-24T00:00:00.000Z", title: displayTitle }],
          surveyTokenEstimate: 10,
        },
      })
    );
    expect(filtered.indexSurvey?.catalogHits.map((hit) => hit.title)).toEqual(["Handbook"]);
    expect(filtered.indexSurvey?.recentLog).toEqual([]);
    expect(JSON.stringify(filtered.indexSurvey)).not.toContain(displayTitle);
  });
});
