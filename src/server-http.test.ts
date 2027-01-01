import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordNativeGraphqlExecute, resetNativeProtocolMetricsForTests } from "clawql-api";
import { resetMemoryDbArtifactCachesForTests } from "clawql-memory";
import { syncMemoryDbFromDocuments } from "clawql-memory/db/memory-db";
import { disposeClawqlApi, resetClawqlApiForTests } from "./composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "./composition/gateway-auth.js";
import { getClawqlOptionalToolFlags, resetSpecCache } from "clawql-api";
import { createMcpHttpApp, type CreateMcpHttpAppOptions } from "./server-http.js";
import { resetSchemaFieldCache } from "./mcp/tools.js";
import { instanceSpecWith } from "./host/server-stdio-env.js";

/** Optional-flag / webhook HTTP tests — cold `loadSpec()` is unnecessary and flaky on CI. */
const FAST_HTTP_APP_OPTS: CreateMcpHttpAppOptions = {
  skipSpecPreload: true,
  skipGraphqlAttach: true,
};

/** Drop vault writers then rm — healthz/cuckoo can still flush after the HTTP server closes. */
async function rmTempVaultDir(dir: string): Promise<void> {
  await disposeClawqlApi().catch(() => undefined);
  resetClawqlApiForTests();
  resetMemoryDbArtifactCachesForTests();
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EBUSY") throw err;
      await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
    }
  }
  await rm(dir, { recursive: true, force: true });
}

/** GraphQL route tests need in-process `/graphql` mounted (slower startup). */
const GRAPHQL_HTTP_APP_OPTS: CreateMcpHttpAppOptions = { skipSpecPreload: true };

/**
 * Close the HTTP server without hanging the Vitest worker: undici/fetch can leave
 * keep-alive sockets open; `close()` alone may wait indefinitely. Destroying
 * connections first avoids EnvironmentTeardownError (RPC pending onUserConsoleLog).
 */
