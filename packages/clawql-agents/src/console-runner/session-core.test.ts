import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

import {
  assertProjectFolderAllowed,
  ensureProjectWorktree,
  loadStoredWorktreeRecord,
} from "./customer-workspace.js";
import { runSafeGit } from "./safe-git.js";
import { permissionArgumentDigest } from "./permission-digest.js";
import { createConsoleRunnerCore, RUNNER_CANCEL_FORCE_MS } from "./session-core.js";
import { readThreadChangePaths, readThreadTranscript } from "./runner-files.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type SessionEnvelope,
} from "./session-protocol.js";

function fakeAcpAgent(scriptBody: string): string {
  return `#!/usr/bin/env node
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
    ${scriptBody}
  }
});
`;
}

const commonHandlers = `
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
    }`;

async function startCore(input: {
  readonly root: string;
  readonly agentPath: string;
  readonly mode?: "hosted" | "customer";
  readonly timeoutMs?: number;
  readonly projectFolder?: string;
  readonly readLastSeq?: (sessionId: string) => number;
}) {
  const seen: SessionEnvelope[] = [];
  const core = createConsoleRunnerCore({
    hostLabel: "core-test",
    env: { CLAWQL_HOME: input.root, CLAWQL_MANAGED_MULTI_TENANT: "1" },
    resolveLaunch: () => ({ command: input.agentPath, args: [] }),
    workspaceMode: input.mode ?? "customer",
    permissionTimeoutMs: input.timeoutMs,
    deltaFlushMs: 30,
    resolveProjectFolder: () => input.projectFolder ?? null,
    readLastSeq: input.readLastSeq,
    emit: (envelope) => seen.push(envelope),
  });
  return { core, seen };
}

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-partial-project-"));
  execFileSync("git", ["init"], { cwd: project });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
  await writeFile(join(project, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: project });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project });
  return project;
}

