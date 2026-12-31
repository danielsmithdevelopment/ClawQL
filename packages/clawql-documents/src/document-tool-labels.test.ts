import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../../scripts/testing/postgres-state/state-store.mjs";

import { runWithMcpRequestContext } from "clawql-core";
import { extractDocument } from "./langextract/extract-document.js";

describe("document tool local-only labels", () => {
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_ENABLE_DOCUMENTS",
    "CLAWQL_ENABLE_LANGEXTRACT",
    "LANGEXTRACT_BASE_URL",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("does not stamp extract output data:local-only when Anthropic is allowed", async () => {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-extract-stamp-"));
    await mkdir(join(home, "Dashboard"), { recursive: true });
    await seedState(
      join(home, "Dashboard", "data-policy.json"),
      {
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      },
      { CLAWQL_HOME: home }
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "0";
    process.env.CLAWQL_ENABLE_DOCUMENTS = "1";
    process.env.CLAWQL_ENABLE_LANGEXTRACT = "1";
    delete process.env.LANGEXTRACT_BASE_URL;

    const extracted = await runWithMcpRequestContext(
      { orgId: "org-local", aiProvider: "anthropic" },
      () =>
        extractDocument({
          text: `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nProperty Address: 1 Main\n`,
          schema_preset: "title_commitment",
        })
    );
    expect(extracted.ok).toBe(true);
    expect(extracted.ifcLabels).toEqual(expect.arrayContaining(["source:document-tool"]));
    expect(extracted.ifcLabels ?? []).not.toContain("data:local-only");
  });
});
