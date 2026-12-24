/**
 * T02: hosted MCP memory (and other storing tools) stay isolated per org.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { resolveContainedOrgHomeEffect, runWithMcpRequestContext } from "clawql-core";
import {
  executeScheduleToolCore,
  resetScheduleSqlJsForTests,
} from "clawql-automation/schedule/schedule";
import { handleIngestExternalKnowledgeToolInput } from "clawql-documents/plugin";
import {
  handleMemoryEditToolInput,
  handleMemoryIngestToolInput,
  handleMemoryRecallToolInput,
  handleReadAroundToolInput,
} from "clawql-memory/plugin";
import { getObsidianVaultPath } from "clawql-memory/vault/config";
import type { Operation } from "clawql-api";
import {
  ensureClawqlApi,
  resetClawqlApiForTests,
  setLoadSpecForTests,
} from "../composition/clawql-api-adapters.js";
import { handleAuditToolInput, resetClawqlAuditBufferForTests } from "./clawql-audit.js";
import { handleCacheToolInput, resetClawqlCacheForTests } from "./clawql-cache.js";
import {
  handleClawqlExecuteToolInput,
  handleClawqlSearchToolInput,
  handleSourcesProposeToolInput,
  resetOptionalToolDepsForTests,
  setSourcesProposeFetchForTests,
  wireOptionalToolDeps,
} from "./tools.js";

const ORG_A_TOKEN = "t02-org-a-secret-token-isolation-proof";
const ORG_B_TOKEN = "t02-org-b-secret-token-isolation-proof";

const ENV_KEYS = [
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_MANAGED_ORG_ID",
  "CLAWQL_HOME",
  "CLAWQL_OBSIDIAN_VAULT_PATH",
  "CLAWQL_MEMORY_DB",
  "CLAWQL_MEMORY_DB_PATH",
  "CLAWQL_VECTOR_BACKEND",
  "CLAWQL_ONTOLOGY_DB",
  "CLAWQL_EXTERNAL_INGEST",
  "CLAWQL_MEMORY_INDEX_PAGE",
  "CLAWQL_SCHEDULE_DB_PATH",
  "CLAWQL_SOURCES_ALLOW_HTTP",
  "CLAWQL_WORM_ENABLED",
] as const;

const MINIMAL_OPENAPI_FOR_PROPOSE = JSON.stringify({
  openapi: "3.0.0",
  info: { title: "Propose Petstore", version: "1.0.0" },
  paths: {
    "/pets": {
      get: {
        operationId: "listPets",
        responses: { "200": { description: "ok" } },
      },
    },
  },
});

function stubFetchOpenApi(body: string): typeof fetch {
  return (async () =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
}

const MINIMAL_SPEC = {
  operations: [
    {
      id: "pets.list",
      method: "GET",
      path: "/pets",
      flatPath: "/pets",
      description: "List pets",
      resource: "pets",
      parameters: {},
    } as Operation,
  ],
  openapi: {
    openapi: "3.0.0",
    info: { title: "x", version: "1" },
    paths: {},
    components: { schemas: {} },
  },
  rawSource: {},
};

type ToolOut = { content: { type: string; text: string }[] };

function parseToolJson(out: ToolOut): Record<string, unknown> {
  return JSON.parse(out.content[0]!.text) as Record<string, unknown>;
}

function recallLeaked(recall: Record<string, unknown>, token: string, path?: string): boolean {
  const results =
    (recall.results as { path?: string; snippet?: string; title?: string }[] | undefined) ?? [];
  const hits = (recall.hits as { path?: string; snippet?: string }[] | undefined) ?? [];
  return [...results, ...hits].some(
    (hit) =>
      (path !== undefined && hit.path === path) ||
      (hit.snippet ?? "").includes(token) ||
      ((hit as { title?: string }).title ?? "").includes(token)
  );
}

async function ingestAs(orgId: string, title: string, insights: string) {
  return runWithMcpRequestContext({ orgId }, () =>
    handleMemoryIngestToolInput({ title, insights })
  );
}

async function recallAs(orgId: string, query: string) {
  return runWithMcpRequestContext({ orgId }, () =>
    handleMemoryRecallToolInput({
      query,
      limit: 50,
      minScore: 0.05,
      sources: ["vault"],
    })
  );
}

describe("memory org isolation (T02)", () => {
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  beforeEach(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    dir = await mkdtemp(join(tmpdir(), "clawql-t02-vault-"));
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_HOME = dir;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_ONTOLOGY_DB = "0";
    process.env.CLAWQL_EXTERNAL_INGEST = "1";
    process.env.CLAWQL_MEMORY_INDEX_PAGE = "0";
    resetClawqlCacheForTests();
    resetClawqlAuditBufferForTests();
    resetScheduleSqlJsForTests();
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetClawqlCacheForTests();
    resetClawqlAuditBufferForTests();
    resetClawqlApiForTests();
    resetOptionalToolDepsForTests();
    resetScheduleSqlJsForTests();
    await rm(dir, { recursive: true, force: true });
  });

  it("org B must not recall a note org A ingested when both share CLAWQL_OBSIDIAN_VAULT_PATH", async () => {
    const ingestOut = await ingestAs("org-a", "Org A secret note", ORG_A_TOKEN);
    const ingest = parseToolJson(ingestOut) as { ok: boolean; path?: string };
    expect(ingest.ok).toBe(true);

    const recallOut = await recallAs("org-b", ORG_A_TOKEN);
    const recall = parseToolJson(recallOut);
    expect(
      recallLeaked(recall, ORG_A_TOKEN, ingest.path),
      `org B recall leaked org A note: ${recallOut.content[0]!.text}`
    ).toBe(false);
  });

  it("org A can recall a note org A ingested", async () => {
    const ingestOut = await ingestAs("org-a", "Org A own note", ORG_A_TOKEN);
    expect((parseToolJson(ingestOut) as { ok: boolean }).ok).toBe(true);
    const recall = parseToolJson(await recallAs("org-a", ORG_A_TOKEN));
    expect(recall.ok).toBe(true);
    expect(recallLeaked(recall, ORG_A_TOKEN)).toBe(true);
  });

  it("memory_edit and read_around as org B on org A's note path are refused", async () => {
    const ingestOut = await ingestAs("org-a", "Org A edit target", ORG_A_TOKEN);
    const ingest = parseToolJson(ingestOut) as { ok: boolean; path?: string };
    expect(ingest.ok).toBe(true);
    const path = ingest.path!;

    const edit = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleMemoryEditToolInput({
          path,
          old_string: ORG_A_TOKEN,
          new_string: "org-b-overwrite",
        })
      )
    ) as { ok: boolean };
    expect(edit.ok).toBe(false);

    try {
      const readOut = await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleReadAroundToolInput({ path })
      );
      const read = parseToolJson(readOut) as { ok?: boolean; content?: string };
      expect(read.ok).not.toBe(true);
      expect(read.content ?? "").not.toContain(ORG_A_TOKEN);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(ORG_A_TOKEN);
    }

    expect(recallLeaked(parseToolJson(await recallAs("org-a", ORG_A_TOKEN)), ORG_A_TOKEN)).toBe(
      true
    );
  });

  it("every memory tool refuses when the request has no org", async () => {
    expect(
      (
        parseToolJson(await handleMemoryIngestToolInput({ title: "No org", insights: "x" })) as {
          ok: boolean;
        }
      ).ok
    ).toBe(false);
    expect(
      (
        parseToolJson(await handleMemoryRecallToolInput({ query: "x", sources: ["vault"] })) as {
          ok: boolean;
        }
      ).ok
    ).toBe(false);
    expect(
      (
        parseToolJson(
          await handleMemoryEditToolInput({
            path: "Memory/x.md",
            old_string: "a",
            new_string: "b",
          })
        ) as { ok: boolean }
      ).ok
    ).toBe(false);
    expect(
      (parseToolJson(await handleReadAroundToolInput({ path: "Memory/x.md" })) as { ok: boolean })
        .ok
    ).toBe(false);
    expect(getObsidianVaultPath()).toBeNull();
  });

  it("refuses org id ../org-a", async () => {
    const ingest = parseToolJson(await ingestAs("../org-a", "Traversal", "should-not-write")) as {
      ok: boolean;
    };
    expect(ingest.ok).toBe(false);
    await runWithMcpRequestContext({ orgId: "../org-a" }, () => {
      expect(getObsidianVaultPath()).toBeNull();
    });
  });

  it("50 mixed parallel calls from two orgs do not cross over", async () => {
    const jobs = Array.from({ length: 50 }, (_, i) => {
      const org = i % 2 === 0 ? "org-a" : "org-b";
      const token = org === "org-a" ? `${ORG_A_TOKEN}-${i}` : `${ORG_B_TOKEN}-${i}`;
      return ingestAs(org, `Parallel ${org} ${i}`, token);
    });
    const ingested = await Promise.all(jobs);
    for (const out of ingested) {
      expect((parseToolJson(out) as { ok: boolean }).ok).toBe(true);
    }

    const checks = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const org = i % 2 === 0 ? "org-a" : "org-b";
        const own = org === "org-a" ? `${ORG_A_TOKEN}-${i}` : `${ORG_B_TOKEN}-${i}`;
        const otherIndex = i % 2 === 0 ? (i + 1 < 50 ? i + 1 : 1) : i - 1;
        const other =
          org === "org-a" ? `${ORG_B_TOKEN}-${otherIndex}` : `${ORG_A_TOKEN}-${otherIndex}`;
        const ownRecall = parseToolJson(await recallAs(org, own));
        const otherRecall = parseToolJson(await recallAs(org, other));
        return {
          ownHit: recallLeaked(ownRecall, own),
          otherHit: recallLeaked(otherRecall, other),
        };
      })
    );
    expect(checks.every((c) => c.ownHit)).toBe(true);
    expect(checks.every((c) => !c.otherHit)).toBe(true);
  }, 60_000);

  it("hosted mode off keeps single-user vault env behavior", async () => {
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    const ingest = parseToolJson(
      await handleMemoryIngestToolInput({
        title: "Self host note",
        insights: "single-user-token-t02",
      })
    ) as { ok: boolean };
    expect(ingest.ok).toBe(true);
    const recall = parseToolJson(
      await handleMemoryRecallToolInput({
        query: "single-user-token-t02",
        sources: ["vault"],
        minScore: 0.05,
      })
    );
    expect(recallLeaked(recall, "single-user-token-t02")).toBe(true);
  });

  it("org B cannot read cache or audit entries org A stored", async () => {
    await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleCacheToolInput({ operation: "set", key: "secret", value: ORG_A_TOKEN })
    );
    const cacheB = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleCacheToolInput({ operation: "get", key: "secret" })
      )
    ) as { hit?: boolean; value?: string };
    expect(cacheB.hit).toBe(false);
    expect(cacheB.value).toBeUndefined();

    await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleAuditToolInput({
        operation: "append",
        category: "memory",
        action: "ingest",
        summary: ORG_A_TOKEN,
      })
    );
    const auditB = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleAuditToolInput({ operation: "list", limit: 20 })
      )
    ) as { entries?: { summary?: string }[] };
    expect((auditB.entries ?? []).some((e) => (e.summary ?? "").includes(ORG_A_TOKEN))).toBe(false);
  });

  it("ingest_external_knowledge as org A is invisible to org B", async () => {
    const token = "t02-external-ingest-org-a-token";
    await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleIngestExternalKnowledgeToolInput({
        source: "markdown",
        dryRun: false,
        documents: [{ path: "Memory/external-org-a.md", markdown: `# Ext\n\n${token}\n` }],
      })
    );
    const leaked = recallLeaked(parseToolJson(await recallAs("org-b", token)), token);
    expect(leaked).toBe(false);
    const own = recallLeaked(parseToolJson(await recallAs("org-a", token)), token);
    expect(own).toBe(true);
  });

  it("search as org B does not surface org A vault note text", async () => {
    await ingestAs("org-a", "Org A search secret", ORG_A_TOKEN);
    setLoadSpecForTests(async () => MINIMAL_SPEC);
    resetOptionalToolDepsForTests();
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    const searchOut = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleClawqlSearchToolInput({ query: ORG_A_TOKEN, limit: 10 })
      )
    );
    expect(JSON.stringify(searchOut)).not.toContain(ORG_A_TOKEN);
  });

  it("execute as org B cannot read org A cache entries used on the execute path", async () => {
    const marker = "t02-org-a-execute-cache-marker";
    await runWithMcpRequestContext({ orgId: "org-a" }, () =>
      handleCacheToolInput({ operation: "set", key: "execute-marker", value: marker })
    );
    setLoadSpecForTests(async () => MINIMAL_SPEC);
    resetOptionalToolDepsForTests();
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    await runWithMcpRequestContext({ orgId: "org-b" }, () =>
      handleClawqlExecuteToolInput({ operationId: "missing.op", args: {} })
    );
    const cacheB = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        handleCacheToolInput({ operation: "get", key: "execute-marker" })
      )
    ) as { hit?: boolean; value?: string };
    expect(cacheB.hit).toBe(false);
    expect(cacheB.value).toBeUndefined();
  });

  it("schedule jobs org A creates are invisible to org B when CLAWQL_SCHEDULE_DB_PATH is shared", async () => {
    process.env.CLAWQL_SCHEDULE_DB_PATH = join(dir, "shared-schedule.db");
    const created = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-a" }, () =>
        executeScheduleToolCore({
          operation: "create",
          schedule: { frequency: { type: "interval", seconds: 300 } },
          action: {
            kind: "synthetic",
            synthetic_test: {
              name: "t02-org-a-schedule",
              request: { method: "GET", url: "https://example.com/health" },
              assert: { status_in: [200] },
            },
          },
        })
      )
    ) as { job?: { id: string } };
    expect(created.job?.id).toBeTruthy();

    const listedB = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-b" }, () =>
        executeScheduleToolCore({ operation: "list" })
      )
    ) as { jobs?: { id: string }[] };
    expect(listedB.jobs ?? []).toHaveLength(0);
  });

  it("sources_propose parks under org A home; org B cannot read the pending proposal", async () => {
    process.env.CLAWQL_SOURCES_ALLOW_HTTP = "1";
    process.env.CLAWQL_WORM_ENABLED = "0";
    setLoadSpecForTests(async () => MINIMAL_SPEC);
    resetOptionalToolDepsForTests();
    setSourcesProposeFetchForTests(stubFetchOpenApi(MINIMAL_OPENAPI_FOR_PROPOSE));
    await ensureClawqlApi();
    await wireOptionalToolDeps();

    const proposed = parseToolJson(
      await runWithMcpRequestContext({ orgId: "org-a", tenantId: "org-a" }, () =>
        handleSourcesProposeToolInput({
          url: "http://example.com/openapi.json",
          dryRun: false,
          sessionId: "t02-org-a-mcp",
        })
      )
    ) as { ok?: boolean; proposalId?: string | null };
    expect(proposed.ok).toBe(true);
    expect(proposed.proposalId).toBeTruthy();

    const homeB = Effect.runSync(resolveContainedOrgHomeEffect({ home: dir, orgId: "org-b" }));
    const homeA = Effect.runSync(resolveContainedOrgHomeEffect({ home: dir, orgId: "org-a" }));
    const proposalFile = (orgHome: string) =>
      join(orgHome, "pending-sources", `${proposed.proposalId}.json`);
    await expect(readFile(proposalFile(homeB), "utf8")).rejects.toThrow();
    const parked = JSON.parse(await readFile(proposalFile(homeA), "utf8")) as {
      proposalId?: string;
    };
    expect(parked.proposalId).toBe(proposed.proposalId);
  });
});
