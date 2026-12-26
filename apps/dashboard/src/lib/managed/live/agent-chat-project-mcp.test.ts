import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  acpServerFromProjectMcp,
  customerMcpJournalNote,
  resolveProjectSkillPath,
  resolveProjectTurnAttachmentsEffect,
} from "./agent-chat-project-mcp";
import {
  parseProjectMcpCommand,
  parseProjectMcpServersInput,
} from "./agent-chat-project-mcp-config";
import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  addAgentChatRegisteredRepositoryEffect,
  updateAgentChatRepositoryProjectMcpEffect,
} from "./agent-chat-repository-registry";
import { sendAgentChatTurnEffect } from "./agent-chat-turn";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-project-mcp-"));
}

function liveEnv(home: string, pathEnv: string): NodeJS.ProcessEnv {
  const inherited = process.env.PATH ?? "";
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    PATH: pathEnv ? `${pathEnv}${delimiter}${inherited}` : inherited,
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
  };
}

async function runGit(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args}`))));
  });
}

async function fixtureRepository(): Promise<{
  fullName: string;
  ref: string;
  cloneUrl: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "clawql-project-mcp-repo-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await runGit(work, ["init"]);
  await runGit(work, ["config", "user.email", "test@example.test"]);
  await runGit(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# fixture\n", "utf8");
  await mkdir(join(work, "skills", "review"), { recursive: true });
  await writeFile(join(work, "skills", "review", "SKILL.md"), "# review\n", "utf8");
  await runGit(work, ["add", "."]);
  await runGit(work, ["commit", "-m", "init"]);
  await runGit(work, ["branch", "-M", "main"]);
  await runGit(root, ["clone", "--bare", work, bare]);
  return {
    fullName: "acme/widgets",
    ref: "main",
    cloneUrl: `file://${bare}`,
  };
}

function fakeAcpAgent(captureNewSessionPath: string): string {
  return `#!/usr/bin/env node
const captureNewSessionPath = ${JSON.stringify(captureNewSessionPath)};
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      require("node:fs").writeFileSync(captureNewSessionPath, JSON.stringify(msg.params ?? {}));
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake", configOptions: [{ id: "model", category: "model", currentValue: "fake/model" }] } }) + "\\n");
    } else if (msg.method === "session/cancel") {
      return;
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mcp-ok" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`;
}

