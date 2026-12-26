/**
 * T24a unique-word coverage for in-scope step 3 paths.
 * Guest links and phone alerts are covered in t24b-unique-word-guest-push.test.ts.
 * T15 Agent Chat memory stays out of scope here.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSessionLabelsSync } from "clawql-api";
import { clearAllSessionLabelsSync } from "../packages/clawql-api/src/ifc/session-label-store.js";
import { runWithMcpRequestContext } from "clawql-core";
import {
  classifyDocument,
  handleClassifyDocumentToolInput,
} from "../packages/clawql-documents/src/classify/classify-document.js";
import {
  extractDocument,
  handleExtractDocumentToolInput,
} from "../packages/clawql-documents/src/langextract/extract-document.js";
import { ConfiguredInferenceGateway } from "../packages/clawql-inference/src/gateway.js";
import { createInferenceHttpApp } from "../packages/clawql-inference/src/api/server.js";
import { matchesExportFilter } from "../packages/clawql-inference/src/export/filter.js";
import { exportRecords } from "../packages/clawql-inference/src/export/run-export.js";
import { buildInferenceRecord } from "../packages/clawql-inference/src/store/types.js";
import { runMemoryIngest } from "../packages/clawql-memory/src/ingest/ingest.js";
import { syncMemoryDbFromDocuments } from "../packages/clawql-memory/src/db/memory-db.js";
import {
  handleMemoryRecallToolInput,
  handleReadAroundToolInput,
} from "../packages/clawql-memory/src/plugin/memory-plugin.js";
import { searchVaultNotesForMcp } from "../packages/clawql-memory/src/recall/search-notes.js";
import { createMcpHttpApp } from "./server-http.js";
import {
  ensureClawqlApi,
  resetClawqlApiForTests,
  setLoadSpecForTests,
} from "./composition/clawql-api-adapters.js";
import { resetOptionalToolDepsForTests, wireOptionalToolDeps } from "./mcp/tools.js";
import { resetHomeSyncHooksForTests } from "./composition/configure-home-sync.js";
import { handleClawqlExecuteToolInput, handleClawqlSearchToolInput } from "./mcp/tools.js";
import { wrapRegisteredMcpToolHandler } from "./mcp/mcp-tool-wrap.js";

const UNIQUE = "uniqDocWordT24aAll_7e11";

const ENV_KEYS = [
  "CLAWQL_HOME",
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_OBSIDIAN_VAULT_PATH",
  "CLAWQL_MEMORY_DB",
  "CLAWQL_VECTOR_BACKEND",
  "CLAWQL_EMBEDDING_PROVIDER",
  "CLAWQL_EMBEDDING_API_KEY",
  "CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY",
  "CLASSIFIER_BASE_URL",
  "LANGEXTRACT_BASE_URL",
  "LANGEXTRACT_BACKEND",
  "CLAWQL_ENABLE_MEMORY",
  "CLAWQL_AUTH_MODE",
  "CLAWQL_SYNC_AUTO",
  "CLAWQL_SYNC_AUTO_PULL",
  "CLAWQL_SYNC_AUTO_PULL_ON_START",
  "CLAWQL_INFERENCE_MEMORY_ENRICH",
  "CLAWQL_INFERENCE_KEYS_ENABLED",
  "CLAWQL_ENABLE_DOCUMENTS",
  "CLAWQL_ENABLE_IDP_CLASSIFIER",
  "CLAWQL_ENABLE_LANGEXTRACT",
] as const;

function documentLeak(payload: unknown, unique: string): boolean {
  const text = JSON.stringify(payload);
  if (!text.includes(unique)) return false;
  const parsed = payload as {
    results?: { path?: string; snippet?: string }[];
    hits?: { path?: string; snippet?: string }[];
    notes?: { path?: string; snippet?: string }[];
    content?: string;
    query?: string;
  };
  const hits = [...(parsed.results ?? []), ...(parsed.hits ?? []), ...(parsed.notes ?? [])];
  if (hits.some((hit) => (hit.snippet ?? "").includes(unique))) return true;
  return (parsed.content ?? "").includes(unique);
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

describe("T24a unique-word in-scope paths", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let vault: string;
  const received: string[] = [];
  let fake: Server;
  let fakePort: number;

  beforeEach(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    home = await mkdtemp(join(tmpdir(), "clawql-t24a-unique-"));
    vault = join(home, "vault");
    await mkdir(join(vault, "Memory", "uploads"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "uploads", "contract.md"),
      `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nThe secret word is ${UNIQUE}.\n`,
      "utf8"
    );
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "0";
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    delete process.env.CLAWQL_MEMORY_DB;
    process.env.CLAWQL_ENABLE_MEMORY = "1";
    process.env.CLAWQL_SYNC_AUTO = "0";
    process.env.CLAWQL_SYNC_AUTO_PULL = "0";
    process.env.CLAWQL_SYNC_AUTO_PULL_ON_START = "0";
    resetHomeSyncHooksForTests();
    resetClawqlApiForTests();
    resetOptionalToolDepsForTests();
    setLoadSpecForTests(async () => ({
      operations: [],
      openapi: { openapi: "3.0.0", info: { title: "x", version: "1" }, paths: {} },
      rawSource: {},
    }));
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    received.length = 0;
    fake = createServer((req, res) => {
      void readBody(req).then((body) => {
        received.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, data: [] }));
      });
    });
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
    fakePort = (fake.address() as { port: number }).port;
    clearAllSessionLabelsSync();
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearAllSessionLabelsSync();
    resetHomeSyncHooksForTests();
    resetClawqlApiForTests();
    await closeHttpServer(fake);
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rm(home, { recursive: true, force: true });
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOTEMPTY" && code !== "EBUSY") throw err;
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
  });

  it("never sends the unique word to a fake outside server on in-scope paths", async () => {
    const outside = `http://classifier.test`;
    process.env.CLASSIFIER_BASE_URL = outside;
    const classified = await classifyDocument({ text: `contract ${UNIQUE}` });
    expect(classified.ok).toBe(false);

    process.env.LANGEXTRACT_BASE_URL = `http://127.0.0.1:${fakePort}`;
    process.env.LANGEXTRACT_BACKEND = "openrouter";
    const extracted = await extractDocument({ text: `contract ${UNIQUE}` });
    expect(extracted.ok).toBe(false);

    process.env.CLAWQL_VECTOR_BACKEND = "sqlite";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "http";
    process.env.CLAWQL_EMBEDDING_API_KEY = "test-key";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    const fetchBodies: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/embeddings") || url.includes("127.0.0.1")) {
        fetchBodies.push(typeof init?.body === "string" ? init.body : "");
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2], index: 0 }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return originalFetch(input, init);
    }) as typeof fetch;
    try {
      const docText = `---\ntitle: Contract\nifc_labels: ["source:untrusted-upload"]\n---\nThe secret word is ${UNIQUE}.\n`;
      const handbook = `---\ntitle: Handbook\nifc_labels: ["source:untrusted-web"]\n---\nOrdinary handbook text.\n`;
      await writeFile(join(vault, "Memory", "handbook.md"), handbook, "utf8");
      await syncMemoryDbFromDocuments(vault, [
        { path: "Memory/uploads/contract.md", text: docText, mtimeMs: 1 },
        { path: "Memory/handbook.md", text: handbook, mtimeMs: 1 },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(fetchBodies.join("\n")).not.toContain(UNIQUE);
    expect(fetchBodies.join("\n")).toContain("Ordinary handbook text");

    await runWithMcpRequestContext({ orgId: "org-local" }, async () => {
      const recall = JSON.parse(
        (
          await handleMemoryRecallToolInput({
            query: "Contract",
            sources: ["vault"],
            minScore: 0.05,
          })
        ).content[0]!.text
      ) as Record<string, unknown>;
      expect(documentLeak(recall, UNIQUE)).toBe(false);
      expect(recall.withheld).toBeGreaterThan(0);

      const around = JSON.parse(
        (await handleReadAroundToolInput({ path: "Memory/uploads/contract.md" })).content[0]!.text
      ) as Record<string, unknown>;
      expect(documentLeak(around, UNIQUE)).toBe(false);
      expect(around.content ?? "").not.toContain(UNIQUE);

      const notes = await searchVaultNotesForMcp({ query: "Contract", limit: 10 });
      expect(documentLeak(notes, UNIQUE)).toBe(false);

      const search = JSON.parse(
        (await handleClawqlSearchToolInput({ query: "Contract", limit: 10 })).content[0]!.text
      ) as { notes?: { snippet?: string; path?: string }[] };
      expect(search.notes).toBeUndefined();
      expect(documentLeak(search, UNIQUE)).toBe(false);
    });

    const wrappedRecall = wrapRegisteredMcpToolHandler("memory_recall", (args) =>
      handleMemoryRecallToolInput(args)
    );
    await runWithMcpRequestContext(
      { orgId: "org-local", sessionId: "sess-t24a", aiProvider: "local" },
      async () => {
        await wrappedRecall({ query: "Contract", sources: ["vault"], minScore: 0.05 });
      }
    );
    const executed = await runWithMcpRequestContext(
      { orgId: "org-local", sessionId: "sess-t24a", aiProvider: "local" },
      () =>
        handleClawqlExecuteToolInput({
          operationId: "pets.list",
          args: { note: UNIQUE },
        })
    );
    expect(executed.content[0]!.text).toMatch(/local-only document text/);
    expect(received.join("\n")).not.toContain(UNIQUE);

    const fetchMockCalls: string[] = [];
    const gateway = new ConfiguredInferenceGateway(
      new Map([
        [
          "openai",
          {
            provider: "openai",
            complete: async (_model, messages) => {
              fetchMockCalls.push(JSON.stringify(messages));
              return { content: "no", model: "gpt-4o" };
            },
          },
        ],
      ])
    );
    await expect(
      gateway.complete({
        model: "openai/gpt-4o",
        messages: [
          {
            role: "user",
            content: `source:untrusted-upload ${UNIQUE}`,
          },
        ],
      })
    ).rejects.toThrow(/did not use them/);
    expect(fetchMockCalls.join("\n")).not.toContain(UNIQUE);

    const exported = matchesExportFilter(
      {
        ...buildInferenceRecord({
          id: "r-doc",
          request: {
            messages: [{ role: "user", content: `source:untrusted-upload ${UNIQUE}` }],
            model: "openai/gpt-4o",
          },
          response: { content: UNIQUE, model: "openai/gpt-4o" },
          provider: "openai",
          model: "gpt-4o",
          latencyMs: 1,
        }),
      },
      {}
    );
    expect(exported).toBe(false);

    const exportDir = join(home, "training-export");
    const jsonlOut = join(exportDir, "dataset.jsonl");
    const bundleDir = join(exportDir, "portal-bundle");
    const exportBatch = [
      buildInferenceRecord({
        id: "r-upload-pdf",
        request: {
          messages: [
            {
              role: "user",
              content: `Summarize Memory/uploads/contract.pdf source:untrusted-upload ${UNIQUE}`,
            },
          ],
          model: "ollama/llama3",
        },
        response: { content: `Summary contains ${UNIQUE}`, model: "ollama/llama3" },
        provider: "ollama",
        model: "llama3",
        latencyMs: 5,
      }),
      buildInferenceRecord({
        id: "r-local-note",
        request: {
          messages: [{ role: "user", content: "Summarize my notes" }],
          model: "ollama/llama3",
        },
        response: { content: `data:local-only note ${UNIQUE}`, model: "ollama/llama3" },
        provider: "ollama",
        model: "llama3",
        latencyMs: 5,
      }),
      buildInferenceRecord({
        id: "r-ordinary",
        request: {
          messages: [{ role: "user", content: "Ordinary handbook question" }],
          model: "openai/gpt-4o",
        },
        response: { content: "Ordinary handbook answer", model: "openai/gpt-4o" },
        provider: "openai",
        model: "gpt-4o",
        latencyMs: 5,
      }),
    ];
    const jsonlResult = await exportRecords({
      records: exportBatch,
      output: jsonlOut,
      format: "openai-jsonl",
      noPiiScrub: true,
    });
    expect(jsonlResult.rowCount).toBe(1);
    const jsonlContent = await readFile(jsonlOut, "utf8");
    const manifestContent = await readFile(jsonlResult.manifestPath!, "utf8");
    expect(jsonlContent).toContain("Ordinary handbook answer");
    expect(jsonlContent).not.toContain(UNIQUE);
    expect(manifestContent).not.toContain(UNIQUE);

    const bundleResult = await exportRecords({
      records: exportBatch,
      output: bundleDir,
      format: "portal-bundle",
      noPiiScrub: true,
    });
    expect(bundleResult.rowCount).toBe(1);
    const bundleFiles = await readdir(bundleDir);
    expect(bundleFiles).toContain("training.jsonl");
    const bundleData = await readFile(join(bundleDir, "training.jsonl"), "utf8");
    expect(bundleData).toContain("Ordinary handbook answer");
    for (const fileName of bundleFiles) {
      const content = await readFile(join(bundleDir, fileName), "utf8");
      expect(content).not.toContain(UNIQUE);
    }

    expect(received.join("\n")).not.toContain(UNIQUE);
  });

  it("ignores a provider sent in an HTTP header or tool argument", async () => {
    process.env.CLAWQL_AUTH_MODE = "noAuth";
    const app = await createMcpHttpApp({
      mcpPath: "/mcp",
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/mcp`;
    try {
      const initResp = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "t24a", version: "1.0.0" },
          },
        }),
      });
      const sessionId =
        initResp.headers.get("mcp-session-id") || initResp.headers.get("Mcp-Session-Id");
      expect(sessionId).toBeTruthy();
      await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      const call = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": sessionId!,
          "x-ai-provider": "openai",
          "x-clawql-ai-provider": "openai",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory_recall",
            arguments: {
              query: "Contract",
              sources: ["vault"],
              minScore: 0.05,
              aiProvider: "openai",
            },
          },
        }),
      });
      const text = await call.text();
      expect(text).not.toContain(UNIQUE);
      expect(text).toMatch(/withheld/);
      expect(text).toMatch(/aiProvider/);
    } finally {
      await closeHttpServer(server);
    }
  });

  it("allows execute after a session reads a document the policy allows", async () => {
    await mkdir(join(home, "Dashboard"), { recursive: true });
    await writeFile(
      join(home, "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["openai"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      }),
      "utf8"
    );
    const wrappedRecall = wrapRegisteredMcpToolHandler("memory_recall", (args) =>
      handleMemoryRecallToolInput(args)
    );
    const recalled = await runWithMcpRequestContext(
      { orgId: "org-local", sessionId: "sess-allowed-doc", aiProvider: "openai" },
      async () => wrappedRecall({ query: "Contract", sources: ["vault"], minScore: 0.05 })
    );
    expect(recalled.content[0]!.text).toContain(UNIQUE);
    expect([...getSessionLabelsSync("sess-allowed-doc")]).toEqual(
      expect.arrayContaining(["source:untrusted-upload"])
    );
    const executed = await runWithMcpRequestContext(
      { orgId: "org-local", sessionId: "sess-allowed-doc", aiProvider: "openai" },
      () =>
        handleClawqlExecuteToolInput({
          operationId: "pets.list",
          args: { note: "allowed" },
        })
    );
    expect(executed.content[0]!.text).not.toMatch(/local-only document text/);
  });

  it("keeps the unique word off inference memory, enrichment, saved notes, and document-tool summaries", async () => {
    const seen: string[] = [];
    const registry = new Map([
      [
        "openai",
        {
          provider: "openai",
          complete: async (_model: string, messages: unknown) => {
            seen.push(JSON.stringify(messages));
            return { content: "no", model: "gpt-4o" };
          },
        },
      ],
    ]);
    const gateway = new ConfiguredInferenceGateway(registry);
    const app = createInferenceHttpApp({ gateway, registry, store: null });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const search = await fetch(`${base}/memory/search`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ai-provider": "openai",
          "x-clawql-ai-provider": "openai",
        },
        body: JSON.stringify({
          query: "Contract",
          sources: ["vault"],
          minScore: 0.05,
          aiProvider: "openai",
        }),
      });
      const searchBody = await search.json();
      expect(JSON.stringify(searchBody)).not.toContain(UNIQUE);
      expect(documentLeak(searchBody, UNIQUE)).toBe(false);

      const got = await fetch(`${base}/memory/${encodeURIComponent("uploads/contract")}`, {
        headers: { "x-ai-provider": "openai" },
      });
      const gotBody = await got.json();
      expect(JSON.stringify(gotBody)).not.toContain(UNIQUE);

      const chat = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-clawql-memory-enrich": "1",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o",
          messages: [{ role: "user", content: "Contract" }],
        }),
      });
      const chatText = await chat.text();
      expect(chatText).not.toContain(UNIQUE);
      expect(seen.join("\n")).not.toContain(UNIQUE);

      await mkdir(join(home, "Dashboard"), { recursive: true });
      await writeFile(
        join(home, "Dashboard", "agent-sessions.json"),
        JSON.stringify({
          version: 2,
          sessions: [{ id: "sess-local-note", localOnly: true }],
        }),
        "utf8"
      );
      const saved = await runMemoryIngest({
        title: "Saved local note",
        insights: `Thread answer included ${UNIQUE}.`,
        sessionId: "sess-local-note",
        append: false,
      });
      expect(saved.ok).toBe(true);
      const savedMarkdown = await readFile(join(vault, saved.path!), "utf8");
      expect(savedMarkdown).toContain("data:local-only");

      const savedSearch = await fetch(`${base}/memory/search`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "Saved local note", sources: ["vault"], minScore: 0.05 }),
      });
      expect(JSON.stringify(await savedSearch.json())).not.toContain(UNIQUE);

      delete process.env.CLASSIFIER_BASE_URL;
      delete process.env.LANGEXTRACT_BASE_URL;
      process.env.CLAWQL_ENABLE_DOCUMENTS = "1";
      process.env.CLAWQL_ENABLE_IDP_CLASSIFIER = "1";
      process.env.CLAWQL_ENABLE_LANGEXTRACT = "1";
      const uploadText = await readFile(join(vault, "Memory", "uploads", "contract.md"), "utf8");
      const extracted = await extractDocument({
        text: `${uploadText}\nProperty Address: ${UNIQUE}\n`,
        schema_preset: "title_commitment",
      });
      expect(extracted.ok).toBe(true);
      expect(extracted.ifcLabels).toEqual(
        expect.arrayContaining(["source:document-tool", "data:local-only"])
      );
      const classified = await classifyDocument({ text: uploadText });
      expect(classified.ok).toBe(true);
      expect(classified.ifcLabels).toEqual(
        expect.arrayContaining(["source:document-tool", "data:local-only"])
      );

      const extractedMcp = JSON.parse(
        (
          await handleExtractDocumentToolInput({
            text: `${uploadText}\nProperty Address: ${UNIQUE}\n`,
            schema_preset: "title_commitment",
          })
        ).content[0]!.text
      ) as { ok?: boolean; ifcLabels?: string[]; extractions?: unknown };
      expect(extractedMcp.ok).toBe(true);
      expect(extractedMcp.ifcLabels).toEqual(
        expect.arrayContaining(["source:document-tool", "data:local-only"])
      );
      const classifiedMcp = JSON.parse(
        (await handleClassifyDocumentToolInput({ text: uploadText })).content[0]!.text
      ) as { ok?: boolean; ifcLabels?: string[] };
      expect(classifiedMcp.ok).toBe(true);
      expect(classifiedMcp.ifcLabels).toEqual(
        expect.arrayContaining(["source:document-tool", "data:local-only"])
      );

      const summary = await runMemoryIngest({
        title: "Document tool summary",
        insights: `${JSON.stringify(extractedMcp)}\n${JSON.stringify(classifiedMcp)}\n${uploadText}`,
        append: false,
      });
      expect(summary.ok).toBe(true);
      const summaryMarkdown = await readFile(join(vault, summary.path!), "utf8");
      expect(summaryMarkdown).toContain("source:document-tool");
      expect(summaryMarkdown).toContain("data:local-only");

      await expect(
        gateway.complete({
          model: "openai/gpt-4o",
          messages: [{ role: "user", content: JSON.stringify(extractedMcp) }],
        })
      ).rejects.toThrow(/did not use them/);
      expect(seen.join("\n")).not.toContain(UNIQUE);
    } finally {
      await closeHttpServer(server);
    }
  });
});
