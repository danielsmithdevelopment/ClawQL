import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../../../scripts/testing/postgres-state/state-store.mjs";

import { runWithMcpRequestContext } from "clawql-core";
import { runMemoryIngest } from "./ingest.js";

describe("local-only stamp on ingest", () => {
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_ENABLE_MEMORY",
  ] as const;
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it("does not stamp data:local-only when Anthropic is allowed to read uploads", async () => {
    for (const key of envKeys) saved[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-t24a-ingest-stamp-"));
    const vault = join(home, "vault");
    await mkdir(join(vault, "Memory"), { recursive: true });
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
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    process.env.CLAWQL_ENABLE_MEMORY = "1";

    const savedNote = await runWithMcpRequestContext(
      { orgId: "org-local", aiProvider: "anthropic" },
      () =>
        runMemoryIngest({
          title: "Allowed upload note",
          insights: "Read Memory/uploads/contract.md source:untrusted-upload",
          append: false,
        })
    );
    expect(savedNote.ok).toBe(true);
    const markdown = await readFile(join(vault, savedNote.path!), "utf8");
    expect(markdown).not.toContain("data:local-only");
  });
});
