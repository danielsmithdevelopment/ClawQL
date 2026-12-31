import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithMcpRequestContext, type McpRequestContext } from "clawql-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pendingDatabaseUrl,
  resetPendingPostgresPoolForTests,
} from "./pending-execution-postgres.js";
import {
  decidePendingExecution,
  liftPendingBlock,
  loadPendingExecution,
  parkMandateExecute,
} from "./pending-execution-service.js";
import {
  resetPendingSqliteCacheForTests,
  updatePendingStatusEffect,
  writePendingExecutionEffect,
} from "./pending-execution-store.js";
import { agentSessionScope, requesterFromContext } from "./requester.js";
import { Effect } from "effect";

const databaseUrl = pendingDatabaseUrl();
const ANA = { kind: "operator" as const, id: "ana" };

let home: string;
let company: string;

/** An agent of `company` with one API key. */
const agent = (extra: Partial<McpRequestContext> = {}): McpRequestContext => ({
  tenantId: company,
  orgId: company,
  keyId: "cqk_1",
  sub: "user_1",
  sessionId: "mcp-1",
  ...extra,
});

const ask = (context = agent(), name = "first") =>
  runWithMcpRequestContext(context, () =>
    parkMandateExecute({
      operationId: "createItem",
      args: { name },
      risk: { level: "MEDIUM", policy: "mandate", source: "spec-default", reason: "HTTP POST" },
    })
  );

const deny = (id: string, blockSession = false) =>
  decidePendingExecution(id, "decline", { orgId: company, approvedBy: ANA, blockSession });

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "repeated-call-"));
  company = `org-${Math.random().toString(36).slice(2, 10)}`;
  vi.stubEnv("CLAWQL_HOME", home);
  vi.stubEnv("CLAWQL_WORM_ENABLED", "0");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  resetPendingSqliteCacheForTests();
  await resetPendingPostgresPoolForTests();
  await rm(home, { recursive: true, force: true });
});

