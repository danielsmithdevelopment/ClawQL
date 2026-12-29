import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { readAuditLogText } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  listAgentChatRegisteredAcpAgentsEffect,
  parseAcpLaunchCommand,
  registerAgentChatAcpAgentEffect,
} from "./agent-chat-acp-hatch";
import { listOfficialCodingAgentsEffect } from "./agent-chat-inventory";
import { listAgentChatProvidersEffect, sendAgentChatTurnEffect } from "./agent-chat-turn";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-acp-hatch-"));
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
  const root = await mkdtemp(join(tmpdir(), "clawql-acp-hatch-repo-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await runGit(work, ["init"]);
  await runGit(work, ["config", "user.email", "test@example.test"]);
  await runGit(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# hatch fixture\n", "utf8");
  await runGit(work, ["add", "README.md"]);
  await runGit(work, ["commit", "-m", "init"]);
  await runGit(work, ["branch", "-M", "main"]);
  await runGit(root, ["clone", "--bare", work, bare]);
  return {
    fullName: "acme/widgets",
    ref: "main",
    cloneUrl: `file://${bare}`,
  };
}

function fakeAcpAgent(captureArgvPath: string): string {
  return `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(captureArgvPath)}, JSON.stringify(process.argv));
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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_hatch", configOptions: [{ id: "model", category: "model", currentValue: "hatch/model" }] } }) + "\\n");
    } else if (msg.method === "session/cancel") {
      return;
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hatch-ok" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`;
}

describe("agent chat ACP hatch", () => {
  it("lets an org admin register a command and journals the registration", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    const created = await Effect.runPromise(
      registerAgentChatAcpAgentEffect({
        orgId: "org_live",
        name: "Lab ACP",
        command: "lab-acp --stdio",
        actor: "dana@example.test",
        isAdmin: true,
        env,
      })
    );
    expect(created.name).toBe("Lab ACP");
    expect(created.command).toBe("lab-acp --stdio");
    expect(created.argv).toEqual(["lab-acp", "--stdio"]);

    const listed = await Effect.runPromise(
      listAgentChatRegisteredAcpAgentsEffect({ orgId: "org_live", env })
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);

    const audit = await readAuditLogText({
      path: join(home, "Dashboard", "audit-chain.jsonl"),
      orgId: "org_live",
      env,
    });
    expect(audit).toMatch(/agent_chat\.acp_agent\.register/);
    expect(audit).toContain('"cryptoVersion":"v1"');
    expect(audit).not.toMatch(/Lab ACP/);
    const decryptedAudit = await Effect.runPromise(
      loadManagedAuditChainRecordsEffect({ orgId: "org_live", env })
    );
    expect(decryptedAudit.some((row) => row.outcome.includes("Lab ACP"))).toBe(true);
  });

  it("refuses a non-admin registration", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    await expect(
      Effect.runPromise(
        registerAgentChatAcpAgentEffect({
          orgId: "org_live",
          name: "Lab ACP",
          command: "lab-acp --stdio",
          actor: "member@example.test",
          isAdmin: false,
          env,
        })
      )
    ).rejects.toThrow(/Org admin role required/);
    const listed = await Effect.runPromise(
      listAgentChatRegisteredAcpAgentsEffect({ orgId: "org_live", env })
    );
    expect(listed).toHaveLength(0);
  });

  it("refuses a shell pipeline and shell metacharacters", () => {
    expect(() => parseAcpLaunchCommand("lab-acp | tee out")).toThrow(/Shell pipelines/);
    expect(() => parseAcpLaunchCommand("lab-acp --stdio; rm -rf /")).toThrow(/metacharacters/);
    expect(() => parseAcpLaunchCommand("lab-acp && other")).toThrow(/metacharacters/);
  });

  it("does not make a missing binary selectable", async () => {
    const home = await tempHome();
    const emptyBin = join(home, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    const env = {
      ...liveEnv(home, emptyBin),
      PATH: emptyBin,
    };
    const created = await Effect.runPromise(
      registerAgentChatAcpAgentEffect({
        orgId: "org_live",
        name: "Missing ACP",
        command: "missing-hatch-acp --acp",
        actor: "dana@example.test",
        isAdmin: true,
        env,
      })
    );
    const listed = await Effect.runPromise(
      listAgentChatRegisteredAcpAgentsEffect({ orgId: "org_live", env })
    );
    expect(listed[0]?.present).toBe(false);
    expect(listed[0]?.launch).toBeNull();
    expect(listed[0]?.reason).toMatch(/not installed on this server/);

    const providers = await Effect.runPromise(listAgentChatProvidersEffect(env, "org_live"));
    const row = providers.find((provider) => provider.id === created.id);
    expect(row?.available).toBe(false);
    expect(row?.models).toEqual([]);
    expect(row?.reason).toBe("Missing ACP is not installed on this server.");
  });

  it("passes a registered command that exists to the ACP launch path", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const argvPath = join(home, "argv.json");
    const binary = "clawql-hatch-acp";
    const agentPath = join(bin, binary);
    await writeFile(agentPath, fakeAcpAgent(argvPath), "utf8");
    await chmod(agentPath, 0o755);
    const env = liveEnv(home, bin);
    const created = await Effect.runPromise(
      registerAgentChatAcpAgentEffect({
        orgId: "org_live",
        name: "Hatch ACP",
        command: `${binary} --acp`,
        actor: "dana@example.test",
        isAdmin: true,
        env,
      })
    );
    const listed = await Effect.runPromise(
      listAgentChatRegisteredAcpAgentsEffect({ orgId: "org_live", env })
    );
    expect(listed[0]?.launch).toEqual({ command: agentPath, args: ["--acp"] });

    const providers = await Effect.runPromise(listAgentChatProvidersEffect(env, "org_live"));
    expect(providers.find((provider) => provider.id === created.id)?.available).toBe(true);

    const official = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
    expect(official.map((row) => row.id)).toContain("droid");
    expect(official.map((row) => row.id)).toContain("hermes");
    expect(official.map((row) => row.id)).toContain("openclaw");
    expect(official.map((row) => row.id)).not.toContain("amp");

    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: created.id,
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository: await fixtureRepository(),
        env,
      })
    );
    expect(session.status).toBe("idle");
    expect(session.messages.find((message) => message.role === "agent")?.text).toBe("hatch-ok");
    const argv = JSON.parse(await readFile(argvPath, "utf8")) as string[];
    expect(argv[1]).toBe(agentPath);
    expect(argv.slice(2)).toEqual(["--acp"]);
  });
});
