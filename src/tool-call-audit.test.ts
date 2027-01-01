/**
 * Every agent tool call leaves one durable record that says who called what and what was decided.
 * The list of tools comes from the server, so a new tool is covered as soon as it is registered.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  accumulateSessionLabelsSync,
  decideAtrToolScope,
  decidePendingExecution,
  ExecuteService,
  governNativeHandler,
  NATIVE_TOOL_POLICY,
  recordRefusedToolCalls,
  resetPendingSqliteCacheForTests,
  resetToolCallAuditHealthForTests,
  toolCallAuditHealth,
} from "clawql-api";
import {
  bootProcessWormFromEnvEffect,
  getProcessWormService,
  resetProcessWormForTests,
  type WORMEntry,
} from "clawql-audit";
import {
  runWithMcpRequestContext,
  tenantScopedSessionId,
  type McpRequestContext,
} from "clawql-core";
import { Effect } from "effect";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  ensureClawqlApi,
  getClawqlApi,
  resetClawqlApiForTests,
} from "./composition/clawql-api-adapters.js";
import { wrapRegisteredMcpToolHandler } from "./mcp/mcp-tool-wrap.js";
import { createRegisteredMcpServer } from "./mcp/mcp-server-factory.js";
import { resetOptionalToolDepsForTests, wireOptionalToolDeps } from "./mcp/tools.js";

const SECRET_ARGUMENT = "argument-value-that-must-not-be-saved";

/** Every optional plugin is on, also the ones added later. */
vi.mock("./composition/resolve-plugin-flags.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./composition/resolve-plugin-flags.js")>();
  return {
    ...actual,
    resolvePluginCompositionFlags: () =>
      Object.fromEntries(
        Object.keys(actual.resolvePluginCompositionFlags()).map((name) => [
          name,
          !name.startsWith("enableGrpc"),
        ])
      ),
  };
});

/** Tools with their own switch. */
const SWITCHES = ["CONSOLE_LINK", "DOCS_SEARCH", "PLAIN_PROXY", "PROGRAMS", "WEB"].map(
  (name) => `CLAWQL_ENABLE_${name}`
);

/** In the policy table, but no switch makes this server register them. */
const NOT_REGISTERED = [
  "get_matter",
  "search_matters",
  "list_matters",
  "network_list_mesh_peers",
  "network_register_gateway",
  "network_gateway_heartbeat",
  "webmcp_draft",
  "webmcp_draft_review",
  "webmcp_draft_publish",
  "webmcp_draft_rollback",
  "execute_batch",
];

const session = (over: Partial<McpRequestContext> = {}): McpRequestContext => ({
  orgId: "org-a",
  tenantId: "org-a",
  sub: "dana@example.test",
  keyId: "key-1",
  sessionId: `session-${Math.random().toString(36).slice(2)}`,
  atrScopeTokens: ["*"],
  ...over,
});

const savedEnv = { ...process.env };
let upstream: Server;
let ran: string[] = [];
let client: Client;
let caller: McpRequestContext = session();

type Result = { readonly isError?: boolean; readonly content: { readonly text?: string }[] };

/** Calls through a real MCP client and server, so the SDK's own refusals are included. */
const call = async (name: string, args: Record<string, unknown> = {}, as = session()) => {
  caller = as;
  const result = (await client
    .callTool({ name, arguments: args })
    .catch((error: Error) => ({ isError: true, content: [{ text: error.message }] }))) as Result;
  return result.content[0]?.text ?? "";
};

const entries = () =>
  Effect.runPromise(getProcessWormService()!.query({})) as Promise<readonly WORMEntry[]>;

/** Runs `work` and returns the records it left. */
async function recordsOf(work: () => Promise<unknown>) {
  const before = (await entries()).length;
  await work();
  const added = (await entries()).slice(before);
  return {
    calls: added.filter((entry) => entry.type === "TOOL_CALL_ATTEMPT"),
    results: added.filter((entry) => entry.type === "TOOL_CALL_RESULT"),
    text: JSON.stringify(added),
  };
}

