import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  stdioTransportMock: vi.fn(),
  clientConnectMock: vi.fn(),
  clientListToolsMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: hoisted.spawnMock,
  };
});

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: hoisted.stdioTransportMock,
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class MockMcpClient {
    connect = hoisted.clientConnectMock;
    listTools = hoisted.clientListToolsMock;
  },
}));

import { executeNativeCli } from "./native-cli.js";
import { loadMcpSourceOperations } from "../spec/mcp-source-loader.js";
import type { Operation } from "../spec/operation-types.js";
import type { CustomSourceEntry } from "../spec/custom-sources-types.js";
import { HOSTED_GATEWAY_PROCESS_BLOCKED_MESSAGE } from "../config/hosted-gateway-mode.js";

function mockSpawnSuccess(stdout = "ok\n"): void {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn() };
  child.kill = vi.fn();
  hoisted.spawnMock.mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.emit("data", stdout);
      child.emit("close", 0);
    });
    return child;
  });
}

const cliOp: Operation = {
  id: "cli__demo__run",
  method: "CLI",
  path: "/cli/demo",
  flatPath: "cli/demo",
  description: "demo",
  resource: "demo",
  parameters: {},
  scopes: [],
  protocolKind: "cli",
  nativeCli: {
    sourceId: "demo",
    command: process.execPath,
    args: ["-e", "console.log('ok')"],
    env: { DEMO_EXTRA: "1" },
  },
};

const stdioMcpEntry: CustomSourceEntry = {
  id: "stdio-src",
  name: "Stdio MCP",
  kind: "mcp",
  addedAt: new Date().toISOString(),
  mcpCommand: process.execPath,
  mcpArgs: ["-e", "process.exit(0)"],
  mcpEnv: { MCP_EXTRA: "1" },
};

describe("hosted gateway process refusal (T06)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    hoisted.spawnMock.mockReset();
    hoisted.stdioTransportMock.mockReset();
    hoisted.clientConnectMock.mockReset();
    hoisted.clientListToolsMock.mockReset();
    hoisted.clientConnectMock.mockResolvedValue(undefined);
    hoisted.clientListToolsMock.mockResolvedValue({ tools: [] });
    hoisted.stdioTransportMock.mockImplementation(() => ({ kind: "stdio" }));
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.NEXT_PUBLIC_CLAWQL_MANAGED_ORG_ID;
    process.env.MARKER_HOST_ENV_FOR_T06 = "host-secret-marker";
  });

  afterEach(() => {
    process.env = { ...saved };
    vi.clearAllMocks();
  });

  it("refuses executeNativeCli in hosted mode without spawning", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";

    const result = await executeNativeCli(cliOp, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe(HOSTED_GATEWAY_PROCESS_BLOCKED_MESSAGE);
    }
    expect(hoisted.spawnMock).not.toHaveBeenCalled();
  });

  it("executeNativeCli still spawns with merged env when self-hosted", async () => {
    mockSpawnSuccess();

    const result = await executeNativeCli(cliOp, {});

    expect(result.ok).toBe(true);
    expect(hoisted.spawnMock).toHaveBeenCalledTimes(1);
    const spawnOptions = hoisted.spawnMock.mock.calls[0]?.[2] as { env?: NodeJS.ProcessEnv };
    expect(spawnOptions?.env?.DEMO_EXTRA).toBe("1");
    expect(spawnOptions?.env?.MARKER_HOST_ENV_FOR_T06).toBe("host-secret-marker");
  });

  it("refuses stdio MCP source load in hosted mode without StdioClientTransport", async () => {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";

    const ops = await loadMcpSourceOperations([stdioMcpEntry]);

    expect(ops).toHaveLength(0);
    expect(hoisted.stdioTransportMock).not.toHaveBeenCalled();
    expect(hoisted.clientConnectMock).not.toHaveBeenCalled();
  });

  it("stdio MCP source load still passes merged env when self-hosted", async () => {
    const ops = await loadMcpSourceOperations([stdioMcpEntry]);

    expect(ops).toHaveLength(0);
    expect(hoisted.stdioTransportMock).toHaveBeenCalledTimes(1);
    const transportOpts = hoisted.stdioTransportMock.mock.calls[0]?.[0] as {
      env?: Record<string, string>;
    };
    expect(transportOpts.env?.MCP_EXTRA).toBe("1");
    expect(transportOpts.env?.MARKER_HOST_ENV_FOR_T06).toBe("host-secret-marker");
  });
});
