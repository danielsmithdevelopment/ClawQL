import { execFile, execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { loadPendingExecution, parkMandateExecute } from "clawql-api";
import { stateDatabaseUrl } from "clawql-core";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  breakAuditLog,
  holdAuditAppendLock,
  readState,
  readStateText,
  type AuditLogTarget,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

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
import {
  loadManagedAuditChainRecordsEffect,
  resetManagedAuditChainAppendGatesForTests,
} from "@/lib/managed/live/audit-chain";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import { decideManagedReviewEffect } from "@/lib/managed/live/review";
import {
  flushMissedAgentChatAudit,
  keepMissedAgentChatAudit,
  resetMissedAgentChatAuditFlushForTests,
} from "@/lib/managed/live/agent-chat-turn/save";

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

function auditLog(home: string, orgId: string): AuditLogTarget {
  return { path: auditChainPath(home, orgId), orgId, env: liveEnv(home) };
}

/** What undoes the current break or hang, by audit log path. */
const repairs = new Map<string, () => Promise<void>>();

async function breakAuditStore(home: string, orgId: string): Promise<void> {
  await mkdir(join(home, "orgs", orgId, "Dashboard"), { recursive: true });
  repairs.set(auditChainPath(home, orgId), await breakAuditLog(auditLog(home, orgId)));
}

async function restoreAuditStore(home: string, orgId: string): Promise<void> {
  await repairs.get(auditChainPath(home, orgId))?.();
  repairs.delete(auditChainPath(home, orgId));
  await rm(auditChainPath(home, orgId), { recursive: true, force: true });
}

async function hangAuditStore(home: string, orgId: string): Promise<void> {
  if (stateDatabaseUrl(liveEnv(home))) {
    const release = await holdAuditAppendLock(auditLog(home, orgId));
    repairs.set(auditChainPath(home, orgId), release);
    return;
  }
  await mkdir(join(home, "orgs", orgId, "Dashboard"), { recursive: true });
  execFileSync("mkfifo", [auditChainPath(home, orgId)]);
}

/**
 * Let a hung audit store answer again. For a FIFO, opening for read in the append path waits for a
 * writer; the later appendFile waits for a reader that actually consumes.
 */
async function unblockHungAuditStore(home: string, orgId: string): Promise<() => Promise<void>> {
  const path = auditChainPath(home, orgId);
  if (stateDatabaseUrl(liveEnv(home))) {
    await repairs.get(path)?.();
    repairs.delete(path);
    return async () => undefined;
  }
  const reader = createReadStream(path);
  reader.resume();
  const writer = await open(path, "w");
  return async () => {
    reader.destroy();
    await writer.close();
  };
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition was not met in time");
}

function missedAuditPath(home: string, orgId: string): string {
  return join(home, "orgs", orgId, "Dashboard", "audit-missed.json");
}

async function waitForMissedOutcome(
  home: string,
  orgId: string,
  needle: string,
  timeoutMs = 1000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readStateText(missedAuditPath(home, orgId), liveEnv(home));
      if (raw.includes(needle)) return;
    } catch {
      // Queue file is not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`missed audit queue did not record ${needle}`);
}

async function waitForAudit(
  env: NodeJS.ProcessEnv,
  predicate: (records: Awaited<ReturnType<typeof readAudit>>) => boolean,
  timeoutMs = 1000
): Promise<Awaited<ReturnType<typeof readAudit>>> {
  const deadline = Date.now() + timeoutMs;
  let records = await readAudit(env);
  while (Date.now() < deadline) {
    if (predicate(records)) return records;
    await new Promise((resolve) => setTimeout(resolve, 20));
    records = await readAudit(env);
  }
  return records;
}

const execFileAsync = promisify(execFile);

async function runTwoProcessFlush(
  env: NodeJS.ProcessEnv,
  orgId: string,
  holdPath: string
): Promise<void> {
  const root = process.cwd();
  const live = join(root, "src/lib/managed/live");
  try {
    await execFileAsync(
      "bash",
      [
        join(live, "close-inherited-fds.sh"),
        process.execPath,
        join(live, "agent-chat-approval-audit-two-process.mjs"),
      ],
      {
        cwd: root,
        timeout: 55_000,
        env: {
          ...env,
          NODE_OPTIONS: "",
          CLAWQL_FLUSH_ORG_ID: orgId,
          CLAWQL_AGENT_CHAT_FLUSH_HOLD: holdPath,
        },
      }
    );
  } catch (cause) {
    const detail =
      cause && typeof cause === "object" && "stderr" in cause
        ? String((cause as { stderr?: string }).stderr ?? "").trim()
        : "";
    throw new Error(detail || (cause instanceof Error ? cause.message : String(cause)));
  }
}

async function readMissedIds(home: string, orgId: string): Promise<string[]> {
  try {
    const parsed = await readState<{
      records?: Array<{ id?: string; outcome?: string }>;
    }>(missedAuditPath(home, orgId), liveEnv(home));
    return (parsed.records ?? []).map((row) => row.id ?? "").filter(Boolean);
  } catch {
    return [];
  }
}

async function parkPermission(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly permissionId: string;
  readonly runnerKind?: "remote" | null;
  readonly prompt?: string;
  readonly orgId?: string;
}): Promise<void> {
  const prompt = input.prompt ?? "Read README.md";
  const args = { path: "README.md" };
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId ?? "org_live",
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
  afterEach(async () => {
    for (const repair of repairs.values()) await repair();
    repairs.clear();
    resetManagedAuditChainAppendGatesForTests();
    resetMissedAgentChatAuditFlushForTests();
  });

  it("refuses allow for a local agent when the audit store fails and the agent does nothing", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_local_allow";
    const permissionId = "perm_local_allow";
    await parkPermission({ env, sessionId, permissionId });
    await breakAuditStore(home, "org_live");

    const waiting = waitForAgentPermission({
      permissionId,
      timeoutMs: 2_000,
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
        actor: "dana@example.test",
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
    await waitForMissedOutcome(home, "org_live", permissionId);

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

    const records = await waitForAudit(env, (rows) =>
      rows.some(
        (row) =>
          row.action === "agent_chat.permission_decided" &&
          auditPermissionId(row.outcome) === permissionId
      )
    );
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

  it("records a missed queue entry once when two flushes run together", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });
    await keepMissedAgentChatAudit({
      orgId: "org_live",
      actor: "dana@example.test",
      action: "agent_chat.permission_decided",
      outcome: "perm_double_flush:reject-once:digest=none:by=dana@example.test",
      tone: "warn",
      env,
    });
    const queuedIds = await readMissedIds(home, "org_live");
    expect(queuedIds).toHaveLength(1);
    const missedId = queuedIds[0]!;

    await Promise.all([
      flushMissedAgentChatAudit({ orgId: "org_live", env }),
      flushMissedAgentChatAudit({ orgId: "org_live", env }),
    ]);

    const records = await readAudit(env);
    expect(records.filter((row) => row.id === missedId)).toHaveLength(1);
    expect(await readMissedIds(home, "org_live")).toEqual([]);
  });

  it("records each queued entry once when two processes flush the same org", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_two_process_flush";
    await mkdir(join(home, "orgs", orgId, "Dashboard"), { recursive: true });
    await keepMissedAgentChatAudit({
      orgId,
      actor: "dana@example.test",
      action: "agent_chat.permission_decided",
      outcome: "perm_two_process_a:reject-once:digest=none:by=dana@example.test",
      tone: "warn",
      env,
    });
    await keepMissedAgentChatAudit({
      orgId,
      actor: "dana@example.test",
      action: "agent_chat.permission_decided",
      outcome: "perm_two_process_b:reject-once:digest=none:by=dana@example.test",
      tone: "warn",
      env,
    });
    const queuedIds = await readMissedIds(home, orgId);
    expect(queuedIds).toHaveLength(2);

    const holdPath = join(home, "flush-hold");
    await runTwoProcessFlush(env, orgId, holdPath);

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    for (const missedId of queuedIds) {
      expect(records.filter((row) => row.id === missedId)).toHaveLength(1);
    }
    expect(await readMissedIds(home, orgId)).toEqual([]);
  }, 60_000);

  it("keeps a queue entry added while a flush is in progress", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });
    await keepMissedAgentChatAudit({
      orgId: "org_live",
      actor: "dana@example.test",
      action: "agent_chat.permission_decided",
      outcome: "perm_flush_first:reject-once:digest=none:by=dana@example.test",
      tone: "warn",
      env,
    });
    await hangAuditStore(home, "org_live");
    const flushing = flushMissedAgentChatAudit({ orgId: "org_live", env });
    await waitUntil(async () => {
      const remaining = await readStateText(missedAuditPath(home, "org_live"), liveEnv(home));
      return remaining.includes("perm_flush_first");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await keepMissedAgentChatAudit({
      orgId: "org_live",
      actor: "dana@example.test",
      action: "agent_chat.permission_decided",
      outcome: "perm_added_during_flush:reject-once:digest=none:by=dana@example.test",
      tone: "warn",
      env,
    });
    const closeHung = await unblockHungAuditStore(home, "org_live");
    await flushing;
    await closeHung();

    const remaining = await readStateText(missedAuditPath(home, "org_live"), liveEnv(home));
    expect(remaining).toContain("perm_added_during_flush");
    expect(remaining).not.toContain("perm_flush_first");
  });

  it("queues reject for retry when the audit store never answers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_reject_hang_queue";
    const permissionId = "perm_reject_hang_queue";
    const laterPermissionId = "perm_reject_hang_later";
    const orgId = "org_reject_hang_queue";
    await parkPermission({ env, sessionId, permissionId, orgId });
    await hangAuditStore(home, orgId);

    const decided = await Promise.race([
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "reject-once",
          orgId,
          actor: "dana@example.test",
          env,
        })
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("reject waited for the audit log")), 800);
      }),
    ]);
    expect(decided.lastPermissionDecision?.decision).toBe("reject-once");

    await waitForMissedOutcome(home, orgId, permissionId, 15_000);
    const queuedIds = await readMissedIds(home, orgId);
    expect(queuedIds).toHaveLength(1);
    const missedId = queuedIds[0]!;

    await parkPermission({
      env,
      sessionId: "acs_reject_hang_later",
      permissionId: laterPermissionId,
      orgId,
    });
    const later = await Promise.race([
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: laterPermissionId,
          decision: "reject-once",
          orgId,
          actor: "dana@example.test",
          env,
        })
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("later reject waited on the hung audit lock")), 800);
      }),
    ]);
    expect(later.lastPermissionDecision?.decision).toBe("reject-once");
    await waitForMissedOutcome(home, orgId, laterPermissionId, 25_000);

    const closeHung = await unblockHungAuditStore(home, orgId);
    await closeHung();
    await restoreAuditStore(home, orgId);
    await flushMissedAgentChatAudit({ orgId, env });

    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(records.filter((row) => row.id === missedId)).toHaveLength(1);
    expect(
      records.filter(
        (row) =>
          row.action === "agent_chat.permission_decided" &&
          auditPermissionId(row.outcome) === permissionId
      )
    ).toHaveLength(1);
  }, 60_000);

  it("refuses allow without hanging when the audit store never answers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_allow_hang";
    const permissionId = "perm_allow_hang";
    const orgId = "org_allow_hang";
    await parkPermission({ env, sessionId, permissionId, orgId });
    await hangAuditStore(home, orgId);

    await expect(
      Promise.race([
        Effect.runPromise(
          decideAgentChatPermissionEffect({
            permissionId,
            decision: "allow-once",
            orgId,
            actor: "dana@example.test",
            env,
          })
        ),
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("allow waited past the audit timeout")), 15_000);
        }),
      ])
    ).rejects.toThrow(APPROVAL_AUDIT_FAILED);

    const session = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId, env })
    );
    expect(session?.pendingPermission?.id).toBe(permissionId);
    expect(session?.pendingPermission?.decision ?? null).toBeNull();

    const closeHung = await unblockHungAuditStore(home, orgId);
    await closeHung();
    await restoreAuditStore(home, orgId);
    const allowed = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId,
        decision: "allow-once",
        orgId,
        actor: "dana@example.test",
        env,
      })
    );
    expect(allowed.lastPermissionDecision?.decision).toBe("allow-once");
    const records = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(
      records.filter(
        (row) =>
          row.action === "agent_chat.permission_decided" &&
          auditPermissionId(row.outcome) === permissionId &&
          row.outcome.includes(":allow-once:")
      )
    ).toHaveLength(1);
  }, 30_000);

  it("rejects without waiting when the audit store never answers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_reject_hang";
    const permissionId = "perm_reject_hang";
    const orgId = "org_reject_hang";
    await parkPermission({ env, sessionId, permissionId, orgId });
    await hangAuditStore(home, orgId);

    const decided = await Promise.race([
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "reject-once",
          orgId,
          actor: "dana@example.test",
          env,
        })
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("reject waited for the audit log")), 800);
      }),
    ]);
    expect(decided.lastPermissionDecision?.decision).toBe("reject-once");
    const closeHung = await unblockHungAuditStore(home, orgId);
    await closeHung();
  });

  it("stops without waiting when the audit store never answers", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_stop_hang";
    const orgId = "org_stop_hang";
    await parkPermission({ env, sessionId, permissionId: "perm_stop_hang", orgId });
    await hangAuditStore(home, orgId);

    const stopped = await Promise.race([
      Effect.runPromise(
        stopAgentChatTurnEffect({
          sessionId,
          orgId,
          actor: "dana@example.test",
          env,
        })
      ),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("stop waited for the audit log")), 800);
      }),
    ]);
    expect(stopped.messages.some((message) => message.text === "Stop requested.")).toBe(true);
    const closeHung = await unblockHungAuditStore(home, orgId);
    await closeHung();
  });

  it("records who pressed Stop", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = "acs_stop_actor";
    await parkPermission({ env, sessionId, permissionId: "perm_stop_actor" });
    await Effect.runPromise(
      stopAgentChatTurnEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    const records = await waitForAudit(
      env,
      (rows) =>
        rows.some(
          (row) =>
            row.action === "agent_chat.turn_stopped" &&
            row.actor === "dana@example.test" &&
            row.outcome.includes(sessionId)
        ),
      2000
    );
    expect(
      records.some(
        (row) =>
          row.action === "agent_chat.turn_stopped" &&
          row.actor === "dana@example.test" &&
          row.outcome.includes(sessionId)
      )
    ).toBe(true);
  });

  it("accepts a retry after a remote reject fails to send", async () => {
    const home = await tempHome();
    let failSend = true;
    const runner = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        if (failSend) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "send failed" }));
          return;
        }
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            sessionId: string;
            seq: number;
          };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                protocolVersion: 1,
                direction: "runner_to_console",
                sessionId: body.sessionId,
                seq: (body.seq ?? 0) + 1,
                at: new Date().toISOString(),
                event: { type: "session.status", status: "idle", reason: null },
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
    const sessionId = "acs_remote_reject_retry";
    const permissionId = "perm_remote_reject_retry";
    try {
      await parkPermission({ env, sessionId, permissionId, runnerKind: "remote" });
      await expect(
        Effect.runPromise(
          decideAgentChatPermissionEffect({
            permissionId,
            decision: "reject-once",
            orgId: "org_live",
            actor: "dana@example.test",
            env,
          })
        )
      ).rejects.toThrow(/Runner HTTP 500/);

      failSend = false;
      const retried = await Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId,
          decision: "reject-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      );
      expect(retried.lastPermissionDecision?.decision).toBe("reject-once");
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("records that an allow was not delivered when the remote runner cannot be reached", async () => {
    const home = await tempHome();
    const runner = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, hostLabel: "runner-host-1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/session") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unreachable" }));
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
    const sessionId = "acs_allow_undelivered";
    const permissionId = "perm_allow_undelivered";
    try {
      await parkPermission({ env, sessionId, permissionId, runnerKind: "remote" });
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
      ).rejects.toThrow(/Runner HTTP 500/);

      const records = await readAudit(env);
      expect(
        records.some(
          (row) =>
            row.action === "agent_chat.permission_decided" &&
            auditPermissionId(row.outcome) === permissionId
        )
      ).toBe(true);
      expect(
        records.some(
          (row) =>
            row.action === "agent_chat.permission_not_delivered" &&
            row.outcome.includes(permissionId) &&
            row.outcome.includes("not_delivered")
        )
      ).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
