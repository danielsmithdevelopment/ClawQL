import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadPendingExecution, parkMandateExecute } from "clawql-api";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { effectExitFailureMessage } from "@/lib/effect-exit-message";

import {
  clearAgentPermissionWaitersForTests,
  permissionArgumentDigest,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import {
  decideAgentChatPermissionEffect,
  stopAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import { loadManagedAuditChainRecordsEffect } from "@/lib/managed/live/audit-chain";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import { decideManagedReviewEffect } from "@/lib/managed/live/review";

const APPROVAL_AUDIT_FAILED = "We could not record this approval, so nothing was run. Try again.";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-approval-audit-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  process.env.CLAWQL_E2E_HARNESS = "1";
  if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS: "2000",
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
    CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-test-secret",
    CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
  };
}

function auditChainPath(home: string, orgId: string): string {
  return join(home, "orgs", orgId, "Dashboard", "audit-chain.jsonl");
}

async function breakAuditStore(home: string, orgId: string): Promise<void> {
  await mkdir(join(home, "orgs", orgId, "Dashboard"), { recursive: true });
  await mkdir(auditChainPath(home, orgId), { recursive: true });
}

async function restoreAuditStore(home: string, orgId: string): Promise<void> {
  await rm(auditChainPath(home, orgId), { recursive: true, force: true });
}

async function parkPermission(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly permissionId: string;
  readonly runnerKind?: "remote" | null;
  readonly prompt?: string;
}): Promise<void> {
  const prompt = input.prompt ?? "Read README.md";
  const args = { path: "README.md" };
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: "org_live",
      env: input.env,
      mutate: (sessions) => {
        const created = createAgentChatSession({
          title: "Parked approval",
          codingAgent: "Cursor",
          providerId: "cursor",
          providerLabel: "Cursor",
          modelId: "Agent default",
        });
        const next = {
          ...created,
          id: input.sessionId,
          status: "waiting_approval" as const,
          runnerKind: input.runnerKind ?? null,
          pendingPermission: {
            id: input.permissionId,
            prompt,
            createdAt: new Date().toISOString(),
            argumentDigest: permissionArgumentDigest(args),
            wormEntryId: null,
            argumentsJson: JSON.stringify(args),
            decision: null,
            decidedBy: null,
            decidedAt: null,
          },
        };
        return { sessions: replaceAgentChatSession(sessions, next), result: true };
      },
    })
  );
}

async function readAudit(env: NodeJS.ProcessEnv) {
  return Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId: "org_live", env }));
}

/** Outcome is `${permissionId}:${decision}:...`; match the id field exactly. */
function auditPermissionId(outcome: string): string {
  return outcome.split(":")[0] ?? "";
}