function partialTurnStopAgent(finish: "hang" | "cancelled"): string {
  const tail =
    finish === "hang"
      ? "global.promptId = msg.id;"
      : `setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } }) + "\\n");
    }, 120);`;
  return fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      require("node:fs").writeFileSync("stopped-edit.txt", "edited");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "partial-reply" } } } }) + "\\n");
      ${tail}
    }`);
}

async function waitForPartialReply(seen: SessionEnvelope[]): Promise<void> {
  const started = Date.now();
  const arrived = () =>
    seen.some(
      (row) =>
        (row.event.type === "message.delta" && row.event.textDelta.includes("partial-reply")) ||
        (row.event.type === "message.append" &&
          row.event.role === "agent" &&
          row.event.text === "partial-reply")
    );
  while (!arrived() && Date.now() - started < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(arrived()).toBe(true);
}

function expectStoppedTurnArtifacts(input: {
  readonly seen: SessionEnvelope[];
  readonly sessionId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly promptText: string;
}): void {
  expect(
    input.seen.some(
      (row) =>
        row.event.type === "message.append" &&
        row.event.role === "agent" &&
        row.event.text === "partial-reply"
    )
  ).toBe(true);
  expect(
    input.seen.some(
      (row) => row.event.type === "change.upsert" && row.event.path === "stopped-edit.txt"
    )
  ).toBe(true);
  const transcript = readThreadTranscript(input.sessionId, input.env);
  expect(transcript.some((row) => row.role === "user" && row.text === input.promptText)).toBe(true);
  expect(transcript.some((row) => row.role === "assistant" && row.text === "partial-reply")).toBe(
    true
  );
  const idle = input.seen.filter(
    (row) => row.event.type === "session.status" && row.event.status === "idle"
  );
  expect(idle).toHaveLength(1);
  const last = input.seen[input.seen.length - 1];
  expect(last?.event.type).toBe("session.status");
  if (last?.event.type === "session.status") {
    expect(last.event.status).toBe("idle");
    expect(last.event.reason).toBe("cancelled");
  }
}

function envelope(
  sessionId: string,
  seq: number,
  event: SessionEnvelope["event"]
): SessionEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "console_to_runner",
    sessionId,
    seq,
    at: new Date().toISOString(),
    event,
  } as SessionEnvelope;
}

describe("console runner session core", () => {
  it("emits a delta before the turn ends", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-delta-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "hello" } } } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      }, 80);
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_delta", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    const prompt = core.handle(
      envelope("acs_delta", 2, { type: "session.prompt", text: "go" }),
      "org_live"
    );
    const started = Date.now();
    while (!seen.some((row) => row.event.type === "message.delta") && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(seen.some((row) => row.event.type === "message.delta")).toBe(true);
    expect(seen.some((row) => row.event.type === "message.append")).toBe(false);
    await prompt;
    expect(
      seen.some((row) => row.event.type === "message.append" && row.event.text === "hello")
    ).toBe(true);
  });

  it("refuses a permission decision whose digest does not match", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-digest-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { prompt: "Write file?", toolCall: { title: "Write", rawInput: { path: "a.ts", token: "secret-value" } } } }) + "\\n");
    } else if (msg.id === 99 && msg.result) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath, timeoutMs: 5_000 });
    await core.handle(
      envelope("acs_digest", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    const prompt = core.handle(
      envelope("acs_digest", 2, { type: "session.prompt", text: "go" }),
      "org_live"
    );
    const started = Date.now();
    while (
      !seen.some((row) => row.event.type === "permission.request") &&
      Date.now() - started < 2000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const request = seen.find((row) => row.event.type === "permission.request");
    expect(request?.event.type).toBe("permission.request");
    if (request?.event.type === "permission.request") {
      expect(request.event.argumentDigest).toBe(
        permissionArgumentDigest({
          prompt: "Write file?",
          toolCall: { title: "Write", rawInput: { path: "a.ts", token: "secret-value" } },
        })
      );
      expect(request.event.argumentsJson).toContain("[redacted]");
      expect(request.event.argumentsJson).not.toContain("secret-value");
      await core.handle(
        envelope("acs_digest", 3, {
          type: "permission.decide",
          permissionId: request.event.permissionId,
          outcome: "allow-once",
          argumentDigest: "sha256:deadbeef",
          highTierProof: null,
        }),
        "org_live"
      );
    }
    expect(
      seen.some(
        (row) => row.event.type === "session.error" && row.event.code === "permission_mismatch"
      )
    ).toBe(true);
    await core.handle(envelope("acs_digest", 4, { type: "session.cancel" }), "org_live");
    await Promise.race([
      prompt.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 300)),
    ]);
  });

  it("rejects when an approval times out", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-timeout-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      global.promptId = msg.id;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "session/request_permission", params: { prompt: "Allow?" } }) + "\\n");
    } else if (msg.result) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "rejected" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: global.promptId, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath, timeoutMs: 80 });
    await core.handle(
      envelope("acs_timeout", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await core.handle(
      envelope("acs_timeout", 2, { type: "session.prompt", text: "go" }),
      "org_live"
    );
    expect(
      seen.some((row) => row.event.type === "message.append" && row.event.text === "rejected")
    ).toBe(true);
  });

  it("opens a worktree and leaves the customer's branch and files alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-tree-home-"));
    const project = await mkdtemp(join(tmpdir(), "clawql-core-tree-app-"));
    await mkdir(project, { recursive: true });
    execFileSync("git", ["init"], { cwd: project });
    execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
    await writeFile(join(project, "README.md"), "base\n");
    execFileSync("git", ["add", "README.md"], { cwd: project });
    execFileSync("git", ["commit", "-m", "init"], { cwd: project });
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: project })
      .toString()
      .trim();
    await writeFile(join(project, "README.md"), "dirty\n");
    const worktree = ensureProjectWorktree({
      projectFolder: project,
      sessionId: "acs_tree",
      env: { CLAWQL_HOME: root },
    });
    expect(worktree.startsWith(join(root, "worktrees"))).toBe(true);
    expect(
      execFileSync("git", ["branch", "--show-current"], { cwd: project }).toString().trim()
    ).toBe(branch);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: project }).toString()).toContain(
      "README.md"
    );
  });

  it("refuses dangerous project folders", async () => {
    const { homedir } = await import("node:os");
    const { dirname } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "clawql-core-deny-"));
    expect(() => assertProjectFolderAllowed("/", { CLAWQL_HOME: root })).toThrow(
      /cannot be a project/
    );
    expect(() => assertProjectFolderAllowed(homedir(), { CLAWQL_HOME: root })).toThrow(
      /cannot be a project/
    );
    expect(() => assertProjectFolderAllowed(dirname(homedir()), { CLAWQL_HOME: root })).toThrow(
      /cannot be a project/
    );
    expect(() => assertProjectFolderAllowed(join(root, "runner"), { CLAWQL_HOME: root })).toThrow();
  });

  it("allows a project folder under the home folder", async () => {
    const { homedir } = await import("node:os");
    const project = join(homedir(), `clawql-project-allow-${Date.now()}`);
    await mkdir(project, { recursive: true });
    try {
      expect(assertProjectFolderAllowed(project, { CLAWQL_HOME: join(homedir(), ".ClawQL") })).toBe(
        project
      );
    } finally {
      execFileSync("rm", ["-rf", project]);
    }
  });

  it("continues seq from the remembered last seq when lastSeq is stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-seq-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent(commonHandlers), "utf8");
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({
      root,
      agentPath,
      readLastSeq: () => 9,
    });
    await core.handle(
      envelope("acs_seq", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        lastSeq: 5,
      }),
      "org_live"
    );
    expect(seen.find((row) => row.event.type === "session.started")?.seq).toBe(10);
  });

  it("does not report idle after start before the prompt finishes", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-noidle-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent(commonHandlers), "utf8");
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_noidle", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    const startedAt = seen.findIndex((row) => row.event.type === "session.started");
    expect(startedAt).toBeGreaterThanOrEqual(0);
    expect(
      seen
        .slice(startedAt + 1)
        .some((row) => row.event.type === "session.status" && row.event.status === "idle")
    ).toBe(false);
  });

  it("keeps follow-up memory from message 1, including after a runner restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-memory-"));
    const agentPath = join(root, "fake-acp");
    const memPath = join(root, "agent-mem.txt");
    await writeFile(
      agentPath,
      fakeAcpAgent(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_mem" } }) + "\\n");
    } else if (msg.method === "session/load") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      const fs = require("node:fs");
      const mem = ${JSON.stringify(memPath)};
      if (text.includes("remember alpha")) fs.writeFileSync(mem, "alpha");
      const known = fs.existsSync(mem) ? fs.readFileSync(mem, "utf8") : "";
      const reply = text.includes("what was the codeword")
        ? (known || (text.includes("alpha") ? "alpha" : "missing"))
        : "saved";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: reply } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const first = await startCore({ root, agentPath });
    await first.core.handle(
      envelope("acs_mem", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await first.core.handle(
      envelope("acs_mem", 2, { type: "session.prompt", text: "remember alpha" }),
      "org_live"
    );
    await first.core.handle(
      envelope("acs_mem", 3, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await first.core.handle(
      envelope("acs_mem", 4, { type: "session.prompt", text: "what was the codeword" }),
      "org_live"
    );
    expect(
      first.seen.some((row) => row.event.type === "message.append" && row.event.text === "alpha")
    ).toBe(true);

    const restarted = await startCore({ root, agentPath });
    await restarted.core.handle(
      envelope("acs_mem", 5, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        lastSeq: 20,
      }),
      "org_live"
    );
    await restarted.core.handle(
      envelope("acs_mem", 6, { type: "session.prompt", text: "what was the codeword" }),
      "org_live"
    );
    expect(
      restarted.seen.some(
        (row) => row.event.type === "message.append" && row.event.text === "alpha"
      )
    ).toBe(true);
  });

  it("sends the earlier conversation when the agent cannot load a session", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-history-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      const reply = text.includes("what was the codeword")
        ? (text.includes("remember alpha") ? "alpha" : "missing")
        : "saved";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: reply } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_hist", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await core.handle(
      envelope("acs_hist", 2, { type: "session.prompt", text: "remember alpha" }),
      "org_live"
    );
    await core.handle(
      envelope("acs_hist", 3, { type: "session.prompt", text: "what was the codeword" }),
      "org_live"
    );
    expect(
      seen.some((row) => row.event.type === "message.append" && row.event.text === "alpha")
    ).toBe(true);
  });

  it("ignores session/load replay updates before the new answer", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-load-replay-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_load" } }) + "\\n");
    } else if (msg.method === "session/load") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "old1" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "old2" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", title: "Old tool", content: { text: "ran" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      const reply = text.includes("go") ? "fresh" : "primed";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: reply } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_load", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await core.handle(
      envelope("acs_load", 2, { type: "session.prompt", text: "prime" }),
      "org_live"
    );
    await core.handle(envelope("acs_load", 3, { type: "session.prompt", text: "go" }), "org_live");
    expect(
      seen.some((row) => row.event.type === "message.append" && row.event.text === "fresh")
    ).toBe(true);
    expect(
      seen.filter(
        (row) =>
          row.event.type === "message.append" &&
          (row.event.text === "old1" || row.event.text === "old2")
      )
    ).toHaveLength(0);
    expect(
      seen.filter((row) => row.event.type === "activity.append" && row.event.title === "Old tool")
    ).toHaveLength(0);
  });

  it("emits one idle after stop even with a queued follow-up", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-stop-idle-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      global.promptId = msg.id;
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } }) + "\\n");
      }, 120);
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_stop_idle", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    const prompt = core.handle(
      envelope("acs_stop_idle", 2, { type: "session.prompt", text: "first" }),
      "org_live"
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    await core.handle(envelope("acs_stop_idle", 3, { type: "session.cancel" }), "org_live");
    await prompt;
    const idle = seen.filter(
      (row) => row.event.type === "session.status" && row.event.status === "idle"
    );
    expect(idle).toHaveLength(1);
    expect(idle[0]?.event.type === "session.status" && idle[0].event.reason).toBe("cancelled");
  });

  it("does not send a prompt after stop during a slow agent start", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-stop-start-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
      }, 500);
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "should-not-run" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_stop_start", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    const prompt = core.handle(
      envelope("acs_stop_start", 2, { type: "session.prompt", text: "go" }),
      "org_live"
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    await core.handle(envelope("acs_stop_start", 3, { type: "session.cancel" }), "org_live");
    await prompt;
    expect(
      seen.some((row) => row.event.type === "message.append" && row.event.text === "should-not-run")
    ).toBe(false);
    const idle = seen.filter(
      (row) => row.event.type === "session.status" && row.event.status === "idle"
    );
    expect(idle).toHaveLength(1);
    expect(idle[0]?.event.type === "session.status" && idle[0].event.reason).toBe("cancelled");
  });

  it("keeps partial reply and file changes after stop", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-stop-partial-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, partialTurnStopAgent("cancelled"), "utf8");
    await chmod(agentPath, 0o755);
    const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const { core, seen } = await startCore({ root, agentPath, projectFolder: project });
    const sessionId = "acs_stop_partial";
    const promptText = "edit something";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        projectId: "proj_app",
      }),
      "org_live"
    );
    const prompt = core.handle(
      envelope(sessionId, 2, { type: "session.prompt", text: promptText }),
      "org_live"
    );
    await waitForPartialReply(seen);
    await core.handle(envelope(sessionId, 3, { type: "session.cancel" }), "org_live");
    await prompt;
    expectStoppedTurnArtifacts({ seen, sessionId, env, promptText });
  });

  it(
    "keeps partial reply and file changes after forced stop",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "clawql-core-force-partial-"));
      const project = await setupGitProject();
      const agentPath = join(root, "fake-acp");
      await writeFile(agentPath, partialTurnStopAgent("hang"), "utf8");
      await chmod(agentPath, 0o755);
      const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
      const { core, seen } = await startCore({ root, agentPath, projectFolder: project });
      const sessionId = "acs_force_partial";
      const promptText = "edit something";
      await core.handle(
        envelope(sessionId, 1, {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: "",
          codingAgent: "opencode",
          modelId: null,
          projectId: "proj_app",
        }),
        "org_live"
      );
      const prompt = core.handle(
        envelope(sessionId, 2, { type: "session.prompt", text: promptText }),
        "org_live"
      );
      await waitForPartialReply(seen);
      await core.handle(envelope(sessionId, 3, { type: "session.cancel" }), "org_live");
      await new Promise((resolve) => setTimeout(resolve, RUNNER_CANCEL_FORCE_MS + 800));
      await prompt;
      expectStoppedTurnArtifacts({ seen, sessionId, env, promptText });
    },
    RUNNER_CANCEL_FORCE_MS + 5_000
  );

  it("forces idle when the agent ignores cancel", async () => {
    vi.useFakeTimers();
    try {
      const root = await mkdtemp(join(tmpdir(), "clawql-core-cancel-force-"));
      const agentPath = join(root, "fake-acp");
      await writeFile(
        agentPath,
        fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      global.promptId = msg.id;
    }`),
        "utf8"
      );
      await chmod(agentPath, 0o755);
      const { core, seen } = await startCore({ root, agentPath });
      await core.handle(
        envelope("acs_force_idle", 1, {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: "",
          codingAgent: "opencode",
          modelId: null,
        }),
        "org_live"
      );
      const prompt = core.handle(
        envelope("acs_force_idle", 2, { type: "session.prompt", text: "hang" }),
        "org_live"
      );
      await vi.advanceTimersByTimeAsync(20);
      await core.handle(envelope("acs_force_idle", 3, { type: "session.cancel" }), "org_live");
      await vi.advanceTimersByTimeAsync(RUNNER_CANCEL_FORCE_MS);
      await prompt;
      const idle = seen.filter(
        (row) => row.event.type === "session.status" && row.event.status === "idle"
      );
      expect(idle.length).toBeGreaterThanOrEqual(1);
      const lastIdle = idle.at(-1);
      expect(lastIdle?.event.type).toBe("session.status");
      if (lastIdle?.event.type === "session.status") {
        expect(lastIdle.event.reason).toBe("cancelled");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers after restart when session.start and session.prompt arrive together", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-restart-drain-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      const text = msg.params?.prompt?.[0]?.text ?? "go";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "reply:" + text } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({ root, agentPath });
    await core.handle(
      envelope("acs_restart", 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
      }),
      "org_live"
    );
    await core.handle(
      envelope("acs_restart", 2, { type: "session.prompt", text: "first" }),
      "org_live"
    );
    const lastSeq = Math.max(...seen.map((row) => row.seq), 0);
    core.sessions.delete("acs_restart");
    const before = seen.length;
    await core.handle(
      envelope("acs_restart", 3, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        lastSeq,
      }),
      "org_live"
    );
    await core.handle(
      envelope("acs_restart", 4, { type: "session.prompt", text: "after-restart" }),
      "org_live"
    );
    const again = seen.slice(before);
    expect(again.some((row) => row.event.type === "session.error")).toBe(false);
    expect(
      again.some(
        (row) =>
          row.event.type === "message.append" &&
          row.event.role === "agent" &&
          row.event.text.includes("after-restart")
      )
    ).toBe(true);
  });

  it("sends unknown_session after the remembered last seq", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-unknown-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent(commonHandlers), "utf8");
    await chmod(agentPath, 0o755);
    const { core, seen } = await startCore({
      root,
      agentPath,
      readLastSeq: () => 9,
    });
    await core.handle(
      envelope("acs_missing", 1, { type: "session.prompt", text: "go" }),
      "org_live"
    );
    const error = seen.find((row) => row.event.type === "session.error");
    expect(error?.event.type).toBe("session.error");
    if (error?.event.type === "session.error") {
      expect(error.event.code).toBe("unknown_session");
    }
    expect(error?.seq).toBe(10);
  });

  it("keeps the last change list and names the changed setting when local git config is tampered, then resumes after owner accept", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-cfg-refuse-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`${commonHandlers}
    else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
      const fs = require("node:fs");
      if (text.includes("turn1")) fs.writeFileSync("kept.txt", "keep-me\\n");
      if (text.includes("turn3")) fs.writeFileSync("after-accept.txt", "resumed\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok:" + text } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);
    const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const { core, seen } = await startCore({ root, agentPath, projectFolder: project });
    const sessionId = "acs_cfg_keep";

    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        ownerUserId: "user_owner",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        projectId: "proj_app",
      }),
      "org_live"
    );
    await core.handle(
      envelope(sessionId, 2, { type: "session.prompt", text: "turn1" }),
      "org_live"
    );
    expect(
      seen.some((row) => row.event.type === "change.upsert" && row.event.path === "kept.txt")
    ).toBe(true);
    expect(readThreadChangePaths(sessionId, env)).toContain("kept.txt");

    // Plant core.askPass after turn 1.
    execFileSync("git", ["config", "--local", "core.askPass", "/bin/false"], { cwd: project });
    const beforeTurn2 = seen.length;
    await core.handle(
      envelope(sessionId, 3, { type: "session.prompt", text: "turn2" }),
      "org_live"
    );
    const turn2Events = seen.slice(beforeTurn2);
    // Previous change list must NOT be cleared or removed.
    expect(turn2Events.some((row) => row.event.type === "change.remove")).toBe(false);
    expect(readThreadChangePaths(sessionId, env)).toContain("kept.txt");
    // Structured git.config_refused event carries old->new values and pendingConfigHash.
    const refusedEvent = turn2Events.find((row) => row.event.type === "git.config_refused");
    expect(refusedEvent?.event.type).toBe("git.config_refused");
    const firstHash =
      refusedEvent?.event.type === "git.config_refused" ? refusedEvent.event.pendingConfigHash : "";
    expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
    if (refusedEvent?.event.type === "git.config_refused") {
      expect(refusedEvent.event.changedSettings).toContainEqual({
        key: "core.askpass",
        before: null,
        after: "/bin/false",
      });
    }
    // System message & status activity name the exact changed config setting.
    expect(
      turn2Events.filter(
        (row) =>
          row.event.type === "message.append" &&
          row.event.role === "system" &&
          row.event.text.includes("core.askpass")
      )
    ).toHaveLength(1);
    expect(
      turn2Events.filter(
        (row) =>
          row.event.type === "activity.append" &&
          row.event.kind === "status" &&
          row.event.detail.includes("core.askpass")
      )
    ).toHaveLength(1);

    // Consecutive turn with the SAME unaccepted config change must NOT repeat the notice.
    const beforeRepeatTurn = seen.length;
    await core.handle(
      envelope(sessionId, 4, { type: "session.prompt", text: "turn2-repeat" }),
      "org_live"
    );
    const repeatEvents = seen.slice(beforeRepeatTurn);
    expect(repeatEvents.some((row) => row.event.type === "change.remove")).toBe(false);
    expect(repeatEvents.some((row) => row.event.type === "git.config_refused")).toBe(false);
    expect(
      repeatEvents.some((row) => row.event.type === "message.append" && row.event.role === "system")
    ).toBe(false);
    expect(
      repeatEvents.some(
        (row) => row.event.type === "activity.append" && row.event.title === "Git config changed"
      )
    ).toBe(false);

    // A DIFFERENT config change emits a fresh refusal notice with a new hash.
    execFileSync("git", ["config", "--local", "core.askPass", "/bin/true"], { cwd: project });
    const beforeChangedTurn = seen.length;
    await core.handle(
      envelope(sessionId, 5, { type: "session.prompt", text: "turn2-changed" }),
      "org_live"
    );
    const changedEvents = seen.slice(beforeChangedTurn);
    const secondRefused = changedEvents.find((row) => row.event.type === "git.config_refused");
    expect(secondRefused?.event.type).toBe("git.config_refused");
    const secondHash =
      secondRefused?.event.type === "git.config_refused"
        ? secondRefused.event.pendingConfigHash
        : "";
    expect(secondHash).toMatch(/^[0-9a-f]{64}$/);
    expect(secondHash).not.toBe(firstHash);

    // control.invoke git.accept_config rejects stale hash and non-owner, succeeds for owner.
    const beforeControl = seen.length;
    await core.handle(
      envelope(sessionId, 6, {
        type: "control.invoke",
        requestId: "ctrl_stale",
        ownerUserId: "user_owner",
        command: { kind: "git.accept_config", expectedConfigHash: firstHash },
      }),
      "org_live"
    );
    const staleResult = seen
      .slice(beforeControl)
      .find((row) => row.event.type === "control.result" && row.event.requestId === "ctrl_stale");
    expect(staleResult?.event.type === "control.result" && staleResult.event.ok).toBe(false);

    await core.handle(
      envelope(sessionId, 7, {
        type: "control.invoke",
        requestId: "ctrl_nonowner",
        ownerUserId: "user_other",
        command: { kind: "git.accept_config", expectedConfigHash: secondHash },
      }),
      "org_live"
    );
    const nonOwnerResult = seen
      .slice(beforeControl)
      .find(
        (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_nonowner"
      );
    expect(nonOwnerResult?.event.type === "control.result" && nonOwnerResult.event.ok).toBe(false);

    await core.handle(
      envelope(sessionId, 8, {
        type: "control.invoke",
        requestId: "ctrl_accept",
        ownerUserId: "user_owner",
        command: { kind: "git.accept_config", expectedConfigHash: secondHash },
      }),
      "org_live"
    );
    const acceptResult = seen
      .slice(beforeControl)
      .find((row) => row.event.type === "control.result" && row.event.requestId === "ctrl_accept");
    expect(acceptResult?.event.type === "control.result" && acceptResult.event.ok).toBe(true);

    const beforeTurn3 = seen.length;
    await core.handle(
      envelope(sessionId, 9, { type: "session.prompt", text: "turn3" }),
      "org_live"
    );
    const turn3Events = seen.slice(beforeTurn3);
    expect(
      turn3Events.some(
        (row) => row.event.type === "change.upsert" && row.event.path === "after-accept.txt"
      )
    ).toBe(true);
    expect(readThreadChangePaths(sessionId, env)).toContain("kept.txt");
    expect(readThreadChangePaths(sessionId, env)).toContain("after-accept.txt");
  });

  it("emits git.config_refused (deduplicated) when a control command fails with SafeGitError after adding a remote, and unblocks after accept", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-core-ctrl-refuse-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    await writeFile(agentPath, fakeAcpAgent(commonHandlers), "utf8");
    await chmod(agentPath, 0o755);
    const env = { CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const seen: SessionEnvelope[] = [];
    const core = createConsoleRunnerCore({
      hostLabel: "core-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (envlp) => seen.push(envlp),
      // Simulate a full-scope PR push/prepare control command calling runSafeGit.
      handleAdditionalControlCommand: async (session, command) => {
        if (command.kind === "workspace.files.list" && command.query === "__simulate_pr_push__") {
          const rec = loadStoredWorktreeRecord(session.sessionId, session.env);
          const out = runSafeGit(rec, ["status", "--short"], { configScope: "full" });
          return { pushed: true, status: out };
        }
        return undefined;
      },
    });
    const sessionId = "acs_ctrl_pr_refuse";

    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        ownerUserId: "user_owner",
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        projectId: "proj_app",
      }),
      "org_live"
    );

    // Customer adds a remote with credentials in their checkout.
    execFileSync(
      "git",
      ["remote", "add", "upstream", "https://alice:s3cr3t@github.com/upstream/repo.git"],
      { cwd: project }
    );

    // Control command simulating PR push fails with SafeGitError under full scope.
    const beforeFirst = seen.length;
    await core.handle(
      envelope(sessionId, 2, {
        type: "control.invoke",
        requestId: "ctrl_pr_1",
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list", query: "__simulate_pr_push__" },
      }),
      "org_live"
    );
    const firstEvents = seen.slice(beforeFirst);
    const refused = firstEvents.find((row) => row.event.type === "git.config_refused");
    expect(refused?.event.type).toBe("git.config_refused");
    const pendingHash =
      refused?.event.type === "git.config_refused" ? refused.event.pendingConfigHash : "";
    expect(pendingHash).toMatch(/^[0-9a-f]{64}$/);
    if (refused?.event.type === "git.config_refused") {
      expect(refused.event.changedSettings).toContainEqual({
        key: "remote.upstream.url",
        before: null,
        after: "https://[redacted]@github.com/upstream/repo.git",
      });
    }
    expect(JSON.stringify(firstEvents)).not.toContain("s3cr3t");

    const ctrlRes = firstEvents.find(
      (row) => row.event.type === "control.result" && row.event.requestId === "ctrl_pr_1"
    );
    expect(ctrlRes?.event.type === "control.result" && ctrlRes.event.ok).toBe(false);
    if (ctrlRes?.event.type === "control.result") {
      const parsed = JSON.parse(ctrlRes.event.payloadJson ?? "{}") as {
        gitConfigRefused?: { pendingConfigHash?: string };
      };
      expect(parsed.gitConfigRefused?.pendingConfigHash).toBe(pendingHash);
    }

    // Repeating the same refused control command does NOT duplicate git.config_refused.
    const beforeRepeat = seen.length;
    await core.handle(
      envelope(sessionId, 3, {
        type: "control.invoke",
        requestId: "ctrl_pr_2",
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list", query: "__simulate_pr_push__" },
      }),
      "org_live"
    );
    expect(seen.slice(beforeRepeat).some((row) => row.event.type === "git.config_refused")).toBe(
      false
    );

    // Owner accepts with expectedConfigHash and retrying PR control succeeds.
    await core.handle(
      envelope(sessionId, 4, {
        type: "control.invoke",
        requestId: "ctrl_pr_accept",
        ownerUserId: "user_owner",
        command: { kind: "git.accept_config", expectedConfigHash: pendingHash },
      }),
      "org_live"
    );
    const beforeRetry = seen.length;
    await core.handle(
      envelope(sessionId, 5, {
        type: "control.invoke",
        requestId: "ctrl_pr_3",
        ownerUserId: "user_owner",
        command: { kind: "workspace.files.list", query: "__simulate_pr_push__" },
      }),
      "org_live"
    );
    const retryRes = seen
      .slice(beforeRetry)
      .find((row) => row.event.type === "control.result" && row.event.requestId === "ctrl_pr_3");
    expect(retryRes?.event.type === "control.result" && retryRes.event.ok).toBe(true);
  });
});
