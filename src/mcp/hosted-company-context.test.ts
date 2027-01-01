/**
 * On a busy hosted gateway, requests wait for each other on the audit log, and one that waited can
 * go on in the context of the request before it. Every call must still act for its own company.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ExecuteService,
  loadPendingExecution,
  resetNativeProtocolRegistry,
  resetSpecCache,
} from "clawql-api";
import { getProcessWormService } from "clawql-audit";
import { setConnectionSecretsEnvLookup } from "clawql-auth/provider";
import { getMcpRequestContext, runWithMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureClawqlApi,
  getClawqlApi,
  resetClawqlApiForTests,
  setLoadSpecForTests,
} from "../composition/clawql-api-adapters.js";
import { disposeProcessWormHost } from "../composition/process-worm-host.js";
import {
  handleClawqlExecuteToolInput,
  handleExecuteProgramToolInput,
  handleSubmitProgramProposalsToolInput,
  resetOptionalToolDepsForTests,
  wireOptionalToolDeps,
} from "./tools.js";

const COMPANY_A = "org_key_a";
const COMPANY_B = "org_key_b";
const GRAPHQL_READ = "graphql__linear__Query_whoami";

let home: string;
const servers: (() => Promise<void>)[] = [];

type Seen = { key: string | undefined; company: string };

const company = (i: number) => (i % 2 ? COMPANY_B : COMPANY_A);

const asCompany = <T>(org: string, run: () => Promise<T>): Promise<T> =>
  runWithMcpRequestContext({ sessionId: "session-1", tenantId: org, orgId: org }, run);

const textOf = (out: { content: readonly { text: string }[] }) => JSON.parse(out.content[0]!.text);

/** Requests wait for each other here, as they do when the audit log is in Postgres. */
const auditLogWithWaiting = () => {
  const log = getProcessWormService()!;
  const append = log.append.bind(log);
  vi.spyOn(log, "append").mockImplementation((...entry) =>
    Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1))).pipe(
      Effect.andThen(append(...entry))
    )
  );
};

async function startGraphql(): Promise<Seen[]> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({
        key: req.headers.authorization,
        company: String(JSON.parse(body).variables?.company),
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { whoami: { id: "1" } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(() => new Promise((resolve) => server.close(() => resolve())));
  resetSpecCache();
  const schema = join(home, "linear.graphql");
  await writeFile(
    schema,
    "type Item { id: String }\ntype Query { whoami(company: String): Item }\n"
  );
  vi.stubEnv("CLAWQL_GRPC_SOURCES", "");
  vi.stubEnv(
    "CLAWQL_GRAPHQL_SOURCES",
    JSON.stringify([
      {
        name: "linear",
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        schemaPath: schema,
      },
    ])
  );
  return seen;
}

/** Each company's call carries its own key, never the other company's. */
const wrongKeys = (seen: readonly Seen[]) =>
  seen.filter((call) => call.key !== `key-of-${call.company}`);

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "hosted-company-context-"));
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_CATALOG_SQLITE", "0");
  vi.stubEnv("CLAWQL_MANAGED_MULTI_TENANT", "1");
  vi.stubEnv("CLAWQL_OPERATION_RISK_ENFORCE", "1");
  vi.stubEnv("CLAWQL_PENDING_STORE", "sqlite");
  vi.stubEnv("CLAWQL_WORM_ENABLED", "1");
  vi.stubEnv("CLAWQL_ENABLE_PROGRAMS", "1");
  resetOptionalToolDepsForTests();
  await ensureClawqlApi();
  await wireOptionalToolDeps();
  // What the gateway's lookup does: the key of the company in the request context.
  setConnectionSecretsEnvLookup((envKey) =>
    envKey.includes("LINEAR") ? `key-of-${getMcpRequestContext()?.tenantId}` : undefined
  );
  auditLogWithWaiting();
});

afterEach(async () => {
  setConnectionSecretsEnvLookup(undefined);
  vi.restoreAllMocks();
  await disposeProcessWormHost();
  resetOptionalToolDepsForTests();
  resetClawqlApiForTests();
  resetNativeProtocolRegistry();
  vi.unstubAllEnvs();
  for (const close of servers.splice(0)) await close();
  await rm(home, { recursive: true, force: true });
});