describe("agent-chat project MCP (P12)", () => {
  it("maps a recorded URL or command into an ACP server entry", () => {
    expect(
      acpServerFromProjectMcp({
        name: "acme-tools",
        url: "https://mcp.example.test/mcp",
        command: null,
      })
    ).toEqual({
      name: "acme-tools",
      url: "https://mcp.example.test/mcp",
      transport: "streamable-http",
    });
    expect(
      acpServerFromProjectMcp({
        name: "local-tools",
        url: null,
        command: "npx -y @example/mcp",
      })
    ).toEqual({
      name: "local-tools",
      command: "npx",
      args: ["-y", "@example/mcp"],
    });
  });

  it("labels a customer server Outside gateway", () => {
    const note = customerMcpJournalNote({
      name: "acme-tools",
      url: "https://mcp.example.test/mcp",
      command: null,
    });
    expect(note).toMatch(/Outside gateway/);
    expect(note).toMatch(/does not pass through the Ontologiql gateway/);
    expect(note).not.toMatch(/NativeToolGate applies/);
  });

  it("refuses a skill path that escapes the workspace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "clawql-skill-ws-"));
    await expect(
      resolveProjectSkillPath({
        recordedPath: "../outside",
        workspaceAbs: workspace,
        allowlist: [],
      })
    ).rejects.toThrow(/escape|allowlist|workspace/i);
    await expect(
      resolveProjectSkillPath({
        recordedPath: "/etc/passwd",
        workspaceAbs: workspace,
        allowlist: [],
      })
    ).rejects.toThrow(/workspace or an admin allowlist/);
  });

  it("allows a skill path inside the workspace or an admin allowlist", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "clawql-skill-ok-"));
    await mkdir(join(workspace, "skills", "review"), { recursive: true });
    const inside = await resolveProjectSkillPath({
      recordedPath: "skills/review",
      workspaceAbs: workspace,
      allowlist: [],
    });
    expect(inside.startsWith(workspace)).toBe(true);

    const allowedRoot = await mkdtemp(join(tmpdir(), "clawql-skill-allow-"));
    await mkdir(join(allowedRoot, "shared"), { recursive: true });
    const allowed = await resolveProjectSkillPath({
      recordedPath: join(allowedRoot, "shared"),
      workspaceAbs: workspace,
      allowlist: [allowedRoot],
    });
    expect(allowed.startsWith(allowedRoot)).toBe(true);
  });

  it("refuses a customer MCP command with shell metacharacters or a path", () => {
    expect(() => parseProjectMcpCommand("npx -y @example/mcp")).not.toThrow();
    expect(() => parseProjectMcpCommand("npx -y pkg; rm -rf /")).toThrow(/metacharacters/);
    expect(() => parseProjectMcpCommand("/usr/bin/npx -y pkg")).toThrow(/PATH/);
    expect(() =>
      parseProjectMcpServersInput([{ name: "local-tools", command: "npx -y @example/mcp" }])
    ).not.toThrow();
    expect(() =>
      parseProjectMcpServersInput([{ name: "local-tools", command: "npx $(whoami)" }])
    ).toThrow(/metacharacters/);
  });

  it("refuses the reserved clawql name", () => {
    expect(() =>
      parseProjectMcpServersInput([{ name: "clawql", url: "https://mcp.example.test/mcp" }])
    ).toThrow(/reserved/);
  });

  it("injects a configured server, journals Outside gateway, and attaches a workspace skill path", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const capturePath = join(home, "session-new.json");
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent(capturePath), "utf8");
    await chmod(opencodePath, 0o755);
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.test",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    };
    const orgId = "org_live";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "admin@example.test",
        env,
      })
    );
    await Effect.runPromise(
      updateAgentChatRepositoryProjectMcpEffect({
        orgId,
        repositoryId: registered.id,
        mcpServers: [{ name: "acme-tools", url: "https://mcp.example.test/mcp" }],
        skillPaths: ["skills/review"],
        actor: "admin@example.test",
        env,
      })
    );
    const chain = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(chain.some((row) => row.action === "agent_chat.repository.mcp")).toBe(true);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId,
        actor: "dana@example.test",
        repository,
        repositoryId: registered.id,
        env,
      })
    );
    expect(session.status).toBe("idle");
    const customer = session.activity?.find((row) => row.title === "Customer MCP attached");
    expect(customer?.detail).toMatch(/Outside gateway/);
    expect(customer?.detail).toMatch(/acme-tools/);
    expect(session.activity?.some((row) => row.title === "Project skills attached")).toBe(true);

    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      mcpServers?: Array<{ name?: string; url?: string }>;
      additionalDirectories?: string[];
    };
    expect(captured.mcpServers?.some((row) => row.name === "clawql")).toBe(true);
    expect(captured.mcpServers?.some((row) => row.name === "acme-tools")).toBe(true);
    expect(captured.mcpServers?.find((row) => row.name === "acme-tools")?.url).toBe(
      "https://mcp.example.test/mcp"
    );
    expect(captured.additionalDirectories?.some((dir) => dir.endsWith("skills/review"))).toBe(true);
  }, 30_000);

  it("refuses a stored skill path that escapes when the turn starts", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    const orgId = "org_live";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "admin@example.test",
        env,
      })
    );
    await Effect.runPromise(
      updateAgentChatRepositoryProjectMcpEffect({
        orgId,
        repositoryId: registered.id,
        skillPaths: ["../../etc"],
        actor: "admin@example.test",
        env,
      })
    );
    const workspace = join(home, "ws");
    await mkdir(workspace, { recursive: true });
    await expect(
      Effect.runPromise(
        resolveProjectTurnAttachmentsEffect({
          orgId,
          repositoryId: registered.id,
          workspaceAbs: workspace,
          env,
        })
      )
    ).rejects.toThrow(/escape|workspace|allowlist/i);
  });
});