function closeHttpServer(server: Server): Promise<void> {
  return Promise.race([
    new Promise<void>((resolve, reject) => {
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        setImmediate(() => resolve());
      });
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

/** MCP SDK client.close() can hang when a prior timed-out test left SSE sockets open. */
async function closeMcpClient(client: { close(): Promise<void> }): Promise<void> {
  await Promise.race([client.close(), new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
}

const STREAMABLE_HTTP_TEST_TIMEOUT_MS = 45_000;

const here = dirname(fileURLToPath(import.meta.url));
const minimalSpec = join(here, "test-utils/fixtures/minimal-petstore.json");

describe("server-http", { timeout: STREAMABLE_HTTP_TEST_TIMEOUT_MS }, () => {
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-sqljs-warm-"));
    const prevAllow = process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
    const prevBackend = process.env.CLAWQL_VECTOR_BACKEND;
    try {
      // Warm sql.js only — do not download local embedding weights in beforeAll.
      process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
      process.env.CLAWQL_VECTOR_BACKEND = "off";
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
      await syncMemoryDbFromDocuments(dir, [{ path: "warm.md", text: "# warm\n", mtimeMs: 0 }]);
    } finally {
      if (prevAllow === undefined) delete process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
      else process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = prevAllow;
      if (prevBackend === undefined) delete process.env.CLAWQL_VECTOR_BACKEND;
      else process.env.CLAWQL_VECTOR_BACKEND = prevBackend;
      delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      await rm(dir, { recursive: true, force: true });
      resetMemoryDbArtifactCachesForTests();
    }
  }, 30_000);

  beforeEach(() => {
    saved.CLAWQL_SPEC_PATH = process.env.CLAWQL_SPEC_PATH;
    saved.CLAWQL_PROVIDER = process.env.CLAWQL_PROVIDER;
    saved.CLAWQL_SPEC_PATHS = process.env.CLAWQL_SPEC_PATHS;
    saved.CLAWQL_BUNDLED_PROVIDERS = process.env.CLAWQL_BUNDLED_PROVIDERS;
    saved.CLAWQL_CORS_ALLOW_ORIGIN = process.env.CLAWQL_CORS_ALLOW_ORIGIN;
    saved.CLAWQL_HTTP_GRAPHQL = process.env.CLAWQL_HTTP_GRAPHQL;
    process.env.CLAWQL_SPEC_PATH = minimalSpec;
    delete process.env.CLAWQL_PROVIDER;
    delete process.env.CLAWQL_SPEC_PATHS;
    delete process.env.CLAWQL_BUNDLED_PROVIDERS;
    delete process.env.CLAWQL_CORS_ALLOW_ORIGIN;
    delete process.env.CLAWQL_HTTP_GRAPHQL;
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    resetMemoryDbArtifactCachesForTests();
  });

  afterEach(() => {
    for (const key of Object.keys(saved)) {
      const v = saved[key as keyof typeof saved];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
    resetMemoryDbArtifactCachesForTests();
  });

  async function withHttpServer(
    run: (baseUrl: string) => Promise<void>,
    appOptions: CreateMcpHttpAppOptions = FAST_HTTP_APP_OPTS
  ): Promise<void> {
    const flags = getClawqlOptionalToolFlags();
    const app = await createMcpHttpApp({
      mcpPath: "/mcp",
      host: "127.0.0.1",
      ...appOptions,
      optionalFlagsSnapshot: appOptions.optionalFlagsSnapshot ?? {
        enableHitlLabelStudio: flags.enableHitlLabelStudio,
        enableConeshare: flags.enableConeshare,
        enableLangfuseEval: flags.enableLangfuseEval,
      },
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      await run(baseUrl);
    } finally {
      await closeHttpServer(server);
    }
  }

  function resetOptionalToolHttpTestState(options?: { enableDocuments?: boolean }): void {
    if (options?.enableDocuments === true) {
      process.env.CLAWQL_ENABLE_DOCUMENTS = "1";
    } else {
      process.env.CLAWQL_ENABLE_DOCUMENTS = "0";
    }
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
  }

  it("POST /graphql returns schema introspection", async () => {
    process.env.CLAWQL_HTTP_GRAPHQL = "1";
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "{ __schema { queryType { name } } }",
        }),
      });
      expect(res.ok).toBe(true);
      const body = (await res.json()) as {
        data?: { __schema?: { queryType?: { name?: string } } };
      };
      expect(body.data?.__schema?.queryType?.name).toBeTruthy();
    }, GRAPHQL_HTTP_APP_OPTS);
  });

  it("accepts JSON bodies over default Express ~100kb limit (large execute / GraphQL payloads)", async () => {
    process.env.CLAWQL_HTTP_GRAPHQL = "1";
    await withHttpServer(async (base) => {
      const pad = "x".repeat(120_000);
      const res = await fetch(`${base}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: "{ __typename }",
          variables: { pad },
        }),
      });
      expect(res.status).not.toBe(413);
    }, GRAPHQL_HTTP_APP_OPTS);
  });

  it("GET /healthz returns bare liveness", async () => {
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/healthz`);
      expect(res.ok).toBe(true);
      const body = (await res.json()) as {
        status: string;
        endpoint?: string;
      };
      expect(body.status).toBe("ok");
      expect(body.endpoint).toBeUndefined();
    });
  });

  it("GET /health returns detailed status behind gateway auth", async () => {
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/health`);
      expect(res.ok).toBe(true);
      const body = (await res.json()) as {
        status: string;
        endpoint: string;
      };
      expect(body.status).toBe("ok");
      expect(body.endpoint).toBe("/mcp");
    });
  });

  it("GET /metrics returns Prometheus native-protocol metrics", async () => {
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/metrics`);
      expect(res.ok).toBe(true);
      expect(res.headers.get("content-type")).toMatch(/text\/plain/);
      const text = await res.text();
      expect(text).toContain("# HELP clawql_native_protocol_graphql_merge_operations");
      expect(text).toContain("# HELP clawql_native_protocol_grpc_execute_total");
      expect(text).toContain("# HELP clawql_audit_append_total");
      expect(text).toContain("# HELP clawql_audit_buffer_entries");
    });
  });

  it("GET /metrics is not mounted when CLAWQL_ENABLE_HTTP_METRICS=0", async () => {
    const saved = process.env.CLAWQL_ENABLE_HTTP_METRICS;
    process.env.CLAWQL_ENABLE_HTTP_METRICS = "0";
    try {
      await withHttpServer(async (base) => {
        const res = await fetch(`${base}/metrics`);
        expect(res.status).toBe(404);
      });
    } finally {
      if (saved === undefined) delete process.env.CLAWQL_ENABLE_HTTP_METRICS;
      else process.env.CLAWQL_ENABLE_HTTP_METRICS = saved;
    }
  });

  it("GET /health includes nativeProtocolMetrics when CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS=1", async () => {
    const saved = process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS;
    process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS = "1";
    resetNativeProtocolMetricsForTests();
    try {
      await withHttpServer(async (base) => {
        const res = await fetch(`${base}/health`);
        expect(res.ok).toBe(true);
        const body = (await res.json()) as {
          status?: string;
          nativeProtocolMetrics?: Record<string, unknown>;
        };
        expect(body.status).toBe("ok");
        expect(body.nativeProtocolMetrics).toEqual({
          graphqlMergedOperations: 0,
          grpcMergedOperations: 0,
          graphqlExecuteOk: 0,
          graphqlExecuteErr: 0,
          grpcExecuteOk: 0,
          grpcExecuteErr: 0,
          graphqlBySource: {},
          grpcBySource: {},
        });
      }, FAST_HTTP_APP_OPTS);
    } finally {
      if (saved === undefined) delete process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS;
      else process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS = saved;
    }
  });

  it("GET /health nativeProtocolMetrics reflects in-process counters after recordNativeGraphqlExecute", async () => {
    const saved = process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS;
    process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS = "1";
    resetNativeProtocolMetricsForTests();
    try {
      await withHttpServer(async (base) => {
        recordNativeGraphqlExecute(true, "vitest-gql-source");
        const res = await fetch(`${base}/health`);
        expect(res.ok).toBe(true);
        const body = (await res.json()) as {
          nativeProtocolMetrics?: {
            graphqlExecuteOk?: number;
            graphqlBySource?: Record<string, { executeOk: number }>;
          };
        };
        expect(body.nativeProtocolMetrics?.graphqlExecuteOk).toBe(1);
        expect(body.nativeProtocolMetrics?.graphqlBySource?.["vitest-gql-source"]?.executeOk).toBe(
          1
        );
      }, FAST_HTTP_APP_OPTS);
    } finally {
      if (saved === undefined) delete process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS;
      else process.env.CLAWQL_HEALTHZ_NATIVE_PROTOCOL_METRICS = saved;
      resetNativeProtocolMetricsForTests();
    }
  });

  it("GET /health optional merkle when CLAWQL_HEALTHZ_MEMORY_ARTIFACTS=1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-hz-"));
    const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    const savedMerkle = process.env.CLAWQL_MERKLE_ENABLED;
    const savedHz = process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS;
    const savedAllowKw = process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
    const savedVec = process.env.CLAWQL_VECTOR_BACKEND;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_MERKLE_ENABLED = "1";
    process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS = "1";
    // Avoid HuggingFace MiniLM downloads (429) in CI unit tests.
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    await mkdir(join(dir, "Memory"), { recursive: true });
    await writeFile(join(dir, "Memory/a.md"), "# A\n", "utf8");
    const text = await readFile(join(dir, "Memory/a.md"), "utf8");
    await syncMemoryDbFromDocuments(dir, [{ path: "Memory/a.md", text, mtimeMs: 1 }]);
    try {
      await withHttpServer(async (base) => {
        const res = await fetch(`${base}/health`);
        expect(res.ok).toBe(true);
        const body = (await res.json()) as { merkleSnapshot?: { rootHex: string } };
        expect(body.merkleSnapshot?.rootHex).toMatch(/^[0-9a-f]{64}$/);
      }, FAST_HTTP_APP_OPTS);
    } finally {
      if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
      if (savedMerkle === undefined) delete process.env.CLAWQL_MERKLE_ENABLED;
      else process.env.CLAWQL_MERKLE_ENABLED = savedMerkle;
      if (savedHz === undefined) delete process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS;
      else process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS = savedHz;
      if (savedAllowKw === undefined) delete process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
      else process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = savedAllowKw;
      if (savedVec === undefined) delete process.env.CLAWQL_VECTOR_BACKEND;
      else process.env.CLAWQL_VECTOR_BACKEND = savedVec;
      await rmTempVaultDir(dir);
    }
  });

  it("GET /health includes cuckoo metrics when CLAWQL_HEALTHZ_MEMORY_ARTIFACTS and Cuckoo enabled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-hz-"));
    const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    const savedCuckoo = process.env.CLAWQL_CUCKOO_ENABLED;
    const savedHz = process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS;
    const savedAllowKw = process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
    const savedVec = process.env.CLAWQL_VECTOR_BACKEND;
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_CUCKOO_ENABLED = "1";
    process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS = "1";
    // Avoid HuggingFace MiniLM downloads (429) in CI unit tests.
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    await mkdir(join(dir, "Memory"), { recursive: true });
    await writeFile(join(dir, "Memory/a.md"), "# A\n", "utf8");
    const text = await readFile(join(dir, "Memory/a.md"), "utf8");
    await syncMemoryDbFromDocuments(dir, [{ path: "Memory/a.md", text, mtimeMs: 1 }]);
    try {
      await withHttpServer(async (base) => {
        const res = await fetch(`${base}/health`);
        expect(res.ok).toBe(true);
        const body = (await res.json()) as {
          cuckooMembershipArtifactsEnabled?: boolean;
          cuckooMetrics?: { rebuildCount: number };
          cuckooFilterPersistedAt?: string;
        };
        expect(body.cuckooMembershipArtifactsEnabled).toBe(true);
        expect(body.cuckooMetrics?.rebuildCount).toBeGreaterThanOrEqual(1);
        expect(body.cuckooFilterPersistedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
      }, FAST_HTTP_APP_OPTS);
    } finally {
      if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
      if (savedCuckoo === undefined) delete process.env.CLAWQL_CUCKOO_ENABLED;
      else process.env.CLAWQL_CUCKOO_ENABLED = savedCuckoo;
      if (savedHz === undefined) delete process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS;
      else process.env.CLAWQL_HEALTHZ_MEMORY_ARTIFACTS = savedHz;
      if (savedAllowKw === undefined) delete process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY;
      else process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = savedAllowKw;
      if (savedVec === undefined) delete process.env.CLAWQL_VECTOR_BACKEND;
      else process.env.CLAWQL_VECTOR_BACKEND = savedVec;
      await rmTempVaultDir(dir);
    }
  });

  it("POST /mcp initialize allocates mcp-session-id", async () => {
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "vitest", version: "1.0.0" },
          },
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.headers.get("mcp-session-id")).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      );
    });
  });

  it("POST /mcp without session rejects non-initialize", async () => {
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  it("OPTIONS /mcp returns 204 when CLAWQL_CORS_ALLOW_ORIGIN=*", async () => {
    process.env.CLAWQL_CORS_ALLOW_ORIGIN = "*";
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/mcp`, { method: "OPTIONS" });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Access-Control-Expose-Headers") ?? "").toMatch(/mcp-session-id/i);
    });
  });

  it("POST /mcp initialize includes CORS headers when CLAWQL_CORS_ALLOW_ORIGIN=*", async () => {
    process.env.CLAWQL_CORS_ALLOW_ORIGIN = "*";
    await withHttpServer(async (base) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "vitest", version: "1.0.0" },
          },
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    });
  });

  it(
    "streamable HTTP listTools includes sandbox_exec when instance sandbox.enabled",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-sandbox-"));
      const savedInstance = process.env.CLAWQL_INSTANCE_SPEC;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      process.env.CLAWQL_INSTANCE_SPEC = instanceSpecWith({ sandbox: { enabled: true } });
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-sandbox", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("sandbox_exec")).toBe(true);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedInstance === undefined) delete process.env.CLAWQL_INSTANCE_SPEC;
        else process.env.CLAWQL_INSTANCE_SPEC = savedInstance;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "streamable HTTP listTools includes notify when instance automation.notify.enabled (#140)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-notify-"));
      const savedInstance = process.env.CLAWQL_INSTANCE_SPEC;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      process.env.CLAWQL_INSTANCE_SPEC = instanceSpecWith({
        automation: { notify: { enabled: true } },
      });
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-notify", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("notify")).toBe(true);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedInstance === undefined) delete process.env.CLAWQL_INSTANCE_SPEC;
        else process.env.CLAWQL_INSTANCE_SPEC = savedInstance;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "streamable HTTP listTools includes knowledge_search_onyx when documents.onyx.enabled (#144)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-onyx-"));
      const savedInstance = process.env.CLAWQL_INSTANCE_SPEC;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      process.env.CLAWQL_INSTANCE_SPEC = instanceSpecWith({
        documents: { enabled: true, onyx: { enabled: true } },
      });
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState({ enableDocuments: true });
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-onyx", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("knowledge_search_onyx")).toBe(true);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedInstance === undefined) delete process.env.CLAWQL_INSTANCE_SPEC;
        else process.env.CLAWQL_INSTANCE_SPEC = savedInstance;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "streamable HTTP listTools hides ouroboros_* / clawql_think by default (8.0 demotion)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-ouroboros-"));
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      delete process.env.CLAWQL_ENABLE_OUROBOROS;
      delete process.env.CLAWQL_ENABLE_OUROBOROS_TOOLS;
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-ouroboros", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("ouroboros_create_seed_from_document")).toBe(false);
            expect(names.has("ouroboros_run_evolutionary_loop")).toBe(false);
            expect(names.has("ouroboros_get_lineage_status")).toBe(false);
            expect(names.has("ouroboros_measure_drift")).toBe(false);
            expect(names.has("clawql_think")).toBe(false);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "streamable HTTP listTools includes ouroboros_* / clawql_think when CLAWQL_ENABLE_OUROBOROS_TOOLS=1 or instance ouroboros.enabled",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-ouroboros-on-"));
      const savedInstance = process.env.CLAWQL_INSTANCE_SPEC;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      process.env.CLAWQL_INSTANCE_SPEC = instanceSpecWith({ ouroboros: { enabled: true } });
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-ouroboros-on", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("ouroboros_create_seed_from_document")).toBe(true);
            expect(names.has("ouroboros_run_evolutionary_loop")).toBe(true);
            expect(names.has("ouroboros_get_lineage_status")).toBe(true);
            expect(names.has("ouroboros_measure_drift")).toBe(true);
            expect(names.has("clawql_think")).toBe(true);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedInstance === undefined) delete process.env.CLAWQL_INSTANCE_SPEC;
        else process.env.CLAWQL_INSTANCE_SPEC = savedInstance;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "streamable HTTP listTools includes hitl_enqueue_label_studio when hitlLabelStudio.enabled (#228)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-hitl-"));
      const savedInstance = process.env.CLAWQL_INSTANCE_SPEC;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      process.env.CLAWQL_INSTANCE_SPEC = instanceSpecWith({
        automation: { hitlLabelStudio: { enabled: true } },
      });
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const { StreamableHTTPClientTransport } =
            await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
          const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
          const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
          const client = new Client({ name: "vitest-http-hitl", version: "1.0.0" }, {});
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            const names = new Set(tools.map((t) => t.name));
            expect(names.has("hitl_enqueue_label_studio")).toBe(true);
          } finally {
            await closeMcpClient(client);
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedInstance === undefined) delete process.env.CLAWQL_INSTANCE_SPEC;
        else process.env.CLAWQL_INSTANCE_SPEC = savedInstance;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /hitl/label-studio/webhook returns 401 when token mismatch (#228)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-hitl-wh-"));
      const savedHitl = process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      const savedTok = process.env.CLAWQL_HITL_WEBHOOK_TOKEN;
      process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO = "1";
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      process.env.CLAWQL_HITL_WEBHOOK_TOKEN = "expected-secret";
      delete process.env.NODE_ENV;
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/hitl/label-studio/webhook`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer wrong",
            },
            body: JSON.stringify({ task: { id: 1, data: {} } }),
          });
          expect(res.status).toBe(401);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedHitl === undefined) delete process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO;
        else process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO = savedHitl;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        if (savedTok === undefined) delete process.env.CLAWQL_HITL_WEBHOOK_TOKEN;
        else process.env.CLAWQL_HITL_WEBHOOK_TOKEN = savedTok;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /hitl/label-studio/webhook returns 503 in production without webhook token (#228)",
    async () => {
      const vaultDir = mkdtempSync(join(tmpdir(), "clawql-http-hitl-prod-"));
      const savedHitl = process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO;
      const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
      const savedTok = process.env.CLAWQL_HITL_WEBHOOK_TOKEN;
      const savedNodeEnv = process.env.NODE_ENV;
      process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO = "1";
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vaultDir;
      await mkdir(join(vaultDir, "Memory"), { recursive: true });
      delete process.env.CLAWQL_HITL_WEBHOOK_TOKEN;
      process.env.NODE_ENV = "production";
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/hitl/label-studio/webhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          expect(res.status).toBe(503);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
        if (savedHitl === undefined) delete process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO;
        else process.env.CLAWQL_ENABLE_HITL_LABEL_STUDIO = savedHitl;
        if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
        else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
        if (savedTok === undefined) delete process.env.CLAWQL_HITL_WEBHOOK_TOKEN;
        else process.env.CLAWQL_HITL_WEBHOOK_TOKEN = savedTok;
        if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = savedNodeEnv;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /idp/coneshare/webhook returns 401 when token mismatch",
    async () => {
      const savedConeshare = process.env.CLAWQL_ENABLE_CONESHARE;
      const savedTok = process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN;
      process.env.CLAWQL_ENABLE_CONESHARE = "1";
      process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN = "expected-secret";
      delete process.env.NODE_ENV;
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/idp/coneshare/webhook`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer wrong",
            },
            body: JSON.stringify({ event: "viewer_joined", share_link_id: "sl-1" }),
          });
          expect(res.status).toBe(401);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        if (savedConeshare === undefined) delete process.env.CLAWQL_ENABLE_CONESHARE;
        else process.env.CLAWQL_ENABLE_CONESHARE = savedConeshare;
        if (savedTok === undefined) delete process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN;
        else process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN = savedTok;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /idp/coneshare/webhook returns 503 in production without webhook token",
    async () => {
      const savedConeshare = process.env.CLAWQL_ENABLE_CONESHARE;
      const savedTok = process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN;
      const savedNodeEnv = process.env.NODE_ENV;
      process.env.CLAWQL_ENABLE_CONESHARE = "1";
      delete process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN;
      process.env.NODE_ENV = "production";
      resetOptionalToolHttpTestState();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/idp/coneshare/webhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          expect(res.status).toBe(503);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        if (savedConeshare === undefined) delete process.env.CLAWQL_ENABLE_CONESHARE;
        else process.env.CLAWQL_ENABLE_CONESHARE = savedConeshare;
        if (savedTok === undefined) delete process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN;
        else process.env.CLAWQL_CONESHARE_WEBHOOK_TOKEN = savedTok;
        if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = savedNodeEnv;
        resetSpecCache();
        resetSchemaFieldCache();
        resetClawqlApiForTests();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /observability/langfuse/webhook returns 401 when token mismatch (#250)",
    async () => {
      const savedLangfuse = process.env.CLAWQL_ENABLE_LANGFUSE_EVAL;
      const savedTok = process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN;
      process.env.CLAWQL_ENABLE_LANGFUSE_EVAL = "1";
      process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN = "expected-secret";
      delete process.env.NODE_ENV;
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/observability/langfuse/webhook`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer wrong",
            },
            body: JSON.stringify({ value: 0.5 }),
          });
          expect(res.status).toBe(401);
        });
      } finally {
        if (savedLangfuse === undefined) delete process.env.CLAWQL_ENABLE_LANGFUSE_EVAL;
        else process.env.CLAWQL_ENABLE_LANGFUSE_EVAL = savedLangfuse;
        if (savedTok === undefined) delete process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN;
        else process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN = savedTok;
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /observability/langfuse/webhook returns 503 in production without webhook token (#250)",
    async () => {
      const savedLangfuse = process.env.CLAWQL_ENABLE_LANGFUSE_EVAL;
      const savedTok = process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN;
      const savedNodeEnv = process.env.NODE_ENV;
      process.env.CLAWQL_ENABLE_LANGFUSE_EVAL = "1";
      delete process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN;
      process.env.NODE_ENV = "production";
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/observability/langfuse/webhook`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: 0.9 }),
          });
          expect(res.status).toBe(503);
        });
      } finally {
        if (savedLangfuse === undefined) delete process.env.CLAWQL_ENABLE_LANGFUSE_EVAL;
        else process.env.CLAWQL_ENABLE_LANGFUSE_EVAL = savedLangfuse;
        if (savedTok === undefined) delete process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN;
        else process.env.CLAWQL_LANGFUSE_WEBHOOK_TOKEN = savedTok;
        if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = savedNodeEnv;
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /mcp returns 401 when CLAWQL_AUTH_MODE=apiKey and key is missing",
    async () => {
      const savedMode = process.env.CLAWQL_AUTH_MODE;
      const savedKey = process.env.CLAWQL_API_KEY;
      process.env.CLAWQL_AUTH_MODE = "apiKey";
      process.env.CLAWQL_API_KEY = "secret-key";
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/mcp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", method: "initialize", params: {}, id: 1 }),
          });
          expect(res.status).toBe(401);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        if (savedMode === undefined) delete process.env.CLAWQL_AUTH_MODE;
        else process.env.CLAWQL_AUTH_MODE = savedMode;
        if (savedKey === undefined) delete process.env.CLAWQL_API_KEY;
        else process.env.CLAWQL_API_KEY = savedKey;
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "GW-11: a burst over the limit gets 429 with Retry-After for that key only, and the key works again after the wait",
    async () => {
      vi.stubEnv("CLAWQL_AUTH_MODE", "noAuth");
      vi.stubEnv("CLAWQL_MCP_TOOL_RATE_LIMIT_PER_MIN", "3");
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        await withHttpServer(async (base) => {
          const discover = (key: string) =>
            fetch(`${base}/mcp`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
              body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
            });
          const burst = await Promise.all(Array.from({ length: 5 }, () => discover("busy")));
          const statuses = burst.map((res) => res.status).sort();
          expect(statuses).toEqual([200, 200, 200, 429, 429]);
          const limited = burst.find((res) => res.status === 429)!;
          const retryAfter = Number(limited.headers.get("retry-after"));
          expect(retryAfter).toBeGreaterThan(0);
          expect(retryAfter).toBeLessThanOrEqual(60);
          expect(await limited.json()).toMatchObject({
            error: { message: "Rate limit exceeded", retryAfterSeconds: retryAfter },
          });
          expect((await discover("quiet")).status).toBe(200);

          const now = Date.now();
          const clock = vi.spyOn(Date, "now").mockImplementation(() => now + retryAfter * 1000 + 1);
          try {
            expect((await discover("busy")).status).toBe(200);
          } finally {
            clock.mockRestore();
          }
        }, FAST_HTTP_APP_OPTS);
      } finally {
        vi.unstubAllEnvs();
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it("answers 404 for a session it does not have, so clients start a new one", async () => {
    await withHttpServer(async (base) => {
      const sessionId = "00000000-0000-4000-8000-000000000000";
      for (const method of ["POST", "GET", "DELETE"]) {
        const res = await fetch(`${base}/mcp`, {
          method,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
          },
          body:
            method === "POST"
              ? JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })
              : undefined,
        });
        expect(res.status, method).toBe(404);
        expect(await res.json()).toMatchObject({ error: { code: -32001 } });
      }
    }, FAST_HTTP_APP_OPTS);
  });

  it(
    "POST /mcp accepts valid API key when CLAWQL_AUTH_MODE=apiKey",
    async () => {
      const savedMode = process.env.CLAWQL_AUTH_MODE;
      const savedKey = process.env.CLAWQL_API_KEY;
      process.env.CLAWQL_AUTH_MODE = "apiKey";
      process.env.CLAWQL_API_KEY = "secret-key";
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/mcp`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer secret-key",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              method: "initialize",
              params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "test", version: "0" },
              },
              id: 1,
            }),
          });
          expect(res.status).not.toBe(401);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        if (savedMode === undefined) delete process.env.CLAWQL_AUTH_MODE;
        else process.env.CLAWQL_AUTH_MODE = savedMode;
        if (savedKey === undefined) delete process.env.CLAWQL_API_KEY;
        else process.env.CLAWQL_API_KEY = savedKey;
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );

  it(
    "POST /mcp accepts inference virtual key without CLAWQL_API_KEY and sets tenant claims",
    async () => {
      const { createVirtualKey } = await import("clawql-inference");
      const { createInferenceVirtualKeyClaimsResolver } = await import("./server-http.js");
      const savedMode = process.env.CLAWQL_AUTH_MODE;
      const savedKey = process.env.CLAWQL_API_KEY;
      const savedHome = process.env.CLAWQL_HOME;
      const dir = await mkdtemp(join(tmpdir(), "clawql-mcp-vk-"));
      process.env.CLAWQL_AUTH_MODE = "apiKey";
      delete process.env.CLAWQL_API_KEY;
      process.env.CLAWQL_HOME = dir;
      resetSpecCache();
      resetSchemaFieldCache();
      try {
        const created = await createVirtualKey({ team: "acme-corp" }, process.env);
        const resolver = createInferenceVirtualKeyClaimsResolver(process.env);
        const claims = resolver(created.secret, {});
        expect(claims).not.toBeNull();
        if (claims && claims.ok) {
          expect(claims.claims.tenantId).toBe("acme-corp");
          expect(claims.claims.virtualKeyId).toBe(created.key.id);
        }

        await withHttpServer(async (base) => {
          const res = await fetch(`${base}/mcp`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${created.secret}`,
              "x-clawql-role": "admin",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              method: "initialize",
              params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "test", version: "0" },
              },
              id: 1,
            }),
          });
          expect(res.status).not.toBe(401);
        }, FAST_HTTP_APP_OPTS);
      } finally {
        if (savedMode === undefined) delete process.env.CLAWQL_AUTH_MODE;
        else process.env.CLAWQL_AUTH_MODE = savedMode;
        if (savedKey === undefined) delete process.env.CLAWQL_API_KEY;
        else process.env.CLAWQL_API_KEY = savedKey;
        if (savedHome === undefined) delete process.env.CLAWQL_HOME;
        else process.env.CLAWQL_HOME = savedHome;
        await rm(dir, { recursive: true, force: true });
        resetSpecCache();
        resetSchemaFieldCache();
      }
    },
    STREAMABLE_HTTP_TEST_TIMEOUT_MS
  );
});