describe("a provider call on the hosted gateway", () => {
  it.each([["GraphQL", startGraphql, GRAPHQL_READ]] as const)(
    "sends each company's own key over %s when two companies call at once",
    async (_, start, operationId) => {
      const seen = await start();

      const answers = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          asCompany(company(i), () =>
            handleClawqlExecuteToolInput({ operationId, args: { company: company(i) } })
          ).then(textOf)
        )
      );

      expect(answers.filter((answer) => answer.error ?? answer.ok === false)).toEqual([]);
      expect(seen).toHaveLength(60);
      expect(wrongKeys(seen)).toEqual([]);
    }
  );

  it.each([["GraphQL", startGraphql, GRAPHQL_READ]] as const)(
    "sends each company's own key over %s from a program",
    async (_, start, operationId) => {
      const seen = await start();
      const plan = (org: string) =>
        JSON.stringify({
          v: 1,
          mode: "sequential",
          calls: [{ id: "A", tool: "execute", operationId, args: { company: org } }],
        });

      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          asCompany(company(i), () => handleExecuteProgramToolInput({ source: plan(company(i)) }))
        )
      );

      expect(seen).toHaveLength(40);
      expect(wrongKeys(seen)).toEqual([]);
    }
  );
});

describe("a plugin that calls execute without a context of its own", () => {
  it("sends each company's own key when two companies call at once", async () => {
    const seen = await startGraphql();
    // Documents, automation, ouroboros, harness and WebMCP drafts call execute like this.
    const pluginExecute = (org: string) =>
      getClawqlApi().run(
        Effect.gen(function* () {
          const execute = yield* ExecuteService;
          return yield* execute.execute({ operationId: GRAPHQL_READ, args: { company: org } });
        })
      );

    await Promise.all(
      Array.from({ length: 60 }, (_, i) => asCompany(company(i), () => pluginExecute(company(i))))
    );

    expect(seen).toHaveLength(60);
    expect(wrongKeys(seen)).toEqual([]);
  });
});

describe("submit_program_proposals on the hosted gateway", () => {
  const PLAN = JSON.stringify({
    v: 1,
    mode: "sequential",
    calls: [{ id: "A", tool: "sleep", durationMs: 1 }],
    proposals: [{ id: "W1", operationId: "linear::items.create", args: { title: "first" } }],
  });

  const submitAs = async (org: string) => {
    const ran = await asCompany(org, () => handleExecuteProgramToolInput({ source: PLAN }));
    const { programId } = textOf(ran) as { programId: string };
    const submitted = await asCompany(org, () =>
      handleSubmitProgramProposalsToolInput({ programId })
    );
    return textOf(submitted) as {
      ok: boolean;
      leaves: { id: string; status?: string; executionId?: string; error?: string }[];
    };
  };

  const stubItemsApi = async () => {
    const openapi = {
      openapi: "3.0.3",
      info: { title: "Items", version: "1" },
      servers: [{ url: "http://127.0.0.1:9" }],
      paths: {},
      components: { schemas: {} },
    };
    const { loadSpec } = await import("clawql-api");
    const loaded = await loadSpec();
    setLoadSpecForTests(async () => ({
      ...loaded,
      operations: [
        ...loaded.operations,
        {
          id: "linear::items.create",
          method: "POST",
          path: "/items",
          flatPath: "/items",
          description: "create",
          resource: "items",
          parameters: {},
          scopes: [],
          specIndex: 0,
          specLabel: "linear",
          requestBody: "Item",
          requestBodyContentType: "application/json",
          risk: { level: "MEDIUM", policy: "mandate", source: "spec-default", reason: "test" },
        },
      ] as never,
      openapi: openapi as never,
      openapis: [openapi as never],
      multi: true,
      rawSource: {},
    }));
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    setConnectionSecretsEnvLookup((envKey) =>
      envKey.includes("LINEAR") ? `key-of-${getMcpRequestContext()?.tenantId}` : undefined
    );
  };

  afterEach(() => setLoadSpecForTests(undefined));

  it("holds the proposal for its company", async () => {
    await stubItemsApi();

    const submitted = await submitAs(COMPANY_A);

    expect(submitted.leaves[0], JSON.stringify(submitted)).toMatchObject({
      id: "W1",
      status: "mandate_required",
    });
    const executionId = submitted.leaves[0]!.executionId!;
    expect((await loadPendingExecution(executionId, undefined, COMPANY_A))?.orgId).toBe(COMPANY_A);
    expect(await loadPendingExecution(executionId, undefined, COMPANY_B)).toBeNull();
  });

  it("holds each company's proposal for that company when two submit at once", async () => {
    await stubItemsApi();

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        submitAs(company(i)).then(
          (submitted) => ({ org: company(i), submitted }),
          (error: Error) => ({ org: company(i), error: error.message })
        )
      )
    );

    expect(results.filter((result) => "error" in result)).toEqual([]);
    for (const result of results) {
      if (!("submitted" in result)) continue;
      const leaf = result.submitted.leaves[0]!;
      expect(leaf.status).toBe("mandate_required");
      expect((await loadPendingExecution(leaf.executionId!, undefined, result.org))?.orgId).toBe(
        result.org
      );
    }
  });
});