describe.each(["postgres", "sqlite", "file"])("a call that is sent again, %s store", (store) => {
  const test = it.skipIf(store === "postgres" && !databaseUrl);
  beforeEach(() => vi.stubEnv("CLAWQL_PENDING_STORE", store));

  test("is held once, also when it is sent several times at once", async () => {
    const answers = await Promise.all([ask(), ask(), ask(), ask()]);
    const later = await ask();

    expect(new Set([...answers, later].map((a) => a.executionId)).size).toBe(1);
    expect(later).toMatchObject({ status: "mandate_required", parked: true });
    expect((await ask(agent(), "second")).executionId).not.toBe(later.executionId);
  });

  test("denied once: the agent is told, and asking again makes a new request", async () => {
    const first = await ask();
    await deny(first.executionId);

    expect(await ask()).toMatchObject({ status: "declined", executionId: first.executionId });
    const again = await ask();
    expect(again.status).toBe("mandate_required");
    expect(again.executionId).not.toBe(first.executionId);
  });

  test("denied and blocked: refused without a new request until a person lifts it", async () => {
    const first = await ask();
    await deny(first.executionId, true);

    for (let i = 0; i < 3; i += 1) {
      expect(await ask()).toMatchObject({ status: "blocked", executionId: first.executionId });
    }
    // Other arguments, another session and another company are not blocked.
    expect((await ask(agent(), "second")).status).toBe("mandate_required");
    expect((await ask(agent({ keyId: "cqk_2" }))).status).toBe("blocked");
    expect((await ask(agent({ sessionId: "mcp-9" }))).status).toBe("mandate_required");
    expect((await ask(agent({ tenantId: "other", orgId: "other" }))).status).toBe(
      "mandate_required"
    );

    const lift = () => liftPendingBlock(first.executionId, { orgId: company, liftedBy: ANA });
    const lifts = await Promise.allSettled([lift(), lift()]);
    expect(lifts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await loadPendingExecution(first.executionId, home, company))?.block).toMatchObject({
      by: "operator:ana",
      liftedBy: "operator:ana",
    });

    const again = await ask();
    expect(again.status).toBe("mandate_required");
    expect(again.executionId).not.toBe(first.executionId);
  });

  test("a block lasts for its MCP session and ends when the client reconnects", async () => {
    const first = await ask();
    await deny(first.executionId, true);

    expect((await ask()).status).toBe("blocked");
    expect((await ask(agent({ sessionId: "mcp-2" }))).status).toBe("mandate_required");
  });

  test("a call with no session of its own can be denied once, but not blocked", async () => {
    const noSession = agent({ sessionId: "mcp" });
    const first = await ask(noSession);

    await expect(deny(first.executionId, true)).rejects.toThrow(/only be denied once/);
    await deny(first.executionId);
    // With no session, the same call cannot be known to be the same session's.
    expect((await ask(noSession)).status).toBe("mandate_required");
  });

  test("a block in one chat thread does not reach another thread", async () => {
    const thread = (sessionId: string, sub: string) =>
      agent({ tokenUse: "agent-chat-turn", keyId: undefined, sessionId, sub });
    const first = await ask(thread("t1", "user_1"));
    await deny(first.executionId, true);

    expect((await ask(thread("t1", "user_2"))).status).toBe("blocked");
    expect((await ask(thread("t2", "user_1"))).status).toBe("mandate_required");
  });

  test("a lift that cannot be recorded leaves the block in place", async () => {
    const first = await ask();
    await deny(first.executionId, true);

    await expect(
      liftPendingBlock(first.executionId, {
        orgId: company,
        liftedBy: ANA,
        record: () => Promise.reject(new Error("audit log is down")),
      })
    ).rejects.toThrow("audit log is down");
    expect((await ask()).status).toBe("blocked");
  });

  test("an old denial or an expired request does not answer a new call", async () => {
    const first = await ask();
    await deny(first.executionId);
    const dayAgo = new Date(Date.now() - 25 * 3600_000).toISOString();
    await Effect.runPromise(
      updatePendingStatusEffect(
        first.executionId,
        { status: "declined", completedAt: dayAgo },
        home,
        company
      )
    );
    const second = await ask();
    expect(second.status).toBe("mandate_required");

    const record = (await loadPendingExecution(second.executionId, home, company))!;
    await Effect.runPromise(
      writePendingExecutionEffect({ ...record, expiresAt: dayAgo }, home, company)
    );
    expect((await ask()).executionId).not.toBe(second.executionId);
  });

  test("a call held before sessions were saved can only be denied once", async () => {
    const { executionId } = await ask();
    const record = (await loadPendingExecution(executionId, home, company))!;
    await Effect.runPromise(
      writePendingExecutionEffect({ ...record, requester: undefined }, home, company)
    );

    await expect(deny(executionId, true)).rejects.toThrow(/only be denied once/);
    expect((await deny(executionId)).status).toBe("declined");
  });
});

describe("agentSessionScope", () => {
  it("is the MCP session, so a client that reconnects with a new one is a new session", () => {
    const key = { keyId: "k", sub: "u" };
    expect(agentSessionScope({ ...key, sessionId: "a" })).toBe(
      agentSessionScope({ sessionId: "a" })
    );
    expect(agentSessionScope({ ...key, sessionId: "a" })).not.toBe(
      agentSessionScope({ ...key, sessionId: "b" })
    );
  });

  it("is the chat thread in Agent Chat, whatever key the turn uses", () => {
    expect(agentSessionScope({ tokenUse: "agent-chat-turn", sessionId: "t1", keyId: "a" })).toBe(
      agentSessionScope({ tokenUse: "agent-chat-turn", sessionId: "t1", keyId: "b" })
    );
    expect(agentSessionScope({ tokenUse: "agent-chat-turn", sessionId: "t1" })).not.toBe(
      agentSessionScope({ sessionId: "t1" })
    );
  });

  it("is unknown without a session of its own", () => {
    expect(agentSessionScope(undefined)).toBeUndefined();
    expect(agentSessionScope({})).toBeUndefined();
    expect(agentSessionScope({ keyId: "k", sub: "u" })).toBeUndefined();
    // What the gateway puts in when a request has no MCP session.
    expect(agentSessionScope({ keyId: "k", sessionId: "mcp" })).toBeUndefined();
    expect(requesterFromContext({ keyId: "k", sessionId: "mcp" }).scope).toBeUndefined();
  });

  it("does not let a key claim to be a chat thread", () => {
    expect(agentSessionScope({ keyId: "k", tokenUse: "agent-chat-turn" })).toBeUndefined();
    expect(agentSessionScope({ keyId: "chat", sub: "t1" })).not.toBe(
      agentSessionScope({ tokenUse: "agent-chat-turn", sessionId: "t1" })
    );
  });
});
