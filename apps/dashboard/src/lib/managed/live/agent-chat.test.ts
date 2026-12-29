import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { breakStateWrites } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import { listOfficialCodingAgentsEffect, launchBlockReason } from "./agent-chat-inventory";
import {
  reattachAgentChatSessionEffect,
  reconcileOrphanAgentChatSessionsEffect,
  recordBrowserLocalFailureEffect,
  sendAgentChatTurnEffect,
} from "./agent-chat-turn";
import { beginLiveTurn, endLiveTurn } from "./agent-chat-runtime";
import {
  appendAgentChatActivity,
  createAgentChatSession,
  listAgentChatSessionsEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";
import { decideAgentChatPermissionEffect } from "./agent-chat-turn";
import { listManagedAuditEffect } from "./audit";
import { listManagedReviewEffect } from "./review";
import { listManagedSessionsEffect } from "./sessions";
import { mutateAgentChatJournalEffect } from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-chat-"));
}

function liveEnv(home: string, pathEnv: string): NodeJS.ProcessEnv {
  const inherited = process.env.PATH ?? "";
  // Journal normalize reads process.env — keep the e2e file:// gate visible there too.
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    // Prefer fixture CLIs, but keep system git/gh for ADR 0021 provisioning.
    PATH: pathEnv ? `${pathEnv}${delimiter}${inherited}` : inherited,
    NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    CLAWQL_E2E_HARNESS: "1",
  };
}

/** Binding for paths that never clone (unavailable agent). */
const stubRepository = {
  fullName: "acme/widgets",
  ref: "main",
  cloneUrl: "https://github.com/acme/widgets.git",
} as const;

