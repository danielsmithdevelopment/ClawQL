/**
 * T02 tests 3 and 8: console upload visibility and concurrent per-org erase.
 */
import { Effect } from "effect";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWithMcpRequestContext } from "clawql-core";
import { handleMemoryIngestToolInput, handleMemoryRecallToolInput } from "clawql-memory/plugin";

import { createOrg } from "clawql-payments";

import { eraseManagedMemorySubjectEffect } from "./memory";
import { uploadManagedMemoryFileEffect } from "./memory-upload";

const ENV_KEYS = [
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_HOME",
  "CLAWQL_OBSIDIAN_VAULT_PATH",
  "CLAWQL_MANAGED_DATA_SOURCE",
  "CLAWQL_MEMORY_DB",
] as const;

function mockSession(orgId: string) {
  return {
    mode: "mock" as const,
    userId: `user_${orgId}`,
    email: `${orgId}@example.com`,
    displayName: orgId,
    role: "Billing admin",
    initials: "OU",
    orgId,
    orgName: orgId,
    planLabel: "Team plan",
  };
}

function recallHasToken(text: string, token: string): boolean {
  const parsed = JSON.parse(text) as {
    results?: { path?: string; snippet?: string }[];
    hits?: { path?: string; snippet?: string }[];
  };
  return [...(parsed.results ?? []), ...(parsed.hits ?? [])].some(
    (hit) => (hit.path ?? "").includes(token) || (hit.snippet ?? "").includes(token)
  );
}

describe("T02 console memory isolation", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;

  beforeEach(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    home = await mkdtemp(join(tmpdir(), "clawql-t02-console-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = home;
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_MEMORY_DB = "0";
    const seedEnv = { ...process.env, CLAWQL_CREDITS_ENABLED: "1" };
    for (const orgId of ["org-a", "org-b"]) {
      await createOrg(
        {
          orgId,
          billingAdminTenantId: `user_${orgId}`,
          billingAdminEmail: `${orgId}@example.com`,
          planId: "internal",
        },
        seedEnv
      );
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("uploadManagedMemoryFileEffect for org A is found by memory_recall as org A and not as org B", async () => {
    const token = "t02-console-upload-org-a-escrow-holdback";
    const env = { ...process.env };
    const uploaded = await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: mockSession("org-a"),
        filename: "renewal-terms.md",
        bytes: new TextEncoder().encode(`# Renewal\n\n${token}\n`),
        contentType: "text/markdown",
        env,
      })
    );
    expect(uploaded.ok).toBe(true);
    const noteAbs = join(home, "orgs", "org-a", uploaded.notePath);
    expect(await readFile(noteAbs, "utf8")).toContain(token);

    const recallA = await runWithMcpRequestContext({ orgId: "org-a", aiProvider: "local" }, () =>
      handleMemoryRecallToolInput({ query: token, sources: ["vault"], minScore: 0.05, limit: 20 })
    );
    expect(recallHasToken(recallA.content[0]!.text, token)).toBe(true);

    const recallB = await runWithMcpRequestContext({ orgId: "org-b", aiProvider: "local" }, () =>
      handleMemoryRecallToolInput({ query: token, sources: ["vault"], minScore: 0.05, limit: 20 })
    );
    expect(recallHasToken(recallB.content[0]!.text, token)).toBe(false);
  }, 60_000);

  it("two erases at the same time in two orgs each remove only their own data", async () => {
    const tokenA = "t02-erase-org-a-only-token";
    const tokenB = "t02-erase-org-b-only-token";
    const ingestA = JSON.parse(
      (
        await runWithMcpRequestContext({ orgId: "org-a" }, () =>
          handleMemoryIngestToolInput({ title: "Erase A", insights: tokenA })
        )
      ).content[0]!.text
    ) as { ok: boolean; path?: string };
    const ingestB = JSON.parse(
      (
        await runWithMcpRequestContext({ orgId: "org-b" }, () =>
          handleMemoryIngestToolInput({ title: "Erase B", insights: tokenB })
        )
      ).content[0]!.text
    ) as { ok: boolean; path?: string };
    expect(ingestA.ok).toBe(true);
    expect(ingestB.ok).toBe(true);

    const env = { ...process.env };
    const [eraseA, eraseB] = await Promise.all([
      Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          subject: ingestA.path!,
          acceptIrreversible: true,
          acceptAuditKept: true,
          orgId: "org-a",
          actor: "org-a",
          session: mockSession("org-a"),
          env,
        })
      ),
      Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          subject: ingestB.path!,
          acceptIrreversible: true,
          acceptAuditKept: true,
          orgId: "org-b",
          actor: "org-b",
          session: mockSession("org-b"),
          env,
        })
      ),
    ]);
    expect(eraseA.ok).toBe(true);
    expect(eraseB.ok).toBe(true);

    const recallA = await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleMemoryRecallToolInput({ query: tokenA, sources: ["vault"], minScore: 0.05 })
    );
    const recallB = await runWithMcpRequestContext({ orgId: "org-b" }, () =>
      handleMemoryRecallToolInput({ query: tokenB, sources: ["vault"], minScore: 0.05 })
    );
    expect(recallHasToken(recallA.content[0]!.text, tokenA)).toBe(false);
    expect(recallHasToken(recallB.content[0]!.text, tokenB)).toBe(false);
  }, 60_000);
});
