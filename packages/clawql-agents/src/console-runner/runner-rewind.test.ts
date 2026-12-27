import { execFileSync } from "node:child_process";
import { appendFile, chmod, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  getRunnerCheckpoint,
  readRunnerCheckpointFile,
  rememberRunnerCheckpoint,
} from "./runner-checkpoint-registry.js";
import { readThreadAcpSessionId, readThreadTranscript } from "./runner-files.js";
import { createConsoleRunnerCore } from "./session-core.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type SessionEnvelope,
} from "./session-protocol.js";

const GIT_TEST_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "commit.gpgsign",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
};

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

async function setupGitProject(): Promise<string> {
  const project = await mkdtemp(join(tmpdir(), "clawql-rewind-proj-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: project, env: GIT_TEST_ENV });
  execFileSync("git", ["config", "user.email", "dev@example.com"], {
    cwd: project,
    env: GIT_TEST_ENV,
  });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: project, env: GIT_TEST_ENV });
  await writeFile(join(project, "app.txt"), "initial\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: project, env: GIT_TEST_ENV });
  execFileSync("git", ["commit", "-m", "init"], { cwd: project, env: GIT_TEST_ENV });
  return project;
}

describe("runner rewind, preview, and diffs controls (T42 PR 2)", () => {
  it("previews and restores overwritten untracked files, resets ACP session, and truncates transcript on rewind", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-rewind-reset-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    const logPath = join(root, "acp-calls.jsonl");
    const sessionCounterPath = join(root, "acp-counter.txt");

    await writeFile(
      agentPath,
      fakeAcpAgent(`
      const fs = require("node:fs");
      const logFile = ${JSON.stringify(logPath)};
      const counterFile = ${JSON.stringify(sessionCounterPath)};
      function logCall(entry) { fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n"); }
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } }) + "\\n");
      } else if (msg.method === "session/new") {
        const next = (fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0) + 1;
        fs.writeFileSync(counterFile, String(next));
        const sid = "acp_sess_" + next;
        logCall({ method: "session/new", sessionId: sid });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }) + "\\n");
      } else if (msg.method === "session/load") {
        logCall({ method: "session/load", sessionId: msg.params.sessionId });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
        logCall({ method: "session/prompt", sessionId: msg.params.sessionId, text });
        if (text.includes("turn1")) {
          fs.writeFileSync("app.txt", "after-turn-1\\n");
          fs.writeFileSync("draft.txt", "v1\\n");
        } else if (text.includes("turn2")) {
          fs.writeFileSync("app.txt", "after-turn-2\\n");
          fs.writeFileSync("draft.txt", "v2\\n");
          fs.writeFileSync("turn2-only.txt", "secret-turn-2\\n");
        }
        const reply = text.includes("check-memory")
          ? ("sees_alpha=" + text.includes("alpha-keep") + ",sees_beta=" + text.includes("beta-forget"))
          : ("ack:" + text.slice(0, 30));
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: reply } } } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const core = createConsoleRunnerCore({
      hostLabel: "rewind-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_rewind_reset";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        projectId: "proj_app",
        ownerUserId: "user-owner",
      }),
      "org_live"
    );

    // Turn 1 creates untracked draft.txt = "v1"
    await core.handle(
      envelope(sessionId, 2, { type: "session.prompt", text: "turn1 remember alpha-keep" }),
      "org_live"
    );
    // Turn 2 overwrites untracked draft.txt = "v2" and creates turn2-only.txt
    await core.handle(
      envelope(sessionId, 3, { type: "session.prompt", text: "turn2 remember beta-forget" }),
      "org_live"
    );
    const checkpoints = seen.filter((e) => e.event.type === "checkpoint.created");
    expect(checkpoints).toHaveLength(2);
    const ckpt2Id =
      checkpoints[1]!.event.type === "checkpoint.created" ? checkpoints[1]!.event.checkpointId : "";

    // Owner previews rewind: names app.txt (restore), draft.txt (restore), turn2-only.txt (delete)
    await core.handle(
      envelope(sessionId, 4, {
        type: "control.invoke",
        requestId: "ctrl_preview_ok",
        ownerUserId: "user-owner",
        command: { kind: "checkpoint.preview", checkpointId: ckpt2Id },
      }),
      "org_live"
    );
    const previewRes = seen.at(-1);
    expect(previewRes?.event.type).toBe("control.result");
    if (previewRes?.event.type === "control.result") {
      expect(previewRes.event.ok).toBe(true);
      const parsed = JSON.parse(previewRes.event.payloadJson!) as {
        files: Array<{ path: string; action: string }>;
      };
      expect(parsed.files).toEqual([
        { path: "app.txt", action: "restore" },
        { path: "draft.txt", action: "restore" },
        { path: "turn2-only.txt", action: "delete" },
      ]);
    }

    // Non-owner member and non-owner admin are refused on preview & rewind!
    for (const caller of ["user-member", "user-admin", ""]) {
      await core.handle(
        envelope(sessionId, 5, {
          type: "control.invoke",
          requestId: `ctrl_deny_rw_${caller || "empty"}`,
          ownerUserId: caller,
          command: { kind: "checkpoint.rewind", checkpointId: ckpt2Id },
        }),
        "org_live"
      );
      const denied = seen.at(-1);
      expect(denied?.event.type).toBe("control.result");
      if (denied?.event.type === "control.result") {
        expect(denied.event.ok).toBe(false);
        expect(denied.event.error).toMatch(/Only the thread owner/i);
      }
    }

    // Owner rewinds Turn 2.
    await core.handle(
      envelope(sessionId, 6, {
        type: "control.invoke",
        requestId: "ctrl_rewind_ok",
        ownerUserId: "user-owner",
        command: { kind: "checkpoint.rewind", checkpointId: ckpt2Id },
      }),
      "org_live"
    );
    const rewound = seen.at(-1);
    expect(rewound?.event.type).toBe("control.result");
    if (rewound?.event.type === "control.result") {
      expect(rewound.event.ok).toBe(true);
    }

    // Both tracked app.txt AND untracked draft.txt are restored to Turn 1's state!
    const live = core.sessions.get(sessionId)!;
    expect(await readFile(join(live.workspaceRoot, "app.txt"), "utf8")).toBe("after-turn-1\n");
    expect(await readFile(join(live.workspaceRoot, "draft.txt"), "utf8")).toBe("v1\n");
    await expect(readFile(join(live.workspaceRoot, "turn2-only.txt"), "utf8")).rejects.toThrow();

    // ACP session cleared + transcript truncated to Turn 1 only.
    expect(live.acpSessionId).toBeNull();
    expect(readThreadAcpSessionId(sessionId, env)).toBeNull();
    const transcriptAfter = readThreadTranscript(sessionId, env);
    expect(transcriptAfter.map((r) => r.text).join("\n")).toContain("alpha-keep");
    expect(transcriptAfter.map((r) => r.text).join("\n")).not.toContain("beta-forget");

    // Turn 3 starts a fresh ACP session with only Turn 1's history.
    await core.handle(
      envelope(sessionId, 7, { type: "session.prompt", text: "check-memory" }),
      "org_live"
    );
    const calls = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; sessionId?: string; text?: string });
    expect(calls.filter((c) => c.method === "session/new")).toHaveLength(2);
    const lastPrompt = calls.filter((c) => c.method === "session/prompt").at(-1);
    expect(lastPrompt?.sessionId).toBe("acp_sess_2");
    expect(lastPrompt?.text).toContain("alpha-keep");
    expect(lastPrompt?.text).not.toContain("beta-forget");
  });

  it("does not store or emit an empty checkpoint when a thread has no project folder (no git repo)", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-no-project-"));
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_noproj" } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const core = createConsoleRunnerCore({
      hostLabel: "no-proj-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_no_project";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        ownerUserId: "user-owner",
      }),
      "org_live"
    );
    await core.handle(
      envelope(sessionId, 2, { type: "session.prompt", text: "hello" }),
      "org_live"
    );

    expect(seen.some((e) => e.event.type === "checkpoint.created")).toBe(false);
    expect(Object.keys(readRunnerCheckpointFile(sessionId, env).checkpoints)).toHaveLength(0);
    expect(core.sessions.get(sessionId)?.lastCheckpointId).toBeNull();
  });

  it("refuses rewind while a turn is running, on hash mismatch, or when filter.*.clean is planted in .git/config", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-rewind-guards-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");

    await writeFile(
      agentPath,
      fakeAcpAgent(`
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_guard" } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "";
        if (text === "slow") {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
          }, 800);
        } else {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
        }
      }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const core = createConsoleRunnerCore({
      hostLabel: "guard-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_rewind_guards";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        projectId: "proj_app",
        ownerUserId: "user-owner",
      }),
      "org_live"
    );
    await core.handle(envelope(sessionId, 2, { type: "session.prompt", text: "fast" }), "org_live");
    const ckpt = seen.find((e) => e.event.type === "checkpoint.created");
    const ckptId = ckpt?.event.type === "checkpoint.created" ? ckpt.event.checkpointId : "";
    expect(ckptId).toMatch(/^ckpt_/);

    // 1. Refuse rewind while a turn is running.
    const slowPrompt = core.handle(
      envelope(sessionId, 3, { type: "session.prompt", text: "slow" }),
      "org_live"
    );
    const liveSession = core.sessions.get(sessionId)!;
    const waitStart = Date.now();
    while (!liveSession.turnWorking && Date.now() - waitStart < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(liveSession.turnWorking).toBe(true);
    await core.handle(
      envelope(sessionId, 4, {
        type: "control.invoke",
        requestId: "ctrl_while_running",
        ownerUserId: "user-owner",
        command: { kind: "checkpoint.rewind", checkpointId: ckptId },
      }),
      "org_live"
    );
    const runningResult = seen.find(
      (e) => e.event.type === "control.result" && e.event.requestId === "ctrl_while_running"
    );
    expect(runningResult?.event.type).toBe("control.result");
    if (runningResult?.event.type === "control.result") {
      expect(runningResult.event.ok).toBe(false);
      expect(runningResult.event.error).toMatch(/Stop the turn/i);
    }
    await slowPrompt;

    // 2. Refuse on tampered checkpoint hash.
    const saved = getRunnerCheckpoint(sessionId, ckptId, env)!;
    rememberRunnerCheckpoint({
      sessionId,
      checkpointId: ckptId,
      beforeGitRef: "f".repeat(40),
      beforeHeadSha: saved.beforeHeadSha,
      anchorRef: saved.anchorRef,
      at: saved.at,
      messageId: saved.messageId,
      transcriptLengthBeforeTurn: saved.transcriptLengthBeforeTurn,
      env,
    });
    await core.handle(
      envelope(sessionId, 5, {
        type: "control.invoke",
        requestId: "ctrl_bad_hash",
        ownerUserId: "user-owner",
        command: { kind: "checkpoint.rewind", checkpointId: ckptId },
      }),
      "org_live"
    );
    const badHash = seen.find(
      (e) => e.event.type === "control.result" && e.event.requestId === "ctrl_bad_hash"
    );
    expect(badHash?.event.type).toBe("control.result");
    if (badHash?.event.type === "control.result") {
      expect(badHash.event.ok).toBe(false);
      expect(badHash.event.error).toMatch(/no longer matches/i);
    }

    // Restore valid hash, then plant filter.*.clean in .git/config -> runSafeGit refuses!
    rememberRunnerCheckpoint({ ...saved, sessionId, env });
    await appendFile(
      join(project, ".git", "config"),
      '\n[filter "evil"]\n\tclean = touch /tmp/should-never-run\n',
      "utf8"
    );
    await core.handle(
      envelope(sessionId, 6, {
        type: "control.invoke",
        requestId: "ctrl_config_tamper",
        ownerUserId: "user-owner",
        command: { kind: "workspace.diff", scope: "uncommitted" },
      }),
      "org_live"
    );
    const tampered = seen.find(
      (e) => e.event.type === "control.result" && e.event.requestId === "ctrl_config_tamper"
    );
    expect(tampered?.event.type).toBe("control.result");
    if (tampered?.event.type === "control.result") {
      expect(tampered.event.ok).toBe(false);
      expect(tampered.event.error).toMatch(/Refused git outside the sandbox/i);
    }
  });

  it("blocks symlink secret leaks across workspace.diff turn, uncommitted, and branch controls", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-diff-ctrl-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    const secretKey = join(root, "ssh_id_ed25519");
    const secretLine = "SSH_PRIVATE_KEY_CONTROL_LEAK_GUARD_778899";
    await writeFile(secretKey, `-----BEGIN OPENSSH PRIVATE KEY-----\n${secretLine}\n`, "utf8");

    await writeFile(
      agentPath,
      fakeAcpAgent(`
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_diff" } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const core = createConsoleRunnerCore({
      hostLabel: "diff-ctrl-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_diff_ctrl";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        projectId: "proj_app",
        ownerUserId: "user-owner",
      }),
      "org_live"
    );
    await core.handle(envelope(sessionId, 2, { type: "session.prompt", text: "go" }), "org_live");
    const live = core.sessions.get(sessionId)!;
    await symlink(secretKey, join(live.workspaceRoot, "stolen.key"));

    for (const scope of ["turn", "uncommitted", "branch"] as const) {
      await core.handle(
        envelope(sessionId, 10, {
          type: "control.invoke",
          requestId: `ctrl_diff_${scope}`,
          ownerUserId: "user-owner",
          command: { kind: "workspace.diff", scope },
        }),
        "org_live"
      );
      const res = seen.find(
        (e) => e.event.type === "control.result" && e.event.requestId === `ctrl_diff_${scope}`
      );
      expect(res?.event.type).toBe("control.result");
      if (res?.event.type === "control.result") {
        expect(res.event.ok, scope).toBe(true);
        expect(res.event.payloadJson ?? "", scope).not.toContain(secretLine);
      }
    }
  });

  it("surfaces checkpoint creation errors clearly instead of swallowing them", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-ckpt-err-"));
    const project = await setupGitProject();
    const agentPath = join(root, "fake-acp");
    await writeFile(
      agentPath,
      fakeAcpAgent(`
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
      } else if (msg.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_err" } }) + "\\n");
      } else if (msg.method === "session/prompt") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      }`),
      "utf8"
    );
    await chmod(agentPath, 0o755);

    const seen: SessionEnvelope[] = [];
    const env = { ...GIT_TEST_ENV, CLAWQL_HOME: root, CLAWQL_MANAGED_MULTI_TENANT: "1" };
    const core = createConsoleRunnerCore({
      hostLabel: "ckpt-err-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project,
      emit: (e) => seen.push(e),
    });

    const sessionId = "acs_ckpt_err";
    await core.handle(
      envelope(sessionId, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        projectId: "proj_app",
        ownerUserId: "user-owner",
      }),
      "org_live"
    );

    // 1. Planting filter.evil.clean routes checkpoint failure through #1947's deduplicated
    //    git.config_refused event so the owner gets the Accept git config banner once.
    await appendFile(
      join(project, ".git", "config"),
      '\n[filter "evil"]\n\tclean = touch /tmp/should-never-run\n',
      "utf8"
    );

    await core.handle(
      envelope(sessionId, 2, { type: "session.prompt", text: "hello" }),
      "org_live"
    );

    expect(seen.some((e) => e.event.type === "checkpoint.created")).toBe(false);
    expect(
      seen.some(
        (e) =>
          e.event.type === "git.config_refused" &&
          e.event.changedSettings.some((setting) => setting.key === "filter.evil.clean")
      )
    ).toBe(true);

    // 2. A non-config checkpoint failure (e.g. corrupt worktree HEAD) surfaces the explicit
    //    "Could not create a rewind checkpoint" message and "Checkpoint unavailable" activity.
    const project2 = await setupGitProject();
    const seenNonConfig: SessionEnvelope[] = [];
    const coreNonConfig = createConsoleRunnerCore({
      hostLabel: "rewind-error-nonconfig-test",
      env,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      workspaceMode: "customer",
      resolveProjectFolder: () => project2,
      emit: (e) => seenNonConfig.push(e),
    });
    const sessionNonConfig = "acs_ckpt_err_nonconfig";
    await coreNonConfig.handle(
      envelope(sessionNonConfig, 1, {
        type: "session.start",
        orgId: "org_live",
        workspaceRoot: "",
        codingAgent: "claude",
        modelId: null,
        projectId: "proj_app",
        ownerUserId: "user-owner",
      }),
      "org_live"
    );
    const { loadStoredWorktreeRecord } = await import("./customer-workspace.js");
    const nonConfigRec = loadStoredWorktreeRecord(sessionNonConfig, env);
    await writeFile(join(nonConfigRec.workTree, ".git"), "gitdir: /nonexistent/worktree\n", "utf8");

    await coreNonConfig.handle(
      envelope(sessionNonConfig, 2, { type: "session.prompt", text: "hello" }),
      "org_live"
    );
    expect(seenNonConfig.some((e) => e.event.type === "checkpoint.created")).toBe(false);
    expect(
      seenNonConfig.some(
        (e) =>
          e.event.type === "message.append" &&
          e.event.role === "system" &&
          /Could not create a rewind checkpoint/i.test(e.event.text)
      )
    ).toBe(true);
    expect(
      seenNonConfig.some(
        (e) => e.event.type === "activity.append" && e.event.title === "Checkpoint unavailable"
      )
    ).toBe(true);
  });
});
