/**
 * Database connections that break while the gateway runs, and a WORM database that is down when it
 * starts. An `error` event that nobody handles ends a Node process, and fails this test run.
 * Skips when `CLAWQL_STATE_DATABASE_BOOTSTRAP_URL` is unset.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootProcessWormFromEnvEffect,
  getOrCreateWormOrgAuditKeyEffect,
  getProcessWormService,
  PostgresBackend,
  processWormBootState,
  retryProcessWormBootEffect,
  type WORMEntry,
} from "clawql-audit";
import {
  loadPendingExecution,
  parkMandateExecute,
  resetPendingPostgresPoolForTests,
} from "clawql-api";
import {
  getOrCreateOrgAuditKeyEffect,
  loadPostgresAuditChainRecords,
  readableErrorText,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
} from "clawql-core";
import { Effect, Result } from "effect";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  disposeProcessWormHostEffect,
  ensureProcessWormHostBootedEffect,
} from "../composition/process-worm-host.js";
import { createMcpHttpApp } from "./mcp-http-server.js";

const adminUrl = process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim();
const APP = "clawql-lost-connection-test";

const withParam = (raw: string, name: string, value: string) => {
  const url = new URL(raw);
  url.searchParams.set(name, value);
  return url.href;
};

const nextEntry = (tip: WORMEntry | null): WORMEntry => {
  const id = randomUUID();
  return {
    id,
    hash: id,
    prevHash: tip?.hash ?? "",
    chainIndex: (tip?.chainIndex ?? -1) + 1,
    writtenAt: new Date().toISOString(),
    timestamp: new Date().toISOString(),
    type: "SESSION_START",
    sessionId: "s",
  };
};

describe.skipIf(!adminUrl || !stateDatabaseUrl())("lost database connections", () => {
  const savedEnv = { ...process.env };
  const schema = `lost_connection_${randomUUID().slice(0, 8)}`;
  let admin: pg.Pool;
  let ownUrl = "";

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    ownUrl = withParam(
      withParam(adminUrl!, "application_name", APP),
      "options",
      `-c search_path=${schema}`
    );
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Effect.runPromise(disposeProcessWormHostEffect());
    await resetPendingPostgresPoolForTests();
    await resetStatePostgresPoolForTests();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  /** The detailed health answer of a gateway in this process. */
  async function health() {
    const app = await createMcpHttpApp({
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      skipMcpOAuth: true,
    });
    const server = createHttpServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    const body = (await response.json()) as { status: string; worm: Record<string, unknown> };
    server.closeAllConnections();
    server.close();
    expect(response.status).toBe(200);
    return body;
  }

  /** Breaks every connection again and again while `use` runs, then uses the pool once more. */
  async function breakWhile(use: () => Promise<unknown>): Promise<void> {
    await use();
    let failed = 0;
    let killed = 0;
    for (let round = 0; round < 15; round += 1) {
      const busy = Array.from({ length: 6 }, () => use().catch(() => (failed += 1)));
      const { rowCount } = await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1",
        [APP]
      );
      killed += rowCount ?? 0;
      await Promise.all(busy);
    }
    expect(killed).toBeGreaterThan(0);
    await vi.waitFor(async () => void (await use()), 5_000);
  }

  it("keeps running when WORM connections break", async () => {
    const store = new PostgresBackend({ connectionString: ownUrl });
    await breakWhile(() => Effect.runPromise(store.appendSealedFromTip(nextEntry)));
    await Effect.runPromise(store.close());
  }, 60_000);

  it("closes a WORM connection that gives no answer, and uses a new one", async () => {
    const target = new URL(ownUrl);
    const silent = { on: false };
    const sockets: Socket[] = [];
    const proxy = createServer((client) => {
      const server = connect(Number(target.port || 5432), target.hostname);
      sockets.push(client, server);
      const opened = sockets.length;
      for (const socket of [client, server]) socket.on("error", () => undefined);
      client.pipe(server);
      // Only the connection that was open when the database went silent stays silent.
      server.on("data", (data) => void (silent.on && opened === 2 ? null : client.write(data)));
      client.on("close", () => server.destroy());
    }).listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const url = new URL(ownUrl);
    url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const store = new PostgresBackend({
      connectionString: url.href,
      max: 1,
      queryTimeoutMs: 300,
    });
    const append = () => Effect.runPromise(store.appendSealedFromTip(nextEntry));
    await append();
    silent.on = true;
    await expect(append()).rejects.toThrow();
    await append();
    await Effect.runPromise(store.close());
    for (const socket of sockets) socket.destroy();
    proxy.close();
  }, 30_000);

  it("keeps running when approval connections break", async () => {
    process.env.CLAWQL_PENDING_STORE = "postgres";
    process.env.CLAWQL_PENDING_DATABASE_URL = ownUrl;
    const risk = { policy: "mandate", level: "MEDIUM", source: "override", reason: "t" } as const;
    await breakWhile(async () => {
      const { executionId } = await parkMandateExecute({
        operationId: "op",
        args: {},
        risk,
        orgId: "org-a",
      });
      await loadPendingExecution(executionId, undefined, "org-a");
    });
  }, 60_000);

  it("keeps running when state connections break", async () => {
    process.env.CLAWQL_STATE_DATABASE_URL = withParam(stateDatabaseUrl()!, "application_name", APP);
    await breakWhile(() => loadPostgresAuditChainRecords({ orgId: "org-a" }));
  }, 60_000);

  describe("before a company gets a new audit key", () => {
    const lookups = [
      [
        "entries of the company (console)",
        getOrCreateOrgAuditKeyEffect,
        "CLAWQL_WORM_POSTGRES_URL",
      ],
      ["entries of the company", getOrCreateWormOrgAuditKeyEffect, "CLAWQL_WORM_POSTGRES_URL"],
      ["its deletion", getOrCreateWormOrgAuditKeyEffect, "CLAWQL_STATE_SYSTEM_DATABASE_URL"],
    ] as const;
    const cuts = [
      ["reset", (socket: Socket) => socket.resetAndDestroy()],
      ["closed", (socket: Socket) => socket.end()],
    ] as const;

    it.each(lookups.flatMap((lookup) => cuts.map((cut) => [...lookup, ...cut] as const)))(
      "fails the lookup of %s when its connection is lost",
      async (_name, getKey, urlSetting, _cutName, cut) => {
        const keysCreated: string[] = [];
        const vault = createHttpServer((req, res) => {
          if (req.method !== "GET") keysCreated.push(String(req.url));
          res.writeHead(404).end("{}");
        }).listen(0, "127.0.0.1");
        await once(vault, "listening");
        let lookupsCut = 0;
        const target = new URL(ownUrl);
        const proxy = createServer((client) => {
          const server = connect(Number(target.port || 5432), target.hostname);
          for (const socket of [client, server]) socket.on("error", () => undefined);
          client.on("data", (data) => {
            if (!data.includes("SELECT 1 FROM")) return void server.write(data);
            lookupsCut += 1;
            cut(client);
          });
          client.on("close", () => server.destroy());
          server.pipe(client);
        }).listen(0, "127.0.0.1");
        await once(proxy, "listening");
        const url = new URL(ownUrl);
        url.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
        const env = {
          CLAWQL_HOME: mkdtempSync(join(tmpdir(), "clawql-lost-lookup-")),
          VAULT_ADDR: `http://127.0.0.1:${(vault.address() as AddressInfo).port}`,
          VAULT_TOKEN: "test",
          [urlSetting]: url.href,
        };
        const result = await Effect.runPromise(
          (getKey("org-lookup", env) as Effect.Effect<Buffer, Error>).pipe(Effect.result)
        );
        expect(lookupsCut).toBe(1);
        expect(Result.isFailure(result) && readableErrorText(result.failure)).toMatch(
          /Failed to (check|query) .*(ECONNRESET|Connection terminated)/
        );
        expect(keysCreated).toEqual([]);
        // Time for an error event after the lookup. Without a listener it ends the process.
        await new Promise((resolve) => setTimeout(resolve, 50));
        proxy.close();
        vault.close();
      }
    );
  });

  it("starts while the WORM database is down, and saves entries once it is back", async () => {
    // A port that refuses connections until the "database" is started on it.
    const target = new URL(ownUrl);
    const open = new Set<Socket>();
    const proxy = createServer((client) => {
      const server = connect(Number(target.port || 5432), target.hostname);
      for (const socket of [client, server]) {
        open.add(socket);
        socket.on("error", () => undefined);
      }
      client.pipe(server).pipe(client);
    }).listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const { port } = proxy.address() as AddressInfo;
    await new Promise((resolve) => proxy.close(resolve));

    const viaProxy = new URL(ownUrl);
    viaProxy.host = `127.0.0.1:${port}`;
    delete process.env.CLAWQL_WORM_ENABLED;
    delete process.env.CLAWQL_WORM_REQUIRED;
    delete process.env.CLAWQL_TIER;
    process.env.CLAWQL_WORM_POSTGRES_URL = viaProxy.href;
    const printed = vi.mocked(process.stderr.write);
    await Effect.runPromise(ensureProcessWormHostBootedEffect());
    const output = printed.mock.calls.map(([text]) => String(text)).join("");
    expect(output).toContain("the WORM database is not reachable (ECONNREFUSED)");
    expect(output).not.toContain(String(port));
    expect(getProcessWormService()).toBeNull();
    expect(await Effect.runPromise(processWormBootState())).toBe("failed");
    expect(await Effect.runPromise(bootProcessWormFromEnvEffect())).toBeNull();
    expect(await health()).toMatchObject({
      status: "degraded",
      worm: { enabled: true, running: false, problem: expect.stringContaining("not running yet") },
    });

    proxy.listen(port, "127.0.0.1");
    await once(proxy, "listening");
    await Promise.all([1, 2].map(() => Effect.runPromise(retryProcessWormBootEffect())));
    expect(getProcessWormService()).not.toBeNull();
    expect(await Effect.runPromise(processWormBootState())).toBe("ready");
    const healthy = await health();
    expect(healthy).toMatchObject({ status: "ok", worm: { running: true, local: "postgres" } });
    expect(healthy.worm).not.toHaveProperty("problem");
    await Effect.runPromise(disposeProcessWormHostEffect());
    for (const socket of open) socket.destroy();
    proxy.close();
  }, 30_000);

  it("does not start with settings that trying again cannot fix", async () => {
    delete process.env.CLAWQL_WORM_ENABLED;
    delete process.env.CLAWQL_WORM_REQUIRED;
    delete process.env.CLAWQL_TIER;
    const missing = new URL(ownUrl);
    missing.pathname = "/no_such_database";
    process.env.CLAWQL_WORM_POSTGRES_URL = missing.href;
    await expect(Effect.runPromise(ensureProcessWormHostBootedEffect())).rejects.toThrow(
      /does not exist/
    );
  });

  it("does not start without it when entries are required", async () => {
    delete process.env.CLAWQL_WORM_ENABLED;
    process.env.CLAWQL_WORM_REQUIRED = "1";
    process.env.CLAWQL_WORM_POSTGRES_URL = "postgres://nobody@127.0.0.1:1/none";
    await expect(Effect.runPromise(ensureProcessWormHostBootedEffect())).rejects.toThrow(
      /ECONNREFUSED/
    );
  });
});
