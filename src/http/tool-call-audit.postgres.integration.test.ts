/**
 * Tool calls through a hosted gateway: what each company finds in its audit chain afterwards.
 * Skips when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  markPendingCompleted,
  decidePendingExecution,
  resetSpecCache,
  resetToolCallAuditHealthForTests,
  toolCallAuditHealth,
  tryConsumeApprovedMandate,
} from "clawql-api";
import { createIssuedApiKeyStore } from "clawql-auth";
import { decryptWormEntryDetailsEffect, getProcessWormService, type WORMEntry } from "clawql-audit";
import {
  decryptAuditDetails,
  loadPostgresAuditChainRecords,
  readOrgAuditKeyEffect,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  verifyHashChain,
} from "clawql-core";
import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureClawqlApi, resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { disposeProcessWormHost } from "../composition/process-worm-host.js";
import { resetOptionalToolDepsForTests, wireOptionalToolDeps } from "../mcp/tools.js";
import { createMcpHttpApp } from "./mcp-http-server.js";

type ChainEntry = {
  readonly action: string;
  readonly actor: string;
  readonly outcome: string;
  readonly details: Record<string, unknown>;
};

const adminUrl = process.env.CLAWQL_STATE_DATABASE_BOOTSTRAP_URL?.trim();
const SECRET_ARGUMENT = "argument-value-that-must-not-be-saved";

describe.skipIf(!stateDatabaseUrl())("audit of hosted tool calls", { timeout: 90_000 }, () => {
  const savedEnv = { ...process.env };
  const cleanups: Array<() => Promise<unknown> | unknown> = [];
  let org = "";
  let other = "";
  let upstreamCalls = 0;

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-hosted-audit-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    upstreamCalls = 0;
    const upstream = createServer((_req, res) => {
      upstreamCalls += 1;
      res.setHeader("content-type", "application/json");
      res.end('{"pets":[]}');
    }).listen(0, "127.0.0.1");
    await once(upstream, "listening");
    cleanups.push(() => upstream.close());
    const operation = (operationId: string, name: string, at = "query") => ({
      operationId,
      parameters: [{ name, in: at, required: at === "path", schema: { type: "string" } }],
      responses: { "200": { description: "ok" } },
    });
    const spec = join(home, "spec.json");
    await writeFile(
      spec,
      JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Pets", version: "1" },
        servers: [{ url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }],
        paths: {
          "/pets": { get: operation("listPets", "owner"), post: operation("createPet", "name") },
          "/pets/{id}": { delete: operation("deletePet", "id", "path") },
        },
      })
    );
    Object.assign(process.env, {
      CLAWQL_HOME: home,
      CLAWQL_STATE_HOME: home,
      CLAWQL_SPEC_PATH: spec,
      CLAWQL_CATALOG_SQLITE: "0",
      CLAWQL_AUTH_MODE: "apiKey",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_HTTP_SKIP_GRAPHQL: "1",
      CLAWQL_HTTP_SKIP_PAYMENTS: "1",
      CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_WORM_LOCAL: "memory",
      CLAWQL_WORM_RECONCILE_MS: "0",
      CLAWQL_OPERATION_RISK_ENFORCE: "1",
    });
    delete process.env.CLAWQL_API_KEY;
    delete process.env.CLAWQL_WORM_ENABLED;
    await resetStatePostgresPoolForTests();
    resetClawqlGatewayAuthForTests();
    resetToolCallAuditHealthForTests();
    const suffix = Math.random().toString(36).slice(2, 10);
    [org, other] = [`audit-a-${suffix}`, `audit-b-${suffix}`];
    for (const orgId of [org, other]) {
      await createOrg({
        orgId,
        billingAdminTenantId: "dana",
        billingAdminEmail: "dana@example.test",
        planId: "internal",
      });
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await stopGateway();
    await resetStatePostgresPoolForTests();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  async function stopGateway(): Promise<void> {
    await disposeProcessWormHost();
    resetClawqlApiForTests();
    resetSpecCache();
    resetOptionalToolDepsForTests();
    resetClawqlGatewayAuthForTests();
  }

  async function startGateway(): Promise<string> {
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    const app = await createMcpHttpApp({
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      skipMcpOAuth: true,
    });
    const server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  const issueKey = (orgId: string, subjectId: string, scope: string[]) =>
    Effect.runPromise(
      createIssuedApiKeyStore({
        path: join(process.env.CLAWQL_HOME!, "orgs", orgId, "Auth", "api-keys.json"),
      }).issue({ subjectId, ownerUserId: "dana", orgId, role: "operator", scope })
    );

  async function connect(url: string, secret: string) {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      })
    );
    cleanups.push(() => client.close());
    return async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        content: { text?: string }[];
      };
      return result.content[0]?.text ?? "";
    };
  }

  /** The chain as the console reads it: checked, then decrypted with the company's key. */
  async function chainOf(orgId: string): Promise<ChainEntry[]> {
    const rows = await loadPostgresAuditChainRecords({ orgId });
    expect(verifyHashChain(rows as never, { requireGenesis: true }).ok).toBe(true);
    if (rows.length === 0) return [];
    expect(JSON.stringify(rows)).not.toContain("example.test");
    const key = (await Effect.runPromise(readOrgAuditKeyEffect(orgId)))!;
    return rows.map((row) => ({
      action: String(row.action),
      ...decryptAuditDetails<Omit<ChainEntry, "action">>(row.encryptedDetails as never, key, {
        entryId: String(row.entryId),
        orgId,
        seq: Number(row.seq),
        action: String(row.action) as never,
      }),
    }));
  }

  it("has one entry per call, for the right company, after a restart", async () => {
    const wide = await issueKey(org, "dana@example.test", ["*"]);
    const narrow = await issueKey(org, "sam@example.test", ["search"]);
    const stranger = await issueKey(other, "eve@example.test", ["*"]);
    const url = await startGateway();
    const call = await connect(url, wide.secret);

    await call("memory_ingest", { title: `panguard ${SECRET_ARGUMENT}`, insights: "x" });
    expect(
      await call("execute", { operationId: "listPets", args: { owner: SECRET_ARGUMENT } })
    ).toContain('{"pets":[]}');
    await call("cache", { operation: "list" });
    await (
      await connect(url, narrow.secret)
    )("execute", { operationId: "listPets", args: {} });
    await call("execute", { operationId: "deletePet", args: { id: "7" } });
    const held = JSON.parse(
      await call("execute", { operationId: "createPet", args: { name: SECRET_ARGUMENT } })
    ) as { executionId: string; argsHash: string };
    await (
      await connect(url, stranger.secret)
    )("cache", { operation: "list" });

    // The outcome of the held call comes later, from whoever runs it.
    const { executionId, argsHash } = held;
    const options = { orgId: org, approvedBy: { kind: "operator", id: "op" } } as const;
    await decidePendingExecution(executionId, "approve", options);
    await tryConsumeApprovedMandate({ executionId, argsHash, orgId: org });
    await markPendingCompleted(executionId, { ok: true }, undefined, org);

    await stopGateway();
    await resetStatePostgresPoolForTests();

    const chain = await chainOf(org);
    expect(chain.map((entry) => [entry.action, entry.actor, entry.outcome])).toEqual([
      [
        "tool.refused",
        "dana@example.test",
        "Refused: memory_ingest. Policy blocks this call: restricted policy note",
      ],
      ["tool.call", "dana@example.test", "Allowed: execute listPets"],
      ["tool.call", "dana@example.test", "Allowed: cache"],
      ["tool.refused", "sam@example.test", expect.stringContaining("outside session ATR scope")],
      ["tool.refused", "dana@example.test", expect.stringMatching(/deletePet.*blocked/)],
      ["tool.held", "dana@example.test", expect.stringMatching(/createPet.*mandate/)],
      ["tool.result", "operator", "Ran after approval: createPet"],
    ]);
    expect(chain[1]!.details).toMatchObject({
      decision: "allowed",
      toolName: "execute",
      operationId: "listPets",
      keyId: wide.record.id,
      ownerUserId: "dana",
      sessionId: expect.stringContaining(`${org}::`),
      argsHash: expect.stringMatching(/^sha256:/),
    });
    expect(chain[5]!.details).toMatchObject({ executionId, argsHash });
    expect(chain[6]!.details).toMatchObject({ executionId, argsHash, result: "done" });
    expect(JSON.stringify(chain)).not.toContain(SECRET_ARGUMENT);

    expect(await chainOf(other)).toMatchObject([
      { action: "tool.call", actor: "eve@example.test", outcome: "Allowed: cache" },
    ]);
  });

  it("keeps every entry when 50 sessions call at once", async () => {
    const url = await startGateway();
    const keys = await Promise.all(
      Array.from({ length: 5 }, (_, i) => issueKey(org, `person-${i}`, ["*"]))
    );
    const sessions = await Promise.all(
      Array.from({ length: 50 }, (_, i) => connect(url, keys[i % 5]!.secret))
    );
    await Promise.all(
      sessions.flatMap((call) => [
        call("cache", { operation: "list" }),
        call("execute", { operationId: "listPets", args: {} }),
      ])
    );
    const chain = await chainOf(org);
    expect(chain).toHaveLength(100);
    expect(new Set(chain.map((entry) => entry.details.sessionId)).size).toBe(50);
    for (let i = 0; i < 5; i += 1) {
      expect(chain.filter((entry) => entry.actor === `person-${i}`)).toHaveLength(20);
    }
    expect(toolCallAuditHealth()).toMatchObject({ status: "ok", unsaved: 0 });
  });

  it("reports an entry that cannot be saved, and refuses the call when entries are required", async () => {
    const key = await issueKey(org, "dana@example.test", ["*"]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // No company key can be read, so nothing can be encrypted.
    process.env.VAULT_ADDR = "http://127.0.0.1:1";
    process.env.VAULT_TOKEN = "unused";
    const url = await startGateway();
    const call = await connect(url, key.secret);
    const input = { operationId: "listPets", args: {} };
    expect(await call("execute", input)).toContain('{"pets":[]}');
    expect(toolCallAuditHealth().status).toBe("degraded");
    process.env.CLAWQL_WORM_REQUIRED = "1";
    expect(await call("execute", input)).toContain("did not run");
    expect(await chainOf(org)).toEqual([]);
  });

  // `insert` makes the save slow before it is committed, `commit` while it is being committed.
  it.skipIf(!adminUrl).each([
    ["insert", ["refused"]],
    ["commit", ["requested", "refused"]],
  ] as const)(
    "refuses a call whose WORM entry takes too long in the %s, and WORM never says allowed",
    async (slowStep, expected) => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const schema = `slow_worm_${Math.random().toString(36).slice(2, 10)}`;
      const admin = new pg.Client({ connectionString: adminUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      cleanups.push(async () => {
        await stopGateway();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        await admin.end();
      });
      const wormUrl = new URL(adminUrl!);
      wormUrl.searchParams.set("options", `-c search_path=${schema}`);
      Object.assign(process.env, {
        CLAWQL_WORM_LOCAL: "postgres",
        CLAWQL_WORM_POSTGRES_URL: wormUrl.href,
        CLAWQL_WORM_REQUIRED: "1",
      });
      const key = await issueKey(org, "dana@example.test", ["*"]);
      const call = await connect(await startGateway(), key.secret);
      const input = { operationId: "listPets", args: {} };
      const decisions = async () => {
        const { rows } = await admin.query<{ decision: string }>(
          `SELECT entry_json->'metadata'->>'decision' AS decision FROM ${schema}.worm_entries
           WHERE entry_json->'metadata'->>'source' = 'tool_call' ORDER BY chain_index`
        );
        return rows.map((row) => row.decision);
      };
      expect(await call("execute", input)).toContain('{"pets":[]}');
      expect(await decisions()).toEqual(["requested", "allowed"]);
      expect(upstreamCalls).toBe(1);

      await admin.query(
        `CREATE FUNCTION ${schema}.slow() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_sleep(7); RETURN NEW; END $$`
      );
      await admin.query(
        `CREATE CONSTRAINT TRIGGER slow AFTER INSERT ON ${schema}.worm_entries
         DEFERRABLE INITIALLY ${slowStep === "commit" ? "DEFERRED" : "IMMEDIATE"} FOR EACH ROW
         WHEN (NEW.entry_json->>'type' = 'TOOL_CALL_ATTEMPT')
         EXECUTE FUNCTION ${schema}.slow()`
      );
      expect(await call("execute", input)).toContain("did not run");
      expect(upstreamCalls).toBe(1);
      // Longer than the slow save would need.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect((await decisions()).slice(2)).toEqual(expected);
      expect((await chainOf(org)).map((entry) => entry.action)).toEqual([
        "tool.call",
        "tool.refused",
      ]);
    }
  );

  it("keeps each company's program entries under that company when both run at once", async () => {
    process.env.CLAWQL_ENABLE_PROGRAMS = "1";
    const url = await startGateway();
    const a = await connect(url, (await issueKey(org, "dana@example.test", ["*"])).secret);
    const b = await connect(url, (await issueKey(other, "eve@example.test", ["*"])).secret);
    const plan = JSON.stringify({
      v: 1,
      mode: "sequential",
      calls: [
        { tool: "sleep", durationMs: 80 },
        { tool: "execute", operationId: "listPets", args: {} },
      ],
    });
    const run = async (call: (name: string, args: Record<string, unknown>) => Promise<string>) => {
      const text = await call("execute_program", { source: plan });
      const body = JSON.parse(text) as { ok?: boolean; programId?: string };
      expect(body.ok, text).toBe(true);
      expect(body.programId).toMatch(/^prog_/);
      return body.programId!;
    };
    const [idsA, idsB] = await Promise.all([
      Promise.all(Array.from({ length: 6 }, () => run(a))),
      Promise.all(Array.from({ length: 6 }, () => run(b))),
    ]);
    const rows = (await Effect.runPromise(
      getProcessWormService()!.query({})
    )) as readonly WORMEntry[];
    const programRows = rows.filter((entry) => entry.metadata?.source === "execute_program");
    expect(programRows.length).toBeGreaterThan(0);
    const opened = await Promise.all(
      programRows.map(async (entry) => {
        const hidden = await Effect.runPromise(decryptWormEntryDetailsEffect(entry));
        return {
          orgId: entry.metadata?.orgId,
          programId: (hidden?.programId ?? entry.metadata?.programId) as string | undefined,
        };
      })
    );
    const companyOf = (programId: string) =>
      new Set(opened.filter((entry) => entry.programId === programId).map((entry) => entry.orgId));
    for (const programId of idsA) expect([...companyOf(programId)]).toEqual([org]);
    for (const programId of idsB) expect([...companyOf(programId)]).toEqual([other]);
  });
});