async function runGit(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args}`))));
  });
}

/** Real file:// clone source for coding-agent turns that provision a workspace. */
async function fixtureRepository(): Promise<{
  fullName: string;
  ref: string;
  cloneUrl: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "clawql-agent-repo-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await runGit(work, ["init"]);
  await runGit(work, ["config", "user.email", "test@example.test"]);
  await runGit(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# agent-chat fixture\n", "utf8");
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

describe("cloud agent chat journal", () => {
  it("refuses a send that does not name a provider and model", async () => {
    const home = await tempHome();
    const emptyBin = join(home, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    // Isolate from host CLIs so inventory sees nothing installed.
    const env = {
      ...liveEnv(home, emptyBin),
      PATH: emptyBin,
    };

    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
    expect(agents.every((row) => !row.present)).toBe(true);
    expect(launchBlockReason(agents)).toMatch(/No coding-agent CLI/);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "Summarize the failing test",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/Choose who you are talking to/);

    const blocked = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "Summarize the failing test",
        providerId: "cursor",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository: stubRepository,
        env: {
          ...env,
          CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: "http://127.0.0.1:9",
        },
      })
    );
    expect(blocked.status).toBe("blocked");
    expect(blocked.reason).toMatch(/not installed/);
    expect(blocked.messages.some((message) => message.role === "operator")).toBe(true);
    expect(blocked.messages.some((message) => message.role === "agent")).toBe(false);
    expect(blocked.messages.some((message) => /not installed/i.test(message.text))).toBe(true);

    const listed = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("blocked");
  });

  it("refuses a coding-agent turn without a repository binding", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "nope" }), "utf8");
    await chmod(opencodePath, 0o755);
    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "opencode",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          env: liveEnv(home, bin),
        })
      )
    ).rejects.toThrow(/Choose a repository/i);
  });

  it("refuses a local model id on a coding agent", async () => {
    const home = await tempHome();
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      await expect(
        Effect.runPromise(
          sendAgentChatTurnEffect({
            prompt: "ping",
            providerId: "claude",
            modelId: "qwen2.5:0.5b",
            orgId: "org_live",
            actor: "dana@example.test",
            repository: stubRepository,
            env,
          })
        )
      ).rejects.toThrow(/local model/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("keeps a local-model turn on the console when a runner is reachable", async () => {
    const home = await tempHome();
    let runnerHits = 0;
    const runner = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      runnerHits += 1;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Runner prompt requires a coding agent." }));
    });
    const model = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: { role: "assistant", content: "pong from local model" } })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const runnerAddress = runner.address();
    const modelAddress = model.address();
    if (!runnerAddress || typeof runnerAddress === "string") throw new Error("no runner port");
    if (!modelAddress || typeof modelAddress === "string") throw new Error("no model port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${modelAddress.port}`,
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${runnerAddress.port}`,
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
    };
    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          actorUserId: "user_local_runner",
          env,
        })
      );
      expect(runnerHits).toBe(0);
      expect(session.runnerKind).toBe("local_fallback");
      expect(session.status).toBe("idle");
      expect(
        session.messages.some((message) => message.text.includes("Runner has no live session"))
      ).toBe(false);
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "pong from local model"
        )
      ).toBe(true);
      expect(session.activity?.some((row) => row.title === "Local turn completed")).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
      await new Promise<void>((resolve, reject) =>
        model.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("answers from a local model and labels the session", async () => {
    const home = await tempHome();
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: { role: "assistant", content: "pong from local model" } })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          actorUserId: "user_local_owner",
          env,
        })
      );
      expect(session.status).toBe("idle");
      expect(session.providerLabel).toBe("Local model");
      expect(session.modelId).toBe("qwen2.5:0.5b");
      expect(session.runnerKind).toBe("local_fallback");
      expect(session.hostLabel).toMatch(/^local-cli@/);
      expect(session.workspaceLabel).toMatch(/agent-workspaces\//);
      expect(session.createdByUserId).toBe("user_local_owner");
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "pong from local model"
        )
      ).toBe(true);
      const localStatus = session.activity?.find((row) => row.title === "Local turn completed");
      expect(localStatus?.policyDecision).toEqual({
        outcome: "allowed",
        ruleId: "agent-chat.local.turn",
      });
      expect(localStatus?.wormEntryId).toMatch(/^aud_/);

      const rows = await Effect.runPromise(
        listManagedSessionsEffect({
          orgId: "org_live",
          actorUserId: "user_local_owner",
          env,
        })
      );
      expect(rows.sessions[0]?.meta).toMatch(/Local model · qwen2.5:0.5b/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("records a blocked work-log row when a detached local turn fails", async () => {
    const home = await tempHome();
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const first = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          actorUserId: "user_local_fail",
          env,
          detach: true,
        })
      );
      expect(first.status).toBe("working");

      const deadline = Date.now() + 8_000;
      let latest = first;
      while (Date.now() < deadline) {
        const rows = await Effect.runPromise(
          listAgentChatSessionsEffect({ orgId: "org_live", env })
        );
        latest = rows.find((row) => row.id === first.id) ?? latest;
        if (latest.status !== "working") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(latest.status).toBe("blocked");
      const failed = latest.activity?.filter((row) => row.title === "Local turn failed") ?? [];
      expect(failed).toHaveLength(1);
      expect(failed[0]?.policyDecision).toEqual({
        outcome: "blocked",
        ruleId: "agent-chat.local.turn-failed",
      });
      expect(failed[0]?.wormEntryId).toMatch(/^aud_/);
      expect(latest.reason).toMatch(/Local turn:/);
      const audit = await Effect.runPromise(listManagedAuditEffect({ orgId: "org_live", env }));
      expect(audit.entries.some((entry) => entry.id === failed[0]?.wormEntryId)).toBe(true);
      expect(
        audit.entries.some(
          (entry) =>
            entry.id === failed[0]?.wormEntryId && entry.action === "agent_chat.local_turn_failed"
        )
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("records a blocked work-log row when the browser reports a local failure", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const session = {
            ...appendAgentChatActivity(
              createAgentChatSession({
                title: "Browser local",
                codingAgent: "Local model",
                providerId: "local",
                providerLabel: "Local model",
                modelId: "qwen4-35b-a3b",
                createdByUserId: "user_dana",
              }),
              "status",
              "Waiting for this browser to complete the local turn",
              "The hosted console does not fetch a private tailnet name."
            ),
            status: "working" as const,
            runnerKind: "local_fallback" as const,
            hostLabel: "local",
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    const reason =
      "Local turn: the console could not verify the certificate on https://127.0.0.1:18443.";
    const blocked = await Effect.runPromise(
      recordBrowserLocalFailureEffect({
        orgId: "org_live",
        sessionId: created.id,
        reason,
        actor: "dana@example.test",
        actorUserId: "user_dana",
        env,
      })
    );
    expect(blocked.status).toBe("blocked");
    const failed = blocked.activity?.find((row) => row.title === "Local turn failed");
    expect(failed?.detail).toBe(reason);
    expect(failed?.policyDecision).toEqual({
      outcome: "blocked",
      ruleId: "agent-chat.local.turn-failed",
    });
    expect(failed?.wormEntryId).toMatch(/^aud_/);
    const audit = await Effect.runPromise(listManagedAuditEffect({ orgId: "org_live", env }));
    expect(audit.entries.some((entry) => entry.id === failed?.wormEntryId)).toBe(true);
  });

  it("records a usage-write failure on the finished local turn", async () => {
    const home = await tempHome();
    const blocked = join(home, "Dashboard", "agent-chat-usage.json");
    await breakStateWrites(blocked, liveEnv(home, ""));
    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ message: { role: "assistant", content: "pong from local model" } })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          actorUserId: "user_local_owner",
          env,
        })
      );
      expect(session.status).toBe("idle");
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "pong from local model"
        )
      ).toBe(true);
      const missed = session.activity?.find((row) => row.title === "Usage not recorded");
      expect(missed?.detail).toMatch(/Agent Chat usage was not recorded/);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("lists a parked permission on Review and keeps orgs apart", async () => {
    const home = await tempHome();
    const env = { ...liveEnv(home, ""), CLAWQL_MANAGED_MULTI_TENANT: "1" };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: () => ({
          sessions: [
            {
              id: "acs_parked",
              title: "Parked turn",
              status: "waiting_approval",
              permissionPolicy: "approval-required",
              codingAgent: "Cursor",
              providerId: "cursor",
              providerLabel: "Cursor",
              modelId: "Agent default",
              reason: null,
              createdByUserId: null,
              createdAt: "2026-12-17T08:00:00.000Z",
              updatedAt: "2026-12-17T08:01:00.000Z",
              messages: [],
              pendingPermission: {
                id: "perm_acs_parked_1",
                prompt: "Write src/app.ts",
                createdAt: "2026-12-17T08:01:00.000Z",
                argumentDigest: null,
                wormEntryId: null,
                argumentsJson: null,
                decision: null,
                decidedBy: null,
                decidedAt: null,
              },
              activity: [],
              changes: [],
              queued: [],
              checkpointRef: null,
              workspaceLabel: null,
              lastPermissionDecision: null,
              runnerKind: null,
              hostLabel: null,
              pullRequest: null,
              repository: null,
              archivedAt: null,
              deletedAt: null,
            },
          ],
          result: true,
        }),
      })
    );

    const review = await Effect.runPromise(
      listManagedReviewEffect({ orgId: "org_live", isAdmin: true, canApprove: true, env })
    );
    expect(review.source).toBe("live");
    expect(review.items.some((item) => item.id === "perm_acs_parked_1")).toBe(true);
    expect(review.items.find((item) => item.id === "perm_acs_parked_1")?.kind).toBe("permission");

    const other = await Effect.runPromise(
      listManagedReviewEffect({ orgId: "org_other", isAdmin: true, canApprove: true, env })
    );
    expect(other.items.some((item) => item.id === "perm_acs_parked_1")).toBe(false);

    const sessions = await Effect.runPromise(
      listManagedSessionsEffect({ orgId: "org_live", isAdmin: true, env })
    );
    expect(sessions.sessions[0]?.status).toBe("Waiting on a person");

    const decided = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: "perm_acs_parked_1",
        decision: "reject-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(decided.pendingPermission).toBeNull();
    expect(decided.status).toBe("idle");
  });

  it("detects an executable named agent without reading credential files", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const agentPath = join(bin, "agent");
    await writeFile(agentPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(agentPath, 0o755);
    const env = liveEnv(home, bin);
    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(env));
    const cursor = agents.find((row) => row.id === "cursor");
    expect(cursor?.present).toBe(true);
    expect(cursor?.resolvedPath).toBe(agentPath);
    expect(launchBlockReason(agents)).toBeNull();
  });

  it("marks OpenCode available when its ACP binary is on PATH", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(opencodePath, 0o755);
    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(liveEnv(home, bin)));
    const opencode = agents.find((row) => row.id === "opencode");
    expect(opencode?.launch).toEqual({ command: opencodePath, args: ["acp"] });
    expect(agents.map((row) => row.id)).toEqual([
      "claude",
      "codex",
      "cursor",
      "opencode",
      "pi",
      "grok",
      "antigravity",
      "gemini",
      "kiro",
      "copilot",
      "goose",
      "cline",
      "qwen",
      "muse",
      "fx",
      "droid",
      "hermes",
      "openclaw",
    ]);
  });

  it("launches added agents with their published ACP arguments", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const expected: Record<string, readonly string[]> = {
      copilot: ["--acp"],
      goose: ["acp"],
      cline: ["--acp"],
      qwen: ["--acp"],
      muse: ["acp"],
      fx: ["acp"],
      droid: ["exec", "--output-format", "acp"],
      openclaw: ["acp"],
    };
    for (const id of Object.keys(expected)) {
      const path = join(bin, id);
      await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(path, 0o755);
    }
    const agents = await Effect.runPromise(listOfficialCodingAgentsEffect(liveEnv(home, bin)));
    for (const [id, args] of Object.entries(expected)) {
      const row = agents.find((agent) => agent.id === id);
      expect(row?.launch).toEqual({ command: join(bin, id), args });
    }
  });

  it("launches Hermes from hermes-acp, or from hermes acp when that launcher is absent", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const hermesPath = join(bin, "hermes");
    await writeFile(hermesPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(hermesPath, 0o755);
    const isolated = { ...liveEnv(home, bin), PATH: bin };
    const withHermes = await Effect.runPromise(listOfficialCodingAgentsEffect(isolated));
    expect(withHermes.find((row) => row.id === "hermes")?.launch).toEqual({
      command: hermesPath,
      args: ["acp"],
    });

    const hermesAcpPath = join(bin, "hermes-acp");
    await writeFile(hermesAcpPath, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(hermesAcpPath, 0o755);
    const withLauncher = await Effect.runPromise(listOfficialCodingAgentsEffect(isolated));
    expect(withLauncher.find((row) => row.id === "hermes")?.launch).toEqual({
      command: hermesAcpPath,
      args: [],
    });
  });

  it("stores only the assistant reply and keeps the agent's model label", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({ reply: "visible-ok", thought: "hidden-thought" }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env: liveEnv(home, bin),
      })
    );
    expect(session.status).toBe("idle");
    expect(session.repository?.fullName).toBe("acme/widgets");
    expect(session.repository?.headSha).toBeTruthy();
    expect(session.modelId).toBe("fake/model");
    const reply = session.messages.find((message) => message.role === "agent")?.text ?? "";
    expect(reply).toBe("visible-ok");
    expect(reply).not.toMatch(/hidden-thought/);
    expect(
      session.activity?.some(
        (row) => row.kind === "thought" && row.detail.includes("hidden-thought")
      )
    ).toBe(true);
    expect(session.activity?.some((row) => row.kind === "tool" && row.title === "Write file")).toBe(
      true
    );
    expect(
      session.changes?.some((change) => change.path === "changed.txt" && change.status === "added")
    ).toBe(true);
    expect(session.workspaceLabel).toMatch(/agent-workspaces\//);
    expect(session.runnerKind).toBe("local_fallback");
    expect(session.hostLabel).toMatch(/^local-cli@/);
  });

  it("injects ClawQL MCP into session/new and journals gate denies (L4 PR1)", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const capturePath = join(home, "session-new.json");
    const gateDeny = JSON.stringify({
      ok: false,
      status: "blocked",
      reason: "untrusted read",
      toolName: "memory_recall",
      mechanism: "untrusted_read_taint",
    });
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({
        reply: "mcp-ok",
        captureNewSessionPath: capturePath,
        toolDetail: gateDeny,
      }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env: {
          ...liveEnv(home, bin),
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.test",
          CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
          // Static token must not be handed to the agent when minting works.
          CLAWQL_AGENT_CHAT_MCP_TOKEN: "tok_must_not_leak",
        },
      })
    );
    expect(session.status).toBe("idle");
    const attach = session.activity?.find((row) => row.title === "Ontologiql MCP attached");
    expect(attach?.detail).toMatch(/NativeToolGate/);
    expect(attach?.detail).toMatch(/per-turn token/);
    expect(JSON.stringify(session.activity)).not.toMatch(/tok_must_not_leak/);

    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      mcpServers?: Array<{
        type?: string;
        name?: string;
        url?: string;
        headers?: Array<{ name?: string; value?: string }>;
      }>;
    };
    expect(captured.mcpServers?.[0]?.type).toBe("http");
    expect(captured.mcpServers?.[0]?.name).toBe("clawql");
    expect(captured.mcpServers?.[0]?.url).toBe("https://gw.example.test/mcp");
    const auth =
      captured.mcpServers?.[0]?.headers?.find((row) => row.name === "Authorization")?.value ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    expect(auth).not.toContain("tok_must_not_leak");
    expect(auth.split(".").length).toBe(3); // JWT

    const tool = session.activity?.find((row) => row.kind === "tool" && row.title === "Write file");
    expect(tool?.policyDecision).toEqual({
      outcome: "blocked",
      ruleId: "native-tool-gate.untrusted_read_taint",
    });
  });

  it("does not send per-session MCP servers to OpenClaw ACP", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const capturePath = join(home, "openclaw-session-new.json");
    const openclawPath = join(bin, "openclaw");
    await writeFile(
      openclawPath,
      fakeAcpAgent({ reply: "openclaw-ok", captureNewSessionPath: capturePath }),
      "utf8"
    );
    await chmod(openclawPath, 0o755);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "openclaw",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env: {
          ...liveEnv(home, bin),
          CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
          CLAWQL_MANAGED_GATEWAY_URL: "https://gw.example.test",
          CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
        },
      })
    );
    expect(session.status).toBe("idle");
    expect(session.activity?.some((row) => row.title === "Ontologiql MCP attached")).toBe(false);
    const skipped = session.activity?.find((row) => row.title === "Ontologiql MCP skipped");
    expect(skipped?.detail).toMatch(/not attached per turn/);
    expect(skipped?.detail).toMatch(/OpenClaw ACP rejects per-session MCP servers/);
    expect(skipped?.detail).toMatch(/cannot verify that configuration/);
    const captured = JSON.parse(await readFile(capturePath, "utf8")) as {
      mcpServers?: unknown;
    };
    expect(Object.hasOwn(captured, "mcpServers")).toBe(false);
  });

  it("journals MCP skipped when gateway URL is unset (L4 PR1)", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "skip-ok" }), "utf8");
    await chmod(opencodePath, 0o755);
    const repository = await fixtureRepository();
    const env = { ...liveEnv(home, bin) };
    delete env.CLAWQL_MANAGED_GATEWAY_URL;
    delete env.CLAWQL_GATEWAY_URL;
    delete env.NEXT_PUBLIC_CLAWQL_GATEWAY_URL;
    delete env.CLAWQL_AGENT_CHAT_MCP_TOKEN;
    delete env.CLAWQL_MCP_TOKEN;
    delete env.CLAWQL_GATEWAY_TOKEN;
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
      })
    );
    expect(session.activity?.some((row) => row.title === "Ontologiql MCP skipped")).toBe(true);
    const tool = session.activity?.find((row) => row.kind === "tool");
    expect(tool?.policyDecision).toBeNull();
  });

  it("keeps live work-log rows after the agent reports its model", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({ reply: "live-log-ok", thought: "live-thought", promptDelayMs: 1500 }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const env = liveEnv(home, bin);
    const repository = await fixtureRepository();
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
        detach: true,
      })
    );
    expect(first.status).toBe("working");

    const deadline = Date.now() + 4_000;
    let latest = first;
    while (Date.now() < deadline) {
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      latest = rows.find((row) => row.id === first.id) ?? latest;
      if (
        latest.status === "working" &&
        latest.modelId === "fake/model" &&
        latest.activity?.some(
          (row) => row.kind === "thought" && row.detail.includes("live-thought")
        )
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(latest.status).toBe("working");
    expect(latest.modelId).toBe("fake/model");
    expect(
      latest.activity?.some((row) => row.kind === "thought" && row.detail.includes("live-thought"))
    ).toBe(true);
  });

  it("does not treat a detached turn as a console restart, and records clone failure", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "should-not-run" }), "utf8");
    await chmod(opencodePath, 0o755);
    const env = liveEnv(home, bin);
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "clone a missing repo",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository: {
          fullName: "clawql-launch-private/missing-repo",
          ref: "main",
        },
        env,
        detach: true,
      })
    );
    expect(first.status).toBe("working");

    const deadline = Date.now() + 15_000;
    let latest = first;
    while (Date.now() < deadline) {
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      latest = rows.find((row) => row.id === first.id) ?? latest;
      if (latest.status !== "working") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(latest.status).not.toBe("working");
    expect(latest.messages.some((row) => row.text.includes("Console restarted"))).toBe(false);
    expect(`${latest.reason ?? ""} ${latest.messages.map((row) => row.text).join(" ")}`).toMatch(
      /clone|repository|not found|failed/i
    );
  });

  it("marks a working local thread blocked when no live turn owns it", async () => {
    const home = await tempHome();
    const env = liveEnv(home, "");
    const created = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const session = {
            ...createAgentChatSession({
              title: "Orphan",
              codingAgent: "OpenCode",
              providerId: "opencode",
              providerLabel: "OpenCode",
              modelId: "Agent default",
              createdByUserId: "user_dana",
            }),
            status: "working" as const,
            runnerKind: "local_fallback" as const,
            hostLabel: "local",
          };
          return { sessions: [session, ...sessions], result: session };
        },
      })
    );
    await Effect.runPromise(reconcileOrphanAgentChatSessionsEffect({ orgId: "org_live", env }));
    const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
    const latest = rows.find((row) => row.id === created.id);
    expect(latest?.status).toBe("blocked");
    expect(latest?.messages.some((row) => row.text.includes("Console restarted"))).toBe(true);
  });

  it("survives a tab close mid-turn without stop_turn (Track D4)", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(
      opencodePath,
      fakeAcpAgent({ reply: "still-running", thought: "mid-turn", promptDelayMs: 2000 }),
      "utf8"
    );
    await chmod(opencodePath, 0o755);
    const env = liveEnv(home, bin);
    const repository = await fixtureRepository();
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
        detach: true,
      })
    );
    expect(first.status).toBe("working");

    // Tab close / reopen proxy: reload journal only — never call stopAgentChatTurnEffect.
    const reopened = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: "org_live", env })
    );
    const row = reopened.find((session) => session.id === first.id);
    expect(row?.status).toBe("working");

    const deadline = Date.now() + 5_000;
    let latest = row ?? first;
    while (Date.now() < deadline) {
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      latest = rows.find((session) => session.id === first.id) ?? latest;
      if (
        latest.activity?.some(
          (item) => item.kind === "thought" && item.detail.includes("mid-turn")
        ) ||
        latest.messages.some((message) => message.text.includes("still-running"))
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(latest.status === "working" || latest.status === "idle").toBe(true);
    expect(
      latest.activity?.some(
        (item) => item.kind === "thought" && item.detail.includes("mid-turn")
      ) || latest.messages.some((message) => message.text.includes("still-running"))
    ).toBe(true);
  });

  it("keeps a follow-up on the thread provider and records a queued send", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "queued-ok" }), "utf8");
    await chmod(opencodePath, 0o755);
    const env = liveEnv(home, bin);
    const repository = await fixtureRepository();
    const first = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "first",
        providerId: "opencode",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env,
        detach: true,
      })
    );
    expect(first.status).toBe("working");
    const queued = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "second",
        sessionId: first.id,
        providerId: "opencode",
        modelId: first.modelId ?? "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(
      queued.queued?.some((item) => item.text === "second") ||
        queued.messages.some((message) => message.text === "second")
    ).toBe(true);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "switch",
          sessionId: first.id,
          providerId: "local",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/stays with its provider/);

    const deadline = Date.now() + 8_000;
    let latest = first;
    while (Date.now() < deadline) {
      const rows = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: "org_live", env }));
      latest = rows.find((row) => row.id === first.id) ?? latest;
      if (latest.status === "idle" && latest.messages.some((message) => message.text === "second"))
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(latest.status).toBe("idle");
    expect(
      latest.messages.some((message) => message.role === "operator" && message.text === "first")
    ).toBe(true);
    expect(
      latest.messages.some((message) => message.role === "operator" && message.text === "second")
    ).toBe(true);
    expect(
      latest.messages.filter((message) => message.role === "agent" && message.text === "queued-ok")
    ).toHaveLength(2);
    expect(latest.messages.some((message) => message.text.includes("did not start"))).toBe(false);
  });

  it("records the coding agent's authentication reason", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const claudePath = join(bin, "claude-agent-acp");
    await writeFile(claudePath, fakeAcpAgent({ failReason: "Authentication required" }), "utf8");
    await chmod(claudePath, 0o755);
    const repository = await fixtureRepository();
    const session = await Effect.runPromise(
      sendAgentChatTurnEffect({
        prompt: "ping",
        providerId: "claude",
        modelId: "Agent default",
        orgId: "org_live",
        actor: "dana@example.test",
        repository,
        env: liveEnv(home, bin),
      })
    );
    expect(session.status).toBe("blocked");
    expect(session.reason).toMatch(/Authentication required/);
    expect(session.messages.some((message) => message.role === "agent")).toBe(false);
    const blockedRow = session.activity.find((row) => row.title === "Turn blocked");
    expect(blockedRow?.policyDecision?.outcome).toBe("blocked");
  });

  it("starts Pi against the loopback local model when Pi has no model of its own", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const piPath = join(bin, "pi");
    await writeFile(
      piPath,
      "#!/bin/sh\necho 'No models available. Use /login to log into a provider.'\n",
      "utf8"
    );
    await chmod(piPath, 0o755);
    const piAcpPath = join(bin, "pi-acp");
    await writeFile(
      piAcpPath,
      fakeAcpAgent({ reply: "pi v1.10.0\n---\npi-local-ok", requirePiDir: true }),
      "utf8"
    );
    await chmod(piAcpPath, 0o755);

    const server = createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
    };
    try {
      const repository = await fixtureRepository();
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping",
          providerId: "pi",
          modelId: "qwen2.5:0.5b",
          orgId: "org_live",
          actor: "dana@example.test",
          repository,
          env,
        })
      );
      expect(session.status).toBe("idle");
      expect(session.providerLabel).toBe("Pi");
      expect(session.modelId).toBe("qwen2.5:0.5b");
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "pi-local-ok"
        )
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("prefers a reachable runner and never spawns the local CLI", async () => {
    const home = await tempHome();
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const opencodePath = join(bin, "opencode");
    await writeFile(opencodePath, fakeAcpAgent({ reply: "should-not-run" }), "utf8");
    await chmod(opencodePath, 0o755);

    const repository = await fixtureRepository();
    let startedWorkspace = "";
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hostLabel: "runner-host-ci" }));
        return;
      }
      if (req.url === "/v1/session" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            seq: number;
            event: { type: string; workspaceRoot?: string };
          };
          if (body.event.type === "session.start" && body.event.workspaceRoot) {
            startedWorkspace = body.event.workspaceRoot;
          }
          if (body.event.type === "session.start") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify([
                {
                  protocolVersion: 1,
                  direction: "runner_to_console",
                  sessionId: body.sessionId,
                  seq: body.seq + 1,
                  at: new Date().toISOString(),
                  event: {
                    type: "session.started",
                    hostLabel: "runner-host-ci",
                    workspaceRoot: "/work/remote",
                    codingAgent: "opencode",
                    runnerKind: "remote",
                  },
                },
              ])
            );
            return;
          }
          if (body.event.type === "session.prompt") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify([
                {
                  protocolVersion: 1,
                  direction: "runner_to_console",
                  sessionId: body.sessionId,
                  seq: body.seq + 1,
                  at: new Date().toISOString(),
                  event: {
                    type: "message.append",
                    id: "msg_remote",
                    role: "agent",
                    text: "from-remote-runner",
                  },
                },
                {
                  protocolVersion: 1,
                  direction: "runner_to_console",
                  sessionId: body.sessionId,
                  seq: body.seq + 2,
                  at: new Date().toISOString(),
                  event: {
                    type: "session.status",
                    status: "idle",
                    reason: null,
                  },
                },
              ])
            );
            return;
          }
          res.writeHead(400);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, bin),
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    };
    try {
      const session = await Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "ping remote",
          providerId: "opencode",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          repository,
          env,
        })
      );
      expect(session.runnerKind).toBe("remote");
      expect(session.repository?.fullName).toBe("acme/widgets");
      expect(session.repository?.provisionedAt).toBeTruthy();
      expect(startedWorkspace.startsWith("/")).toBe(true);
      expect(startedWorkspace.endsWith(`/agent-workspaces/${session.id}`)).toBe(true);
      expect(await readFile(join(startedWorkspace, "README.md"), "utf8")).toContain(
        "agent-chat fixture"
      );
      expect(session.hostLabel).toBe("runner-host-ci");
      expect(session.activity?.some((row) => row.title === "Ontologiql MCP attached")).toBe(false);
      expect(session.activity?.some((row) => row.title === "Ontologiql MCP skipped")).toBe(true);
      expect(session.activity?.find((row) => row.title === "Ontologiql MCP skipped")?.detail).toMatch(
        /CLAWQL_MANAGED_GATEWAY_URL|turn token|MCP not attached/
      );
      expect(JSON.stringify(session.messages)).not.toMatch(/mcpServers/);
      expect(session.status).toBe("idle");
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "from-remote-runner"
        )
      ).toBe(true);
      expect(
        session.messages.some(
          (message) => message.role === "agent" && message.text === "should-not-run"
        )
      ).toBe(false);
      expect(session.checkpointRef).toBeTruthy();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("does not block a live remote turn when attach races session.start", async () => {
    const home = await tempHome();
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-ci" }));
        return;
      }
      if (req.url === "/v1/session" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            event: { type: string };
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                protocolVersion: 1,
                direction: "runner_to_console",
                sessionId: body.sessionId,
                seq: 1,
                at: new Date().toISOString(),
                event: {
                  type: "session.error",
                  code: "unknown_session",
                  message: "Runner has no live session for that id.",
                  retryable: false,
                },
              },
            ])
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env = {
      ...liveEnv(home, ""),
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    };
    const created = createAgentChatSession({
      title: "reattach race",
      codingAgent: "OpenCode",
      providerId: "opencode",
      providerLabel: "OpenCode",
      modelId: "Agent default",
    });
    const working = {
      ...created,
      status: "working" as const,
      runnerKind: "remote" as const,
      hostLabel: "runner-host-ci",
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, working),
          result: working,
        }),
      })
    );
    beginLiveTurn(working.id);
    try {
      const next = await Effect.runPromise(
        reattachAgentChatSessionEffect({
          session: working,
          orgId: "org_live",
          env,
        })
      );
      expect(next.status).toBe("working");
      expect(next.messages.some((message) => message.text.includes("no live session"))).toBe(false);
    } finally {
      endLiveTurn(working.id);
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});

function fakeAcpAgent(input: {
  readonly reply?: string;
  readonly thought?: string;
  readonly failReason?: string;
  readonly requirePiDir?: boolean;
  readonly promptDelayMs?: number;
  /** When set, write session/new params (incl. mcpServers) here for assertions. */
  readonly captureNewSessionPath?: string;
  /** Optional tool_call detail text (e.g. gate deny JSON). */
  readonly toolDetail?: string;
}): string {
  return `#!/usr/bin/env node
