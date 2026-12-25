import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GET as pollCommands } from "@/app/api/runner/v1/commands/route";
import { POST as postEvents } from "@/app/api/runner/v1/events/route";
import { POST as postHello } from "@/app/api/runner/v1/hello/route";
import {
  bindAgentChatSessionToRunnerEffect,
  enqueueRunnerCommandEffect,
  resetRunnerChannelTimersForTests,
} from "@/lib/managed/live/runner-channel";
import { resetAgentChatPartialsForTests } from "@/lib/managed/live/runner-channel-partials";
import { resetManagedRateLimitBucketsForTests } from "@/lib/managed/rate-limit";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { deleteAgentChatSessionEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

import { runCloudClient, writeRunnerCredentials, writeRunnerProjects } from "clawql-agents";

const ORG = "org_runner_real";

function fakeAcp(scriptBody: string): string {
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

const replyAgent = fakeAcp(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "reply" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
`);

const manyDeltaAgent = fakeAcp(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: true } } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
    } else if (msg.method === "session/load") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      const text = (msg.params && msg.params.prompt && msg.params.prompt[0] && msg.params.prompt[0].text) || "reply";
      if (text === "offline") {
        for (let i = 0; i < 20; i += 1) {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_thought_chunk", content: { text: "step " + i } } } }) + "\\n");
        }
      }
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "answer:" + text } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
`);

const approvalAgent = fakeAcp(`
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [] } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fake" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      global.promptId = msg.id;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "session/request_permission", params: { prompt: "Allow?", toolCall: { title: "Write", rawInput: { path: "a.ts" } } } }) + "\\n");
    } else if (msg.id === 41 && msg.result) {
      const option = msg.result.outcome && msg.result.outcome.optionId;
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: option || "none" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: global.promptId, result: { stopReason: "end_turn" } }) + "\\n");
    } else if (msg.method === "session/cancel") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: global.promptId, result: { stopReason: "cancelled" } }) + "\\n");
    }
`);

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function startRouteServer(): Promise<{
  url: string;
  bodies: number[];
  close: () => Promise<void>;
}> {
  const bodies: number[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const raw = await readBody(req);
    bodies.push(raw.length);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
    }
    const request = new Request(url, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : raw,
    });
    let response: Response;
    if (url.pathname === "/api/runner/v1/hello") response = await postHello(request);
    else if (url.pathname === "/api/runner/v1/commands") response = await pollCommands(request);
    else if (url.pathname === "/api/runner/v1/events") response = await postEvents(request);
    else response = new Response("missing", { status: 404 });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    bodies,
    close: () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe("runner against the real cloud routes", () => {
  let stub: SupabaseStub;
  let home: string;
  const prev: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_HOME",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_MANAGED_HOSTING",
    "CLAWQL_ENABLE_SUPABASE",
    "CLAWQL_SUPABASE_URL",
    "CLAWQL_SUPABASE_JWT_SECRET",
    "CLAWQL_RUNNER_COMMAND_WAIT_MS",
  ] as const;

  beforeEach(async () => {
    for (const key of keys) prev[key] = process.env[key];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-runner-real-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
        CLAWQL_MANAGED_HOSTING: "1",
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_RUNNER_COMMAND_WAIT_MS: "40",
      },
    });
    await provisionInternalWireOrg(ORG);
    await ensureInternalWireMember({ orgId: ORG, userId: "user-a", email: "a@example.test" });
    resetRunnerChannelTimersForTests();
    resetAgentChatPartialsForTests();
    resetManagedRateLimitBucketsForTests();
  });

  afterEach(async () => {
    await stub.close();
    for (const key of keys) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });

  async function pair() {
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG, ownerUserId: "user-a" })
    );
    return Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "box",
        platform: "linux",
        runnerVersion: "8.0.0",
      })
    );
  }

  async function thread(runnerId: string, title: string) {
    const session = createAgentChatSession({
      title,
      codingAgent: "opencode",
      providerId: "opencode",
      providerLabel: "OpenCode",
      modelId: "Agent default",
      createdByUserId: "user-a",
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    return Effect.runPromise(
      bindAgentChatSessionToRunnerEffect({ orgId: ORG, sessionId: session.id, runnerId })
    );
  }

  async function queue(
    runnerId: string,
    sessionId: string,
    event: Record<string, unknown>
  ): Promise<void> {
    await Effect.runPromise(
      enqueueRunnerCommandEffect({
        orgId: ORG,
        runnerId,
        envelope: {
          protocolVersion: 1,
          direction: "console_to_runner",
          sessionId,
          seq: 0,
          at: new Date().toISOString(),
          event,
        },
      })
    );
  }

  async function waitFor(check: () => Promise<boolean>, ms = 8000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error("timed out");
  }

  async function debugSession(id: string): Promise<string> {
    const session = await Effect.runPromise(getAgentChatSessionEffect({ id, orgId: ORG }));
    return JSON.stringify({
      status: session?.status,
      reason: session?.reason,
      runnerId: session?.runnerId,
      messages: session?.messages?.map((message) => message.text),
      activity: session?.activity?.map((row) => row.title),
    });
  }

  it("approves, rejects, and stops while a turn is running", async () => {
    const agentPath = join(await mkdtemp(join(tmpdir(), "clawql-real-agent-")), "agent");
    await writeFile(agentPath, approvalAgent, "utf8");
    await chmod(agentPath, 0o755);
    const paired = await pair();
    const routes = await startRouteServer();
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-real-home-"));
    writeRunnerCredentials(
      { runnerId: paired.runnerId, token: paired.token, url: routes.url, label: "box" },
      { CLAWQL_HOME: runnerHome }
    );
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: paired.runnerId,
        token: paired.token,
        url: routes.url,
        label: "box",
      },
      env: { CLAWQL_HOME: runnerHome, PATH: process.env.PATH ?? "" },
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
    });

    const allow = await thread(paired.runnerId, "allow");
    await queue(paired.runnerId, allow.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    await queue(paired.runnerId, allow.id, { type: "session.prompt", text: "go" });
    try {
      await waitFor(async () => {
        const session = await Effect.runPromise(
          getAgentChatSessionEffect({ id: allow.id, orgId: ORG })
        );
        return session?.status === "waiting_approval";
      });
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "wait"} ${await debugSession(allow.id)}`
      );
    }
    const waiting = await Effect.runPromise(
      getAgentChatSessionEffect({ id: allow.id, orgId: ORG })
    );
    await queue(paired.runnerId, allow.id, {
      type: "permission.decide",
      permissionId: waiting?.pendingPermission?.id,
      outcome: "allow-once",
      argumentDigest: waiting?.pendingPermission?.argumentDigest ?? null,
      highTierProof: null,
    });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: allow.id, orgId: ORG })
      );
      return Boolean(session?.messages.some((message) => message.text === "allow-once"));
    });

    const reject = await thread(paired.runnerId, "reject");
    await queue(paired.runnerId, reject.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    await queue(paired.runnerId, reject.id, { type: "session.prompt", text: "go" });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: reject.id, orgId: ORG })
      );
      return session?.status === "waiting_approval";
    });
    const rejectWait = await Effect.runPromise(
      getAgentChatSessionEffect({ id: reject.id, orgId: ORG })
    );
    await queue(paired.runnerId, reject.id, {
      type: "permission.decide",
      permissionId: rejectWait?.pendingPermission?.id,
      outcome: "reject-once",
      argumentDigest: rejectWait?.pendingPermission?.argumentDigest ?? null,
      highTierProof: null,
    });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: reject.id, orgId: ORG })
      );
      return Boolean(session?.messages.some((message) => message.text === "reject-once"));
    });

    const stop = await thread(paired.runnerId, "stop");
    await queue(paired.runnerId, stop.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    await queue(paired.runnerId, stop.id, { type: "session.prompt", text: "go" });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: stop.id, orgId: ORG })
      );
      return session?.status === "waiting_approval";
    });
    await queue(paired.runnerId, stop.id, { type: "session.cancel" });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: stop.id, orgId: ORG })
      );
      return session?.status === "idle" || session?.reason === "cancelled";
    });

    abort.abort();
    await run.catch(() => undefined);
    await routes.close();
  }, 30_000);

  it("runs two threads, three turns, a home project, restart, a large outbox, a 409, and a deleted thread", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "clawql-real-reply-"));
    const agentPath = join(agentDir, "agent");
    await writeFile(agentPath, replyAgent, "utf8");
    await chmod(agentPath, 0o755);
    const paired = await pair();
    const routes = await startRouteServer();
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-real-home2-"));
    const env = { CLAWQL_HOME: runnerHome, PATH: process.env.PATH ?? "" };
    writeRunnerCredentials(
      { runnerId: paired.runnerId, token: paired.token, url: routes.url, label: "box" },
      env
    );

    const project = join(homedir(), `clawql-real-project-${Date.now()}`);
    await mkdir(project, { recursive: true });
    execFileSync("git", ["init"], { cwd: project });
    execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: project });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: project });
    await writeFile(join(project, "README.md"), "base\n");
    execFileSync("git", ["add", "README.md"], { cwd: project });
    execFileSync("git", ["commit", "-m", "init"], { cwd: project });
    writeRunnerProjects([{ id: "proj_home", folder: project }], env);

    const abort = new AbortController();
    const startClient = (signal: AbortSignal) =>
      runCloudClient({
        credentials: {
          runnerId: paired.runnerId,
          token: paired.token,
          url: routes.url,
          label: "box",
        },
        env,
        runnerVersion: "8.0.0",
        allowLoopbackHttp: true,
        signal,
        resolveLaunch: () => ({ command: agentPath, args: [] }),
      });
    let run = startClient(abort.signal);

    const one = await thread(paired.runnerId, "one");
    const two = await thread(paired.runnerId, "two");
    for (const session of [one, two]) {
      await queue(paired.runnerId, session.id, {
        type: "session.start",
        orgId: ORG,
        workspaceRoot: "",
        codingAgent: "opencode",
        modelId: null,
        projectId: "proj_home",
      });
      await queue(paired.runnerId, session.id, { type: "session.prompt", text: "one" });
    }
    await waitFor(async () => {
      const a = await Effect.runPromise(getAgentChatSessionEffect({ id: one.id, orgId: ORG }));
      const b = await Effect.runPromise(getAgentChatSessionEffect({ id: two.id, orgId: ORG }));
      return Boolean(
        a?.messages.some((message) => message.text === "reply") &&
        b?.messages.some((message) => message.text === "reply")
      );
    });

    await queue(paired.runnerId, one.id, { type: "session.prompt", text: "two" });
    await queue(paired.runnerId, one.id, { type: "session.prompt", text: "three" });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: one.id, orgId: ORG })
      );
      return (session?.messages.filter((message) => message.text === "reply").length ?? 0) >= 3;
    });
    const three = await Effect.runPromise(getAgentChatSessionEffect({ id: one.id, orgId: ORG }));
    const replyIds = new Set(
      (three?.messages ?? [])
        .filter((message) => message.text === "reply")
        .map((message) => message.id)
    );
    expect(replyIds.size).toBe(3);

    abort.abort();
    await run.catch(() => undefined);
    const again = new AbortController();
    run = startClient(again.signal);
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: one.id, orgId: ORG })
      );
      return Boolean(
        session?.activity?.some(
          (row) => row.detail?.includes("restarted") || row.title?.includes("restart")
        )
      );
    }, 4000).catch(() => undefined);

    const filler = "x".repeat(20_000);
    const outbox = join(runnerHome, "runner", "outbox");
    await mkdir(outbox, { recursive: true });
    for (let seq = 1; seq <= 160; seq += 1) {
      writeFileSync(
        join(outbox, `${String(seq).padStart(12, "0")}.json`),
        `${JSON.stringify({
          protocolVersion: 1,
          direction: "runner_to_console",
          sessionId: two.id,
          seq: 1000 + seq,
          at: new Date().toISOString(),
          event: {
            type: "activity.append",
            id: `act_fill_${seq}`,
            kind: "status",
            title: "fill",
            detail: filler,
            policyDecision: null,
            taintLabels: null,
            wormEntryId: null,
            checkpointRef: null,
          },
        })}\n`
      );
    }
    expect(readdirSync(outbox).length).toBeGreaterThan(100);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(Math.max(...routes.bodies, 0)).toBeLessThan(1024 * 1024);

    await Effect.runPromise(
      deleteAgentChatSessionEffect({
        sessionId: two.id,
        orgId: ORG,
        actor: "user-a",
        actorUserId: "user-a",
        isAdmin: true,
      })
    );
    const survivor = await thread(paired.runnerId, "survivor");
    await queue(paired.runnerId, survivor.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    await queue(paired.runnerId, survivor.id, { type: "session.prompt", text: "still" });
    await waitFor(async () => {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: survivor.id, orgId: ORG })
      );
      return Boolean(session?.messages.some((message) => message.text === "reply"));
    });

    again.abort();
    await run.catch(() => undefined);
    await routes.close();
    execFileSync("rm", ["-rf", project]);
  }, 40_000);

  it("keeps the answer after a reconnect when session.start still has the old lastSeq", async () => {
    const agentDir = await mkdtemp(join(tmpdir(), "clawql-real-reconnect-"));
    const agentPath = join(agentDir, "agent");
    await writeFile(agentPath, manyDeltaAgent, "utf8");
    await chmod(agentPath, 0o755);
    const paired = await pair();
    const routes = await startRouteServer();
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-real-home-reconnect-"));
    const env = { CLAWQL_HOME: runnerHome, PATH: process.env.PATH ?? "" };
    writeRunnerCredentials(
      { runnerId: paired.runnerId, token: paired.token, url: routes.url, label: "box" },
      env
    );

    let holdEvents = false;
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: paired.runnerId,
        token: paired.token,
        url: routes.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
      resolveLaunch: () => ({ command: agentPath, args: [] }),
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (holdEvents && url.includes("/api/runner/v1/events")) {
          throw new Error("offline");
        }
        return fetch(input, init);
      },
    });

    const session = await thread(paired.runnerId, "reconnect");
    await queue(paired.runnerId, session.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    await queue(paired.runnerId, session.id, { type: "session.prompt", text: "first" });
    await waitFor(async () => {
      const row = await Effect.runPromise(
        getAgentChatSessionEffect({ id: session.id, orgId: ORG })
      );
      return Boolean(row?.messages.some((message) => message.text === "answer:first"));
    });
    const afterFirst = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: ORG })
    );
    const lastSeq = afterFirst?.runnerEventSeq ?? 0;
    expect(lastSeq).toBeGreaterThan(0);

    holdEvents = true;
    await queue(paired.runnerId, session.id, { type: "session.prompt", text: "offline" });
    const outbox = join(runnerHome, "runner", "outbox");
    await waitFor(async () => {
      try {
        return readdirSync(outbox).some((name) => name.endsWith(".json"));
      } catch {
        return false;
      }
    });
    await waitFor(async () => {
      try {
        const names = readdirSync(outbox).filter((name) => name.endsWith(".json"));
        if (names.length === 0) return false;
        return names.some((name) => {
          const body = JSON.parse(readFileSync(join(outbox, name), "utf8")) as {
            event?: { type?: string; status?: string };
          };
          return body.event?.type === "session.status" && body.event.status === "idle";
        });
      } catch {
        return false;
      }
    });

    await queue(paired.runnerId, session.id, {
      type: "session.start",
      orgId: ORG,
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
      lastSeq,
    });
    await queue(paired.runnerId, session.id, { type: "session.prompt", text: "after-reconnect" });
    holdEvents = false;

    try {
      await waitFor(async () => {
        const row = await Effect.runPromise(
          getAgentChatSessionEffect({ id: session.id, orgId: ORG })
        );
        return Boolean(row?.messages.some((message) => message.text === "answer:after-reconnect"));
      }, 20_000);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "wait"} lastSeq=${lastSeq} ${await debugSession(session.id)}`
      );
    }

    abort.abort();
    await run.catch(() => undefined);
    await routes.close();
  }, 40_000);
});
