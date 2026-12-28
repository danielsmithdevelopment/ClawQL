/**
 * T40 rows about child threads and the agent's environment on a customer's
 * paired computer. Every step goes through the API routes and the published
 * runner client. The coding agent is a scripted ACP process.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  startPairedConsole,
  waitFor,
  type PairedConsole,
} from "../../../../test-utils/paired-computer-harness";

const ORG = "org_paired_threads";

type Thread = Awaited<ReturnType<PairedConsole["turn"]>>;

/** Defines `env(body)` in a scripted turn: a call to the console with the turn's own token. */
const agentEnv = (url: string): string => `
  const token = mcpServers[0].headers.find((row) => row.name === "Authorization").value;
  const env = async (body) => {
    const res = await fetch(${JSON.stringify(`${url}/api/managed/agent-chat/env`)}, {
      method: "POST",
      headers: { authorization: token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
`;

describe("T40 credentials and child threads on a customer's computer", () => {
  let cloud: PairedConsole;

  afterEach(async () => {
    await cloud?.close();
  });

  const delegate = async (parent: Thread): Promise<Thread> => {
    const res = await cloud.post({ action: "delegate_session", sessionId: parent.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.session as Thread;
  };

  it("ACC-05 gives the agent no key, token or secret of ours", async () => {
    const orgKey = "sk-org-vault-model-key-0123456789";
    const serverKey = "sk-server-model-key-0123456789";
    cloud = await startPairedConsole({
      orgId: ORG,
      env: { OPENAI_API_KEY: serverKey, ANTHROPIC_API_KEY: serverKey, GITHUB_TOKEN: "ghp_server" },
    });
    const vault = join(cloud.home, "orgs", ORG, "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(
      join(vault, "providers.json"),
      JSON.stringify({ openaiApiKey: orgKey, anthropicApiKey: orgKey })
    );
    const onComputer = {
      GITHUB_TOKEN: "ghp_on_the_computer",
      OPENAI_API_KEY: "sk-on-the-computer",
      ANTHROPIC_API_KEY: "sk-ant-on-the-computer",
      AWS_SECRET_ACCESS_KEY: "aws-on-the-computer",
      CLAWQL_RUNNER_TOKEN: "runner-token-in-env",
      CLAWQL_API_KEY: "clawql-key-in-env",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "clawql-secret-in-env",
    };
    const computer = await cloud.pairComputer({
      env: onComputer,
      turns: { go: `say("done");` },
    });
    await cloud.turn({ prompt: "run:go" });

    const started = computer.agentLog().find((row) => row.event === "start");
    const env = started?.env ?? {};
    expect(env.PATH).toContain("bin");
    const credentials = JSON.parse(
      readFileSync(join(computer.home, "runner", "credentials.json"), "utf8")
    ) as { token: string };
    expect(credentials.token.length).toBeGreaterThan(20);
    const values = Object.values(env).join("\n");
    for (const secret of [
      orgKey,
      serverKey,
      "ghp_server",
      credentials.token,
      ...Object.values(onComputer),
    ]) {
      expect(values).not.toContain(secret);
    }
    expect(Object.keys(env).filter((name) => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(name))).toEqual(
      []
    );
    // The cloud never sent a model key to the computer either.
    expect(JSON.stringify(cloud.delivered())).not.toContain(orgKey);
    expect(JSON.stringify(cloud.delivered())).not.toContain(serverKey);
  }, 60_000);

  it("ACD-01 starts a child on the same computer and project, with its own work folder and messages", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      turns: {
        parent: `fs.writeFileSync("parent.txt", "p\\n"); say("parent done");`,
        child: `fs.writeFileSync("child.txt", process.cwd()); say("child done");`,
      },
    });
    const parent = await cloud.turn({ prompt: "run:parent" });
    const child = await delegate(parent);
    expect(child).toMatchObject({
      parentSessionId: parent.id,
      runnerId: computer.runnerId,
      projectId: parent.projectId,
      messages: [],
    });

    const answered = await cloud.turn({ prompt: "run:child", sessionId: child.id });
    expect(answered.messages.map((row) => row.text)).toEqual(["run:child", "child done"]);
    expect((await cloud.session(parent.id)).messages.map((row) => row.text)).toEqual([
      "run:parent",
      "parent done",
    ]);
    const childFolder = computer.worktree(child.id);
    const parentFolder = computer.worktree(parent.id);
    expect(readFileSync(join(childFolder, "child.txt"), "utf8")).toBe(childFolder);
    expect(childFolder).not.toBe(parentFolder);
    expect(existsSync(join(parentFolder, "child.txt"))).toBe(false);
    expect(existsSync(join(childFolder, "parent.txt"))).toBe(false);
    expect(existsSync(join(computer.project, "child.txt"))).toBe(false);
  }, 60_000);

  it("ACD-06 continues the child's turn after an approval, and the decision names the child", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    await cloud.pairComputer({
      turns: {
        parent: `say("parent done");`,
        ask: `
          const option = await ask("Save notes.txt", { path: "notes.txt" });
          say("answer " + option);
        `,
      },
    });
    const parent = await cloud.turn({ prompt: "run:parent" });
    const child = await delegate(parent);
    await cloud.send({ prompt: "run:ask", sessionId: child.id });
    const waiting = await waitFor("the child to ask", async () => {
      const row = await cloud.session(child.id);
      return row.status === "waiting_approval" && row.pendingPermission ? row : null;
    });
    const permissionId = waiting.pendingPermission?.id ?? "";
    const allowed = await cloud.post({
      action: "decide_permission",
      permissionId,
      decision: "allow-once",
      argumentDigest: waiting.pendingPermission?.argumentDigest,
    });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    const finished = await cloud.settled(child.id);
    expect(finished.messages.map((row) => row.text)).toContain("answer allow-once");

    const records = await cloud.audit("agent_chat.permission_decided");
    expect(records).toHaveLength(1);
    expect(records[0]?.outcome).toContain(`parent=${parent.id}; child=${child.id}`);
    const note = (await cloud.session(parent.id)).activity.find(
      (row) => row.title === "Child approval decided"
    );
    expect(note?.detail).toContain(`child=${child.id}`);
    expect(note?.detail).toContain("decision=allow-once");
  }, 60_000);

  it("ACD-08 lets the agent start, prompt and wait for a child with its turn token, within the limits", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      turns: {
        parent: `
          ${agentEnv(cloud.url)}
          const started = await env({ operation: "start_child" });
          const childSessionId = started.body.child.id;
          const prompted = await env({ operation: "prompt_child", childSessionId, prompt: "run:child" });
          const waited = await env({ operation: "wait_child", childSessionId, timeoutMs: 20000 });
          fs.writeFileSync("result.json", JSON.stringify({ started, prompted, waited }));
          say("done");
        `,
        child: `
          ${agentEnv(cloud.url)}
          fs.writeFileSync("result.json", JSON.stringify(await env({ operation: "start_child" })));
          say("child done");
        `,
        nine: `
          ${agentEnv(cloud.url)}
          const statuses = [];
          for (let i = 0; i < 8; i++) statuses.push(await env({ operation: "start_child" }));
          fs.writeFileSync("result.json", JSON.stringify(statuses));
          say("done");
        `,
      },
    });
    const result = (id: string) =>
      JSON.parse(readFileSync(join(computer.worktree(id), "result.json"), "utf8"));

    const parent = await cloud.turn({ prompt: "run:parent" });
    const { started, prompted, waited } = result(parent.id);
    expect([started.status, prompted.status, waited.status]).toEqual([200, 200, 200]);
    expect(waited.body).toMatchObject({ timedOut: false, child: { status: "idle" } });
    const child = await cloud.session(started.body.child.id);
    expect(child.messages.map((row) => row.text)).toEqual(["run:child", "child done"]);
    expect(child).toMatchObject({
      parentSessionId: parent.id,
      createdByUserId: "user-owner",
      permissionPolicy: "approval-required",
    });
    expect(result(child.id)).toMatchObject({
      status: 400,
      body: { error: "A child thread cannot start another child." },
    });

    await cloud.turn({ prompt: "run:nine", sessionId: parent.id });
    const more = result(parent.id) as { status: number; body: { error?: string } }[];
    expect(more.map((row) => row.status)).toEqual([200, 200, 200, 200, 200, 200, 200, 400]);
    expect(more.at(-1)?.body.error).toMatch(/at most 8/);
  }, 60_000);

  it("ACD-08 does not pass an admin's rights to a child that the agent starts", async () => {
    cloud = await startPairedConsole({ orgId: ORG, ownerRole: "Admin" });
    const computer = await cloud.pairComputer({
      turns: {
        parent: `
          ${agentEnv(cloud.url)}
          const child = (await env({ operation: "start_child" })).body.child.id;
          for (const prompt of ["run:ask", "run:next"]) {
            await env({ operation: "prompt_child", childSessionId: child, prompt });
          }
          fs.writeFileSync("child-id", child);
          say("done");
        `,
        ask: `say("answer " + (await ask("Save notes.txt", { path: "notes.txt" })));`,
        next: `say("done");`,
      },
    });
    const parent = await cloud.turn({ prompt: "run:parent" });
    const childId = readFileSync(join(computer.worktree(parent.id), "child-id"), "utf8");
    const byAgent = (await cloud.saved(childId)).queued;
    expect(byAgent.map((row) => row.text)).toEqual(["run:next"]);
    expect(byAgent[0]?.senderIsAdmin).toBeUndefined();

    // The same message from the admin does carry it, so the check above can fail.
    await cloud.send({ prompt: "run:next", sessionId: childId });
    const waiting = await waitFor("the child to ask", async () => {
      const row = await cloud.saved(childId);
      return row.pendingPermission && row.queued.length === 2 ? row : null;
    });
    expect(waiting.queued.at(-1)?.senderIsAdmin).toBe(true);

    await cloud.post({
      action: "decide_permission",
      permissionId: waiting.pendingPermission?.id,
      decision: "reject-once",
      argumentDigest: waiting.pendingPermission?.argumentDigest,
    });
    await waitFor("the queued messages to run", async () => {
      const row = await cloud.saved(childId);
      return row.status === "idle" && row.queued.length === 0;
    });
  }, 60_000);

  it("keeps the approval request and every queued message when they arrive at the same moment", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({ turns: { go: `say("done");` } });
    const thread = await cloud.turn({ prompt: "run:go" });
    await computer.disconnect();
    let seq = (await cloud.saved(thread.id)).runnerEventSeq ?? 0;
    const event = async (body: Record<string, unknown>) => {
      seq += 1;
      const res = await computer.postEvent({ sessionId: thread.id, seq, event: body });
      expect(res.status, await res.text()).toBe(200);
    };
    for (let round = 1; round <= 12; round += 1) {
      await event({ type: "session.status", status: "working", reason: null });
      await Promise.all([
        cloud.send({ prompt: `a${round}`, sessionId: thread.id }),
        event({
          type: "permission.request",
          permissionId: `perm_${round}`,
          prompt: "Save notes.txt",
          argumentDigest: null,
          wormEntryId: null,
        }),
        cloud.send({ prompt: `b${round}`, sessionId: thread.id }),
      ]);
      const row = await cloud.saved(thread.id);
      expect(row, `round ${round}`).toMatchObject({
        status: "waiting_approval",
        pendingPermission: { id: `perm_${round}` },
      });
      expect(row.queued, `round ${round}`).toHaveLength(round * 2);
    }
  }, 60_000);
});