async function start(env: Record<string, string> = {}) {
  Object.assign(process.env, env);
  await Effect.runPromise(bootProcessWormFromEnvEffect());
  resetClawqlApiForTests();
  resetOptionalToolDepsForTests();
  await ensureClawqlApi();
  await wireOptionalToolDeps();
  const server = createRegisteredMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // The transport delivers each message in the context of the caller, as the HTTP server does.
  const connected = server.connect(serverSide);
  const deliver = serverSide.onmessage;
  await connected;
  const onmessage = serverSide.onmessage ?? deliver;
  serverSide.onmessage = (message, extra) =>
    runWithMcpRequestContext(caller, () => onmessage?.(message, extra));
  client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  return Object.keys(
    (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools
  );
}

beforeAll(async () => {
  upstream = createServer((req, res) => {
    ran.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end('{"pets":[]}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
});
afterAll(() => {
  upstream.close();
});

beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "clawql-tool-audit-"));
  const specPath = join(home, "spec.json");
  const ok = { responses: { "200": { description: "ok" } } };
  const parameter = (name: string, at: string) => ({
    name,
    in: at,
    required: at === "path",
    schema: { type: "string" },
  });
  writeFileSync(
    specPath,
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Pets", version: "1" },
      servers: [{ url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }],
      paths: {
        "/pets": {
          get: { operationId: "listPets", parameters: [parameter("owner", "query")], ...ok },
          post: { operationId: "createPet", parameters: [parameter("name", "query")], ...ok },
        },
        "/pets/{id}": {
          delete: { operationId: "deletePet", parameters: [parameter("id", "path")], ...ok },
        },
      },
    })
  );
  Object.assign(process.env, {
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
    CLAWQL_SPEC_PATH: specPath,
    CLAWQL_CATALOG_SQLITE: "0",
    CLAWQL_WORM_LOCAL: "memory",
    CLAWQL_WORM_RECONCILE_MS: "0",
    CLAWQL_OPERATION_RISK_ENFORCE: "1",
    CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY: "1",
    CLAWQL_VECTOR_BACKEND: "off",
    CLAWQL_CORE_CELLD: "0",
    CLAWQL_PANGUARD_PROXY_PLUGIN: "1",
    CLAWQL_PANGUARD_IN_PROCESS: "1",
    CLAWQL_PAYMENTS_MCP_TOOLS: "1",
    ...Object.fromEntries(SWITCHES.map((name) => [name, "1"])),
  });
  // On by default: nothing in these tests sets CLAWQL_WORM_ENABLED=1.
  delete process.env.CLAWQL_WORM_ENABLED;
  delete process.env.CLAWQL_WORM_REQUIRED;
  delete process.env.CLAWQL_TIER;
  ran = [];
  resetToolCallAuditHealthForTests();
});

afterEach(async () => {
  await client?.close();
  await Effect.runPromise(resetProcessWormForTests());
  resetPendingSqliteCacheForTests();
  resetClawqlApiForTests();
  resetOptionalToolDepsForTests();
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  vi.restoreAllMocks();
});

