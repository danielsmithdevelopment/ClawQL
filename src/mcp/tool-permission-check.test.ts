/**
 * Every MCP tool must check the caller's key permissions before it does anything.
 * A tool added without the check fails here, whichever way it is registered.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CIMD_DEFAULT_SCOPES } from "clawql-auth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ensureClawqlApi, resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { decideAtrToolScope } from "./atr-tool-scope.js";
import { runWithMcpRequestContext } from "./mcp-request-context.js";
import { createRegisteredMcpServer } from "./mcp-server-factory.js";
import { resetOptionalToolDepsForTests, wireOptionalToolDeps } from "./tools.js";

type Handler = (args: unknown, extra: unknown) => Promise<unknown>;

const on = { enabled: true };
const EVERY_TOOL_ENV: Record<string, string> = {
  CLAWQL_INSTANCE_SPEC: JSON.stringify({
    tier: "enterprise",
    memory: on,
    documents: {
      ...on,
      onyx: on,
      idpPipeline: on,
      idpClassifier: on,
      langextract: on,
      pdfInspector: on,
      anydoc: on,
    },
    automation: { schedule: on, notify: on, workflow: on, argocd: on, hitlLabelStudio: on },
    sandbox: on,
    data: on,
    web: on,
    ontology: { ...on, writes: on },
    ouroboros: { ...on, langfuseEval: on },
    observability: on,
    chatgptExtensions: on,
  }),
  CLAWQL_EXTERNAL_INGEST: "1",
  CLAWQL_ENABLE_CLAWQL_SQL_ALIAS: "1",
  CLAWQL_ENABLE_PLAIN_PROXY: "1",
  CLAWQL_ENABLE_PROGRAMS: "1",
  CLAWQL_ENABLE_CONSOLE_LINK: "1",
  CLAWQL_ENABLE_DOCS_SEARCH: "1",
  CLAWQL_WEB_SEARCH_PROVIDER: "searxng",
  CLAWQL_SEARXNG_URL: "http://127.0.0.1:9",
};

const CHATGPT_TOOLS = [
  "clawql_console",
  "clawql_evidence",
  "clawql_mentions_search",
  "clawql_open_file",
  "clawql_settings_read",
  "clawql_settings_update",
];

describe("every MCP tool checks the key's permissions", () => {
  const saved: Record<string, string | undefined> = {};
  let home: string;
  let tools: Record<string, { handler: Handler }>;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-tool-permission-"));
    for (const [key, value] of Object.entries({ ...EVERY_TOOL_ENV, CLAWQL_HOME: home })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    resetClawqlApiForTests();
    resetOptionalToolDepsForTests();
    await ensureClawqlApi();
    await wireOptionalToolDeps();
    tools = (
      createRegisteredMcpServer() as unknown as {
        _registeredTools: Record<string, { handler: Handler }>;
      }
    )._registeredTools;
  }, 60_000);

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetClawqlApiForTests();
    resetOptionalToolDepsForTests();
    rmSync(home, { recursive: true, force: true });
  });

  it("refuses every registered tool when the key has no permissions", async () => {
    const names = Object.keys(tools);
    // The list must really hold the optional tools, or this test proves little.
    expect(names).toEqual(
      expect.arrayContaining([
        ...CHATGPT_TOOLS,
        "sources_propose",
        "memory_ingest",
        "memory_sync",
        "schedule",
        "sandbox_exec",
        "data_ingest",
        "execute_program",
        "proxy_call",
        "web_fetch",
      ])
    );
    const notRefused: string[] = [];
    for (const name of names) {
      const answer = await runWithMcpRequestContext({ atrScopeTokens: [] }, () =>
        tools[name]!.handler({}, {})
      ).catch((error: unknown) => String(error));
      if (!/refused: authenticated session has empty ATR scope/.test(JSON.stringify(answer))) {
        notRefused.push(name);
      }
    }
    expect(notRefused).toEqual([]);
  });

  it("registers tools only through a wrapper that makes the check", () => {
    // Also covers a tool behind a switch the test above does not turn on.
    const sources = [
      "src",
      ...readdirSync("packages").map((name) => join("packages", name, "src")),
    ].flatMap((dir) => {
      try {
        return readdirSync(dir, { recursive: true, encoding: "utf8" })
          .filter((file) => /\.ts$/.test(file) && !/\.test\.ts$/.test(file))
          .map((file) => join(dir, file));
      } catch {
        return [];
      }
    });
    const registration = /\bserver\s*\.\s*(?:tool|registerTool)\(/g;
    const unwrapped: string[] = [];
    let found = 0;
    for (const file of sources) {
      const [, ...calls] = readFileSync(file, "utf8").split(registration);
      for (const call of calls) {
        found += 1;
        // registerPluginMcpTools wraps first and passes the result as `handler`.
        const wrapped = /wrapRegisteredMcpToolHandler\(|governNativeHandler\(/.test(call);
        const plugin =
          file === join("src", "mcp", "tools.ts") && /^tool\.name,.*handler\);/s.test(call);
        if (!wrapped && !plugin) unwrapped.push(`${file}: ${call.trim().slice(0, 60)}`);
      }
    }
    expect(found).toBeGreaterThan(20);
    expect(unwrapped).toEqual([]);
  });

  it.each<[string, readonly string[], readonly string[]]>([
    ["the default console key", ["execute", "search", "memory"], CHATGPT_TOOLS],
    [
      "every console permission",
      ["execute", "search", "memory", "inference", "models", "decision", "events"],
      CHATGPT_TOOLS,
    ],
    [
      "a Tools key",
      ["execute", "search"],
      ["clawql_console", "clawql_evidence", "clawql_settings_read", "clawql_settings_update"],
    ],
    [
      "a trusted OAuth client's fallback",
      CIMD_DEFAULT_SCOPES,
      ["clawql_console", "clawql_evidence", "clawql_settings_read", "clawql_settings_update"],
    ],
    [
      "a Memory key",
      ["memory"],
      ["clawql_console", "clawql_mentions_search", "clawql_open_file", "clawql_settings_read"],
    ],
    ["a search-only key", ["search"], ["clawql_console", "clawql_settings_read"]],
    ["a Models key", ["inference", "models"], ["clawql_console", "clawql_settings_read"]],
    ["a key with every permission", ["*"], CHATGPT_TOOLS],
  ])("%s can use the expected ChatGPT tools", (_name, scope, allowed) => {
    expect(CHATGPT_TOOLS.filter((tool) => decideAtrToolScope(tool, scope).allow)).toEqual(allowed);
  });
});