const reply = ${JSON.stringify(input.reply ?? "ok")};
const thought = ${JSON.stringify(input.thought ?? "")};
const failReason = ${JSON.stringify(input.failReason ?? "")};
const requirePiDir = ${JSON.stringify(Boolean(input.requirePiDir))};
const promptDelayMs = ${JSON.stringify(input.promptDelayMs ?? 0)};
const captureNewSessionPath = ${JSON.stringify(input.captureNewSessionPath ?? "")};
const toolDetail = ${JSON.stringify(input.toolDetail ?? "wrote changed.txt")};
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
      if (captureNewSessionPath) {
        require("node:fs").writeFileSync(captureNewSessionPath, JSON.stringify(msg.params ?? {}));
      }
      if (failReason || (requirePiDir && !process.env.PI_CODING_AGENT_DIR)) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: failReason || "Authentication required: Configure an API key or log in with an OAuth provider." } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake", configOptions: [{ id: "model", category: "model", currentValue: "fake/model" }] } }) + "\\n");
      }
    } else if (msg.method === "session/set_config_option") {
      const value = msg.params && msg.params.value ? msg.params.value : "fake/model";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", category: "model", currentValue: value }] } }) + "\\n");
    } else if (msg.method === "session/set_model") {
      const value = msg.params && msg.params.modelId ? msg.params.modelId : "fake/model";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { models: { currentModelId: value } } }) + "\\n");
    } else if (msg.method === "session/cancel") {
      return;
    } else if (msg.method === "session/prompt") {
      if (thought) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought } } } }) + "\\n");
      }
      const finish = () => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", title: "Write file", content: { type: "text", text: toolDetail } } } }) + "\\n");
        require("node:fs").writeFileSync("changed.txt", "from fake agent\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
      };
      if (promptDelayMs > 0) setTimeout(finish, promptDelayMs);
      else finish();
    }
  }
});
`;
}