describe("T45 no approval without an audit record", () => {
  it("refuses allow for a local agent when the audit store fails and the agent does nothing", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_local_allow";
    const permissionId = "perm_local_allow";
    await parkPermission({ env, sessionId, permissionId });
    await breakAuditStore(home, "org_live");

    const waiting = waitForAgentPermission({
      permissionId,
      timeoutMs: 400,
      orgId: "org_live",
      env,
      sessionId,
    });

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(APPROVAL_AUDIT_FAILED);

    const session = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId: "org_live", env })
    );
    expect(session?.pendingPermission?.id).toBe(permissionId);
    expect(session?.pendingPermission?.decision ?? null).toBeNull();
    expect(session?.lastPermissionDecision).toBeNull();

    const outcome = await Promise.race([
      waiting.then((value) => value),
      new Promise<"still-waiting">((resolve) => {
        setTimeout(() => resolve("still-waiting"), 150);
      }),
    ]);
    expect(outcome).toBe("still-waiting");
    clearAgentPermissionWaitersForTests();
  });

  it("refuses allow for a remote runner when the audit store fails and sends no permission.decide", async () => {
    const home = await tempHome();
    const posted: unknown[] = [];
    const runner = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            seq: number;
            event?: { type?: string };
          };
          posted.push(body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                protocolVersion: 1,
                direction: "runner_to_console",
                sessionId: body.sessionId,
                seq: (body.seq ?? 0) + 1,
                at: new Date().toISOString(),
                event: { type: "session.status", status: "working", reason: null },
              },
            ])
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    const address = runner.address();
    if (!address || typeof address === "string") throw new Error("no runner port");
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
    };
    const sessionId = "acs_remote_allow";
    const permissionId = "perm_remote_allow";
    try {
      await parkPermission({
        env,
        sessionId,
        permissionId,
        runnerKind: "remote",
      });
      await breakAuditStore(home, "org_live");

      await expect(
        Effect.runPromise(
          decideAgentChatPermissionEffect({
            permissionId,
            decision: "allow-once",
            orgId: "org_live",
            actor: "dana@example.test",
            env,
          })
        )
      ).rejects.toThrow(APPROVAL_AUDIT_FAILED);

      expect(
        posted.some(
          (row) =>
            row &&
            typeof row === "object" &&
            (row as { event?: { type?: string } }).event?.type === "permission.decide"
        )
      ).toBe(false);

      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: sessionId, orgId: "org_live", env })
      );
      expect(session?.pendingPermission?.id).toBe(permissionId);
      expect(session?.pendingPermission?.decision ?? null).toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("lets reject proceed when the audit store fails", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_reject";
    const permissionId = "perm_reject";
    await parkPermission({ env, sessionId, permissionId });
    await breakAuditStore(home, "org_live");

    const decided = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId,
        decision: "reject-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(decided.lastPermissionDecision?.decision).toBe("reject-once");
    expect(decided.pendingPermission).toBeNull();
  });

  it("lets stop proceed when the audit store fails", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_stop";
    await parkPermission({ env, sessionId, permissionId: "perm_stop" });
    await breakAuditStore(home, "org_live");

    const stopped = await Effect.runPromise(
      stopAgentChatTurnEffect({
        sessionId,
        orgId: "org_live",
        env,
      })
    );
    expect(stopped.messages.some((message) => message.text === "Stop requested.")).toBe(true);
  });

  it("writes the missed reject record after the audit store recovers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_recover";
    const permissionId = "perm_missed_reject";
    const flushPermissionId = "perm_flush_after_recovery";
    await parkPermission({ env, sessionId, permissionId });
    await breakAuditStore(home, "org_live");

    await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId,
        decision: "reject-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );

    await restoreAuditStore(home, "org_live");
    await parkPermission({
      env,
      sessionId: "acs_flush_after_recovery",
      permissionId: flushPermissionId,
    });
    await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: flushPermissionId,
        decision: "reject-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );

    const records = await readAudit(env);
    const recovered = records.filter(
      (row) =>
        row.action === "agent_chat.permission_decided" &&
        auditPermissionId(row.outcome) === permissionId &&
        row.outcome.includes(":reject-once:")
    );
    expect(recovered).toHaveLength(1);
    expect(auditPermissionId(recovered[0]!.outcome)).toBe(permissionId);
    expect(auditPermissionId(recovered[0]!.outcome)).not.toBe(flushPermissionId);
  });

  it("allows after a retry once the audit store recovers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_retry";
    const permissionId = "perm_retry";
    await parkPermission({ env, sessionId, permissionId });
    await breakAuditStore(home, "org_live");

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(APPROVAL_AUDIT_FAILED);

    await restoreAuditStore(home, "org_live");
    const allowed = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId,
        decision: "allow-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(allowed.lastPermissionDecision?.decision).toBe("allow-once");
    const records = await readAudit(env);
    expect(
      records.filter(
        (row) =>
          row.action === "agent_chat.permission_decided" && row.outcome.includes("allow-once")
      )
    ).toHaveLength(1);
  });

  it("applies two simultaneous allows at most once with one audit record", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_twice";
    const permissionId = "perm_twice";
    await parkPermission({ env, sessionId, permissionId });

    const results = await Promise.allSettled([
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      ),
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      ),
    ]);
    const fulfilled = results.filter((row) => row.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);

    const session = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId: "org_live", env })
    );
    expect(session?.lastPermissionDecision?.decision).toBe("allow-once");
    const records = await readAudit(env);
    expect(
      records.filter(
        (row) =>
          row.action === "agent_chat.permission_decided" &&
          auditPermissionId(row.outcome) === permissionId &&
          row.outcome.includes(":allow-once:")
      )
    ).toHaveLength(1);
  });

  it("refuses a Review approve when the audit store fails", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgHome = await Effect.runPromise(
      resolveDashboardManagedHomeEffect({ orgId: "org_live", env })
    );
    const parked = await parkMandateExecute({
      operationId: "patchItem",
      args: { id: "t45-review" },
      risk: {
        level: "HIGH",
        policy: "mandate",
        source: "spec-default",
        reason: "t45",
      },
      home: orgHome,
    });
    await breakAuditStore(home, "org_live");

    const exit = await Effect.runPromiseExit(
      decideManagedReviewEffect({
        id: parked.executionId,
        kind: "change",
        decision: "approve",
        operatorId: "user_dana",
        orgId: "org_live",
        env,
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(effectExitFailureMessage(exit, "")).toContain(APPROVAL_AUDIT_FAILED);
    }

    const still = await loadPendingExecution(parked.executionId, orgHome);
    expect(still?.status).toBe("pending");
  });
});