describe("every registered tool", () => {
  it("leaves one record per call, allowed or refused, with who, what and why", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tools = await start();
    // If this list grows, a tool is no longer switched on here and would not be tested.
    expect(Object.keys(NATIVE_TOOL_POLICY).filter((name) => !tools.includes(name))).toEqual(
      NOT_REGISTERED
    );

    const problems: string[] = [];
    for (const tool of tools) {
      for (const scope of ["*", "some_other_tool"]) {
        const as = session({ atrScopeTokens: [scope] });
        const { calls, text } = await recordsOf(() =>
          call(tool, { unexpected: SECRET_ARGUMENT }, as)
        );
        const own = calls.filter((entry) => entry.metadata?.toolName === tool);
        const [entry] = own;
        const metadata = entry?.metadata ?? {};
        // Core tools, skills, and the ChatGPT extension tools still run on a narrow key.
        const refused = !decideAtrToolScope(tool, [scope]).allow;
        if (
          own.length !== 1 ||
          metadata.orgId !== "org-a" ||
          metadata.sub !== "dana@example.test" ||
          metadata.keyId !== "key-1" ||
          entry?.sessionId !== tenantScopedSessionId(as) ||
          !/^sha256:[0-9a-f]{64}$/.test(String(metadata.argsHash)) ||
          (refused && metadata.decision !== "refused") ||
          (metadata.decision !== "allowed" && !metadata.reason) ||
          text.includes(SECRET_ARGUMENT)
        ) {
          problems.push(`${tool} [${scope}]: ${own.length} ${JSON.stringify(entry)}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("every way a call is refused or held", () => {
  const only = async (work: () => Promise<unknown>) => {
    const { calls, results, text } = await recordsOf(work);
    expect(calls).toHaveLength(1);
    expect(text).not.toContain(SECRET_ARGUMENT);
    return { entry: calls[0]!, metadata: calls[0]!.metadata!, results };
  };

  it("records refusals before the operation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await start({ CLAWQL_PANGUARD_BLOCK_TOOLS: "docs_search" });
    const cases: [string, () => Promise<unknown>, RegExp][] = [
      ["unknown tool", () => call("no_such_tool", { a: SECRET_ARGUMENT }), /Unknown tool/],
      ["bad arguments", () => call("memory_ingest", { title: [SECRET_ARGUMENT] }), /invalid/],
      [
        "key",
        () =>
          call(
            "execute",
            { operationId: "listPets", args: {} },
            session({ atrScopeTokens: ["search"] })
          ),
        /scope/,
      ],
      [
        "no such operation",
        () => call("execute", { operationId: "nope", args: {} }),
        /nope|Unknown/,
      ],
      ["risk", () => call("execute", { operationId: "deletePet", args: { id: "7" } }), /blocked/],
      [
        "risk, proxy_call",
        () => call("proxy_call", { operationId: "deletePet", args: {} }),
        /blocked/,
      ],
      [
        "policy",
        () => call("memory_ingest", { title: `panguard ${SECRET_ARGUMENT}`, insights: "x" }),
        /restricted policy note/,
      ],
      ["blocked tool", () => call("docs_search", { query: "x" }), /Panguard/],
      [
        "agent approval",
        () => call("resume", { executionId: "pex_1", decision: "approve" }),
        /decline-only/,
      ],
    ];
    for (const [name, work, reason] of cases) {
      const { metadata, results } = await only(work);
      expect(metadata, name).toMatchObject({ decision: "refused", orgId: "org-a" });
      expect(metadata.reason, name).toMatch(reason);
      expect(results, name).toEqual([]);
    }
    expect(ran).toEqual([]);
  });

  it("records refusals because of what the session has read", async () => {
    await start();
    const as = session();
    accumulateSessionLabelsSync(tenantScopedSessionId(as)!, ["data:local-only"]);
    const { metadata } = await only(() =>
      call("execute", { operationId: "listPets", args: {} }, as)
    );
    expect(metadata).toMatchObject({ decision: "refused" });
    const tainted = session();
    accumulateSessionLabelsSync(tenantScopedSessionId(tainted)!, ["source:untrusted"]);
    const native = await only(() =>
      call("memory_ingest", { title: "note", insights: "x" }, tainted)
    );
    expect(native.metadata).toMatchObject({ decision: "refused" });
  });

  it("records a plan refusal that the MCP server never sees", async () => {
    await start();
    const body = {
      method: "tools/call",
      params: {
        name: "execute",
        arguments: { operationId: "listPets", args: { owner: SECRET_ARGUMENT } },
      },
    };
    const { metadata } = await only(() =>
      recordRefusedToolCalls([{ method: "tools/list" }, body], session(), "The plan is read-only")
    );
    expect(metadata).toMatchObject({
      decision: "refused",
      toolName: "execute",
      operationId: "listPets",
      reason: "The plan is read-only",
      sub: "dana@example.test",
    });
  });

  it("does not keep a tool or operation name that does not exist", async () => {
    await start();
    const typed = `dana@example.test ${SECRET_ARGUMENT}`;
    const allText = async (work: () => Promise<unknown>) => {
      const { calls, text } = await recordsOf(work);
      expect(calls).toHaveLength(1);
      expect(text).not.toContain(SECRET_ARGUMENT);
      return calls[0]!.metadata!;
    };
    const plan = (name: string, args: unknown) => () =>
      recordRefusedToolCalls(
        { method: "tools/call", params: { name, arguments: args } },
        session(),
        "The plan is read-only"
      );
    const scoped = session({ atrScopeTokens: ["search"] });
    for (const [work, names] of [
      [() => call(typed), { toolName: "unknown" }],
      [() => call("execute", { operationId: typed, args: {} }), { operationId: "unknown" }],
      [() => call("proxy_call", { operationId: typed, args: {} }), { operationId: "unknown" }],
      [() => call("execute", { operationId: typed, args: {} }, scoped), { operationId: "unknown" }],
      [plan(typed, {}), { toolName: "unknown" }],
      [plan("execute", { operationId: typed }), { toolName: "execute", operationId: "unknown" }],
      // Names that exist are kept, also for a refused call.
      [
        () => call("execute", { operationId: "listPets", args: {} }, scoped),
        { operationId: "listPets" },
      ],
      [plan("get_contract", {}), { toolName: "get_contract" }],
      [plan("memory_ingest", {}), { toolName: "memory_ingest", reason: "The plan is read-only" }],
    ] as const) {
      expect(await allText(work)).toMatchObject({ decision: "refused", ...names });
    }
  });

  it("saves a call whose text WORM or Postgres would refuse", async () => {
    await start();
    const halfEmoji = "\ud83d";
    for (const text of [`a\u0000b${halfEmoji}c`, `${"x".repeat(299)}\u{1f600}`]) {
      const { metadata } = await only(() =>
        recordRefusedToolCalls(
          {
            method: "tools/call",
            params: { name: text, arguments: { approvedExecutionId: text, title: text } },
          },
          session(),
          text
        )
      );
      for (const saved of [metadata.reason, metadata.executionId] as string[]) {
        expect(saved.isWellFormed()).toBe(true);
        expect(saved).not.toMatch(/\p{Cc}/u);
      }
    }
    await only(() => call("execute", { operationId: `list\u0000Pets${halfEmoji}`, args: {} }));
    expect(toolCallAuditHealth()).toMatchObject({ status: "ok", unsaved: 0 });
  });

  it("follows an operation that is held, approved, run, and refused the second time", async () => {
    await start();
    const input = { operationId: "createPet", args: { name: "rex" } };
    const held = await only(() => call("execute", input));
    expect(held.metadata).toMatchObject({ decision: "held", operationId: "createPet" });
    expect(ran).toEqual([]);
    const executionId = String(held.metadata.executionId);
    await decidePendingExecution(executionId, "approve", {
      approvedBy: { kind: "operator", id: "op" },
      orgId: "org-a",
    });
    // Agents cannot pass the approval themselves. The host does.
    const requestContext = session();
    const run = () =>
      runWithMcpRequestContext(requestContext, () =>
        getClawqlApi().run(
          Effect.gen(function* () {
            const execute = yield* ExecuteService;
            return yield* execute.execute({
              ...input,
              approvedExecutionId: executionId,
              sessionId: "host",
              requestContext,
            });
          })
        )
      );
    const again = await only(run);
    expect(ran).toHaveLength(1);
    expect(again.metadata).toMatchObject({ decision: "allowed", executionId });
    expect(again.metadata.argsHash).toBe(held.metadata.argsHash);
    const finished = (await entries()).filter((entry) => entry.type === "MANDATE_FINALIZED");
    expect(finished.map((entry) => entry.metadata)).toEqual([
      expect.objectContaining({ executionId, orgId: "org-a", ok: true }),
    ]);
    expect((await only(run)).metadata).toMatchObject({ decision: "refused", executionId });
    expect(ran).toHaveLength(1);
  });

  it.each([
    ["the server's tools", wrapRegisteredMcpToolHandler],
    ["tools of the ChatGPT extensions", governNativeHandler],
  ])("follows a held built-in call for %s", async (_, wrap) => {
    await start();
    let runs = 0;
    const handler = wrap("clawql_settings_update", async () => {
      runs += 1;
      return { content: [{ type: "text" as const, text: "{}" }] };
    });
    const as = session();
    const run = (args: Record<string, unknown>) =>
      runWithMcpRequestContext(as, () => handler(args as never));
    const args = { set: { evidenceDetail: "full" } };
    const held = await only(() => run(args));
    expect(held.metadata).toMatchObject({ decision: "held", sub: as.sub });
    const executionId = String(held.metadata.executionId);
    await decidePendingExecution(executionId, "approve", {
      approvedBy: { kind: "operator", id: "op" },
      orgId: "org-a",
    });
    const again = await only(() => run({ ...args, approvedExecutionId: executionId }));
    expect(again.metadata).toMatchObject({ decision: "allowed", executionId });
    expect(again.metadata.argsHash).toBe(held.metadata.argsHash);
    const twice = await only(() => run({ ...args, approvedExecutionId: executionId }));
    expect(twice.metadata).toMatchObject({ decision: "refused" });
    expect(runs).toBe(1);
  });
});

describe("allowed calls", () => {
  it("are recorded before they run, with their outcome afterwards", async () => {
    await start();
    const { calls, results } = await recordsOf(() =>
      call("execute", { operationId: "listPets", args: { owner: SECRET_ARGUMENT } })
    );
    expect(ran).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.metadata).toMatchObject({
      decision: "allowed",
      toolName: "execute",
      operationId: "listPets",
    });
    expect(results).toHaveLength(1);
    expect(results[0]!.metadata).toMatchObject({
      ok: true,
      correlationId: calls[0]!.metadata!.correlationId,
    });
    expect(JSON.stringify([calls, results])).not.toContain(SECRET_ARGUMENT);
  });

  it("have one record for each operation a program runs, and one for the program", async () => {
    await start();
    const plan = {
      v: 1,
      mode: "sequential",
      calls: ["A", "B"].map((id) => ({ id, tool: "execute", operationId: "listPets", args: {} })),
    };
    const { calls } = await recordsOf(() =>
      call("execute_program", { source: JSON.stringify(plan) })
    );
    const own = calls.filter((entry) => entry.metadata?.source === "tool_call");
    expect(own.map((entry) => [entry.metadata!.toolName, entry.metadata!.decision])).toEqual([
      ["execute_program", "allowed"],
      ["execute", "allowed"],
      ["execute", "allowed"],
    ]);
    expect(own.every((entry) => entry.metadata!.sub === "dana@example.test")).toBe(true);
  });

  it("keep the right person with many sessions at once", async () => {
    await start();
    const { calls } = await recordsOf(() =>
      Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          call(
            i % 2 ? "execute" : "cache",
            i % 2 ? { operationId: "listPets", args: {} } : { operation: "list" },
            session({ orgId: `org-${i}`, tenantId: `org-${i}`, sub: `person-${i}` })
          )
        )
      )
    );
    expect(calls).toHaveLength(50);
    expect(new Set(calls.map((e) => `${e.metadata!.orgId} ${e.metadata!.sub}`)).size).toBe(50);
    for (const entry of calls) {
      const n = String(entry.metadata!.orgId).slice(4);
      expect(entry.metadata!.sub).toBe(`person-${n}`);
      expect(entry.metadata!.toolName).toBe(Number(n) % 2 ? "execute" : "cache");
    }
  });
});

describe("entries required, with a copy in a bucket", () => {
  const FORBIDDEN = 403;
  const NO_ANSWER = 0;

  async function startWithBucket(env: Record<string, string> = {}) {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const bucket = { status: 200, stored: 0 };
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (bucket.status === NO_ANSWER) return;
        if (bucket.status === 200) bucket.stored += 1;
        res.statusCode = bucket.status;
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(() => {
      server.closeAllConnections();
      server.close();
    });
    await start({
      CLAWQL_WORM_REQUIRED: "1",
      CLAWQL_WORM_REMOTE_WAIT: "1",
      CLAWQL_WORM_REMOTE: "s3",
      CLAWQL_WORM_S3_BUCKET: "worm",
      CLAWQL_WORM_S3_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      CLAWQL_WORM_S3_FORCE_PATH_STYLE: "1",
      CLAWQL_WORM_S3_ACCESS_KEY_ID: "test",
      CLAWQL_WORM_S3_SECRET_ACCESS_KEY: "test",
      CLAWQL_WORM_S3_OBJECT_LOCK: "0",
      CLAWQL_WORM_S3_VERIFY_OBJECT_LOCK: "0",
      ...env,
    });
    return bucket;
  }
  const decisions = (saved: readonly WORMEntry[]) =>
    saved
      .filter((entry) => entry.metadata?.source === "tool_call")
      .map((entry) => [entry.type, entry.metadata!.decision, entry.metadata!.ok]);

  it.each([
    ["refuses the upload", FORBIDDEN, {}],
    ["never answers", NO_ANSWER, {}],
    ["refuses all of a few quick tries", FORBIDDEN, { CLAWQL_WORM_RETRY_MAX: "2" }],
  ])(
    "refuses the call when the bucket %s, and no entry says that it was allowed",
    async (_name, status, env) => {
      const bucket = await startWithBucket(env);
      const storedBefore = bucket.stored;
      bucket.status = status;
      for (const [tool, args] of [
        ["execute", { operationId: "listPets", args: {} }],
        ["memory_ingest", { title: "note", insights: "x" }],
      ] as const) {
        const before = (await entries()).length;
        expect(await call(tool, args)).toContain("did not run");
        const saved = (await entries()).slice(before);
        expect(decisions(saved)).toEqual([
          ["TOOL_CALL_ATTEMPT", "requested", undefined],
          ["TOOL_CALL_RESULT", "refused", false],
        ]);
        expect(saved.at(-1)!.metadata!.reason).toBe("The audit entry could not be saved");
        expect(JSON.stringify(saved)).not.toContain("allowed");
      }
      expect(ran).toEqual([]);
      expect(bucket.stored).toBe(storedBefore);
      expect(toolCallAuditHealth()).toMatchObject({ status: "degraded" });

      bucket.status = 200;
      expect(await call("execute", { operationId: "listPets", args: {} })).toContain('{"pets":[]}');
      expect(ran).toHaveLength(1);
    },
    60_000
  );

  it("runs the call when the copy is there, and then says that it was allowed", async () => {
    await startWithBucket();
    expect(await call("execute", { operationId: "listPets", args: {} })).toContain("pets");
    expect(ran).toHaveLength(1);
    expect(decisions(await entries())).toEqual([
      ["TOOL_CALL_ATTEMPT", "requested", undefined],
      ["TOOL_CALL_RESULT", "allowed", true],
    ]);
  });
});

describe("a record that cannot be saved", () => {
  const breakTrail = () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const trail = getProcessWormService()! as { append: unknown };
    trail.append = () => Effect.fail(Object.assign(new Error("full"), { reason: "disk full" }));
  };

  it("is reported, and the call still runs by default", async () => {
    await start();
    breakTrail();
    expect(await call("execute", { operationId: "listPets", args: {} })).toContain("pets");
    expect(ran).toHaveLength(1);
    expect(toolCallAuditHealth()).toMatchObject({
      status: "degraded",
      unsaved: 2,
      lastFailure: { store: "worm" },
    });
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain("record was not saved");
  });

  it("does not hold up calls when the trail gives no answer", async () => {
    await start();
    breakTrail();
    (getProcessWormService()! as { append: unknown }).append = () => Effect.never;
    const startedAt = performance.now();
    const answers = await Promise.all(
      [1, 2, 3].map(() => call("execute", { operationId: "listPets", args: {} }))
    );
    // One limit for the decision and one for the outcome, not one after the other per call.
    expect(performance.now() - startedAt).toBeLessThan(12_000);
    expect(answers.every((answer) => answer.includes("pets"))).toBe(true);
    expect(toolCallAuditHealth()).toMatchObject({
      unsaved: 6,
      lastFailure: { store: "worm", reason: expect.stringContaining("within 5 seconds") },
    });
  }, 20_000);

  it("stops the call when entries are required and the trail gives no answer", async () => {
    await start({ CLAWQL_WORM_REQUIRED: "1" });
    breakTrail();
    (getProcessWormService()! as { append: unknown }).append = () => Effect.never;
    expect(await call("execute", { operationId: "listPets", args: {} })).toContain("did not run");
    expect(ran).toEqual([]);
  }, 20_000);

  it("is reported when the trail is not running at all", async () => {
    await start();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await Effect.runPromise(resetProcessWormForTests());
    await call("cache", { operation: "list" });
    expect(toolCallAuditHealth()).toMatchObject({ status: "degraded" });
  });

  it("stops the call when entries are required", async () => {
    await start({ CLAWQL_WORM_REQUIRED: "1" });
    breakTrail();
    expect(await call("execute", { operationId: "listPets", args: {} })).toContain("did not run");
    expect(await call("memory_ingest", { title: "note", insights: "x" })).toContain("did not run");
    expect(ran).toEqual([]);
  });
});
