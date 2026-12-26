/**
 * Isolated replica worker process for two-server Postgres ops-state integration tests
 * (T31 #1c impersonation + audit, #1d console & webhook rate limits, #1e offline-runner expiry).
 *
 * Each worker runs in its own Node process with its own `CLAWQL_HOME` disk
 * directory, its own Postgres pool, and its own module-level Maps/Refs/timers.
 */
import type { ConsoleToRunnerEnvelope } from "clawql-agents";
import {
  pruneExpiredPostgresRateLimits,
  resetStatePostgresPoolForTests,
  resolveStateNamespace,
} from "clawql-core";
import { addOrgMemberEffect, createOrg } from "clawql-payments";
import { Effect } from "effect";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";

import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { verifyManagedAuditChainEffect } from "@/lib/managed/live/audit-chain";
import {
  getActiveImpersonationEffect,
  listDurableImpersonationAuditEffect,
  listSupportAuditRuntimeEffect,
  startImpersonationEffect,
  stopImpersonationEffect,
} from "@/lib/managed/live/impersonation";
import {
  acknowledgeAndListRunnerCommandsEffect,
  bindAgentChatSessionToRunnerEffect,
  enqueueRunnerCommandEffect,
  ensureRunnerExpirySweeperStarted,
  expireRunnerCommandsForSessionEffect,
  listWatchedRunnersEffect,
  resetRunnerChannelTimersForTests,
  sweepExpiredRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import {
  enforceManagedRateLimitAsync,
  enforceManagedRateLimitEffect,
  type ManagedRateLimitRoute,
} from "@/lib/managed/rate-limit";
import { MOCK_MANAGED_SESSION } from "@/lib/managed/session";
import {
  createWebhookRateLimiter,
  enforceWebhookRateLimitAsync,
} from "../../../src/http/webhooks/webhook-rate-limit";

export type OpsWorkerCall =
  | { readonly op: "ping" }
  | {
      readonly op: "provisionOrg";
      readonly orgId: string;
      readonly adminUserId: string;
      readonly adminEmail: string;
      readonly memberUserId: string;
      readonly memberEmail: string;
    }
  | {
      readonly op: "startImpersonation";
      readonly orgId: string;
      readonly actorUserId: string;
      readonly actorEmail: string;
      readonly actorRole: string;
      readonly targetUserId: string;
      readonly targetEmail: string;
      readonly targetDisplayName: string;
      readonly reason: string;
    }
  | { readonly op: "getActiveImpersonation"; readonly actorUserId: string; readonly orgId: string }
  | {
      readonly op: "stopImpersonation";
      readonly actorUserId: string;
      readonly actorEmail: string;
      readonly orgId: string;
    }
  | { readonly op: "listSupportAuditRuntime"; readonly orgId: string }
  | { readonly op: "listDurableImpersonationAudit"; readonly orgId: string }
  | { readonly op: "verifyAuditChain"; readonly orgId: string }
  | { readonly op: "pruneExpiredRateLimits"; readonly nowMs: number }
  | {
      readonly op: "pollIdleRunnersBatch";
      readonly orgId: string;
      readonly runnerIds: readonly string[];
    }
  | {
      readonly op: "enforceConsoleRateLimit";
      readonly route: ManagedRateLimitRoute;
      readonly userId?: string;
      readonly ip?: string;
      readonly ipSource?: string;
      readonly userPerMin?: number;
      readonly ipPerMin?: number;
      readonly maxBuckets?: number;
      readonly nowMs?: number;
    }
  | {
      readonly op: "enforceConsoleRateLimitEffect";
      readonly route: ManagedRateLimitRoute;
      readonly userId?: string;
      readonly ip?: string;
      readonly ipSource?: string;
      readonly userPerMin?: number;
      readonly ipPerMin?: number;
      readonly nowMs?: number;
    }
  | {
      readonly op: "enforceWebhookRateLimit";
      readonly ip: string;
      readonly limitPerMin?: number;
      readonly maxBuckets?: number;
      readonly nowMs?: number;
    }
  | {
      readonly op: "invokeWebhookRateLimiterMiddleware";
      readonly ip: string;
      readonly limitPerMin?: number;
    }
  | { readonly op: "issuePairingCode"; readonly orgId: string; readonly ownerUserId: string }
  | {
      readonly op: "consumePairingCode";
      readonly code: string;
      readonly label: string;
      readonly platform: "darwin" | "linux";
      readonly runnerVersion: string;
    }
  | {
      readonly op: "createChatSession";
      readonly orgId: string;
      readonly sessionId: string;
      readonly title: string;
      readonly createdByUserId: string;
    }
  | { readonly op: "getChatSession"; readonly orgId: string; readonly sessionId: string }
  | {
      readonly op: "bindSessionToRunner";
      readonly orgId: string;
      readonly sessionId: string;
      readonly runnerId: string;
    }
  | {
      readonly op: "enqueueRunnerCommand";
      readonly orgId: string;
      readonly runnerId: string;
      readonly envelope: ConsoleToRunnerEnvelope;
      readonly nowIso?: string;
      readonly ttlMs?: number;
      readonly persist?: boolean;
    }
  | {
      readonly op: "ackAndListRunnerCommands";
      readonly orgId: string;
      readonly runnerId: string;
      readonly ack: number | null;
      readonly nowIso?: string;
    }
  | {
      readonly op: "expireRunnerCommandsForSession";
      readonly orgId: string;
      readonly sessionId: string;
      readonly nowIso?: string;
    }
  | {
      readonly op: "sweepExpiredRunnerCommands";
      readonly orgId?: string;
      readonly nowIso?: string;
    }
  | { readonly op: "listWatchedRunners"; readonly orgId?: string }
  | { readonly op: "startRunnerExpirySweeper"; readonly intervalMs?: number }
  | { readonly op: "shutdown" };

export type OpsWorkerRpcRequest = {
  readonly id: number;
  readonly call: OpsWorkerCall;
};

export type OpsWorkerRpcResponse =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string; readonly status?: number };

function buildRateLimitEnv(
  base: NodeJS.ProcessEnv,
  route: ManagedRateLimitRoute,
  opts: {
    readonly ipSource?: string;
    readonly userPerMin?: number;
    readonly ipPerMin?: number;
    readonly maxBuckets?: number;
  }
): NodeJS.ProcessEnv {
  const key = route.replace(/-/g, "_").toUpperCase();
  return {
    ...base,
    ...(opts.ipSource !== undefined ? { CLAWQL_CLIENT_IP_SOURCE: opts.ipSource } : {}),
    ...(opts.userPerMin !== undefined
      ? { [`CLAWQL_CONSOLE_RATE_LIMIT_${key}_PER_MIN`]: String(opts.userPerMin) }
      : {}),
    ...(opts.ipPerMin !== undefined
      ? { [`CLAWQL_CONSOLE_RATE_LIMIT_${key}_IP_PER_MIN`]: String(opts.ipPerMin) }
      : {}),
    ...(opts.maxBuckets !== undefined
      ? { CLAWQL_CONSOLE_RATE_LIMIT_MAX_BUCKETS: String(opts.maxBuckets) }
      : {}),
  };
}

function makeMockExpressReq(ip: string): ExpressRequest {
  return {
    ip,
    headers: {},
    socket: { remoteAddress: ip },
    app: { get: () => false },
  } as unknown as ExpressRequest;
}

function makeMockExpressRes(): {
  res: ExpressResponse;
  getStatus: () => number;
  getBody: () => unknown;
} {
  let statusCode = 200;
  let body: unknown;
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    header(name: string, value: string) {
      headers[name.toLowerCase()] = String(value);
      return res;
    },
  } as unknown as ExpressResponse;
  return { res, getStatus: () => statusCode, getBody: () => body };
}

let cachedLimiterKey = "";
let cachedLimiter: ReturnType<typeof createWebhookRateLimiter> | null = null;

async function handleCall(call: OpsWorkerCall): Promise<unknown> {
  const env = process.env;
  switch (call.op) {
    case "ping":
      return {
        pid: process.pid,
        home: env.CLAWQL_HOME ?? "",
        homeKey: resolveStateNamespace(env),
      };

    case "provisionOrg": {
      const createdOrg = await createOrg(
        {
          orgId: call.orgId,
          billingAdminTenantId: call.adminUserId,
          billingAdminEmail: call.adminEmail,
          planId: "internal",
        },
        env
      );
      await Effect.runPromise(
        addOrgMemberEffect(
          {
            orgId: call.orgId,
            actorTenantId: call.adminUserId,
            memberTenantId: call.memberUserId,
            email: call.memberEmail,
            allocationRoleId: "employee",
            orgRole: "member",
            bypassSeatCheck: true,
          },
          env
        )
      );
      return { ok: true, poolTenantId: createdOrg.poolTenantId };
    }

    case "startImpersonation":
      return Effect.runPromise(
        startImpersonationEffect({
          actor: {
            ...MOCK_MANAGED_SESSION,
            orgId: call.orgId,
            userId: call.actorUserId,
            email: call.actorEmail,
            role: call.actorRole,
          },
          targetUserId: call.targetUserId,
          targetEmail: call.targetEmail,
          targetDisplayName: call.targetDisplayName,
          reason: call.reason,
          env: { ...env, CLAWQL_MANAGED_TENANT_ID: call.actorUserId },
        })
      );

    case "getActiveImpersonation":
      return Effect.runPromise(
        getActiveImpersonationEffect(call.actorUserId, { orgId: call.orgId, env })
      );

    case "stopImpersonation":
      return Effect.runPromise(
        stopImpersonationEffect({
          actorUserId: call.actorUserId,
          actorEmail: call.actorEmail,
          orgId: call.orgId,
          env,
        })
      );

    case "listSupportAuditRuntime":
      return Effect.runPromise(listSupportAuditRuntimeEffect(call.orgId, env));

    case "listDurableImpersonationAudit":
      return Effect.runPromise(listDurableImpersonationAuditEffect({ orgId: call.orgId, env }));

    case "verifyAuditChain":
      return Effect.runPromise(verifyManagedAuditChainEffect({ orgId: call.orgId, env }));

    case "pruneExpiredRateLimits":
      return pruneExpiredPostgresRateLimits({ nowMs: call.nowMs, env });

    case "pollIdleRunnersBatch": {
      const results = await Promise.all(
        call.runnerIds.map((runnerId) =>
          Effect.runPromise(
            acknowledgeAndListRunnerCommandsEffect({
              orgId: call.orgId,
              runnerId,
              ack: null,
              env,
            })
          )
        )
      );
      return { polled: results.length, totalCommands: results.reduce((sum, r) => sum + r.length, 0) };
    }

    case "enforceConsoleRateLimit": {
      const rlEnv = buildRateLimitEnv(env, call.route, call);
      const headers: Record<string, string> = {};
      if (call.ip) headers["cf-connecting-ip"] = call.ip;
      const req = new Request(`http://127.0.0.1/api/managed/${call.route}`, {
        method: "POST",
        headers,
      });
      const res = await enforceManagedRateLimitAsync({
        req,
        route: call.route,
        userId: call.userId,
        nowMs: call.nowMs,
        env: rlEnv,
      });
      if (!res) return { allowed: true, status: 200 };
      const body = (await res.json()) as { retryAfterSec?: number; code?: string };
      return {
        allowed: false,
        status: res.status,
        code: body.code,
        retryAfterSec: body.retryAfterSec,
      };
    }

    case "enforceConsoleRateLimitEffect": {
      const rlEnv = buildRateLimitEnv(env, call.route, call);
      const headers: Record<string, string> = {};
      if (call.ip) headers["cf-connecting-ip"] = call.ip;
      const req = new Request(`http://127.0.0.1/api/managed/${call.route}`, {
        method: "POST",
        headers,
      });
      const exit = await Effect.runPromiseExit(
        enforceManagedRateLimitEffect({
          req,
          route: call.route,
          userId: call.userId,
          nowMs: call.nowMs,
          env: rlEnv,
        })
      );
      return exit._tag === "Success" ? { allowed: true } : { allowed: false };
    }

    case "enforceWebhookRateLimit": {
      const whEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(call.limitPerMin !== undefined
          ? { CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: String(call.limitPerMin) }
          : {}),
        ...(call.maxBuckets !== undefined
          ? { CLAWQL_WEBHOOK_RATE_LIMIT_MAX_BUCKETS: String(call.maxBuckets) }
          : {}),
      };
      const req = makeMockExpressReq(call.ip);
      const mock = makeMockExpressRes();
      const allowed = await enforceWebhookRateLimitAsync(req, mock.res, {
        nowMs: call.nowMs,
        env: whEnv,
      });
      return {
        allowed,
        statusCode: mock.getStatus(),
        body: mock.getBody(),
      };
    }

    case "invokeWebhookRateLimiterMiddleware": {
      const whEnv: NodeJS.ProcessEnv = {
        ...env,
        ...(call.limitPerMin !== undefined
          ? { CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN: String(call.limitPerMin) }
          : {}),
      };
      const key = `${call.limitPerMin ?? "default"}`;
      if (!cachedLimiter || cachedLimiterKey !== key) {
        cachedLimiter = createWebhookRateLimiter(whEnv);
        cachedLimiterKey = key;
      }
      const req = makeMockExpressReq(call.ip);
      const mock = makeMockExpressRes();
      let nextCalled = false;
      await new Promise<void>((resolve, reject) => {
        void Promise.resolve(
          cachedLimiter!(req, mock.res, (err?: unknown) => {
            if (err) {
              reject(err);
              return;
            }
            nextCalled = true;
            resolve();
          })
        )
          .then(() => {
            if (!nextCalled && mock.getStatus() === 429) resolve();
          })
          .catch(reject);
      });
      return {
        allowed: nextCalled,
        statusCode: mock.getStatus(),
        body: mock.getBody(),
      };
    }

    case "issuePairingCode":
      return Effect.runPromise(
        issuePairingCodeEffect({ orgId: call.orgId, ownerUserId: call.ownerUserId, env })
      );

    case "consumePairingCode":
      return Effect.runPromise(
        consumePairingCodeEffect({
          code: call.code,
          label: call.label,
          platform: call.platform,
          runnerVersion: call.runnerVersion,
          env,
        })
      );

    case "createChatSession": {
      const base: AgentChatSession = {
        ...createAgentChatSession({
          title: call.title,
          codingAgent: "Cursor",
          providerId: "anthropic",
          providerLabel: "Anthropic",
          modelId: "claude-sonnet-4-5",
          createdByUserId: call.createdByUserId,
        }),
        id: call.sessionId,
      };
      return Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: call.orgId,
          env,
          mutate: (sessions) => ({
            sessions: [...sessions, base],
            result: base,
          }),
        })
      );
    }

    case "getChatSession":
      return Effect.runPromise(
        getAgentChatSessionEffect({ id: call.sessionId, orgId: call.orgId, env })
      );

    case "bindSessionToRunner":
      return Effect.runPromise(
        bindAgentChatSessionToRunnerEffect({
          orgId: call.orgId,
          sessionId: call.sessionId,
          runnerId: call.runnerId,
          env,
        })
      );

    case "enqueueRunnerCommand": {
      const cmdEnv: NodeJS.ProcessEnv =
        call.ttlMs !== undefined
          ? { ...env, CLAWQL_RUNNER_COMMAND_TTL_MS: String(call.ttlMs) }
          : env;
      return Effect.runPromise(
        enqueueRunnerCommandEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          envelope: call.envelope,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          persist: call.persist,
          env: cmdEnv,
        })
      );
    }

    case "ackAndListRunnerCommands":
      return Effect.runPromise(
        acknowledgeAndListRunnerCommandsEffect({
          orgId: call.orgId,
          runnerId: call.runnerId,
          ack: call.ack,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );

    case "expireRunnerCommandsForSession": {
      const session = await Effect.runPromise(
        getAgentChatSessionEffect({ id: call.sessionId, orgId: call.orgId, env })
      );
      if (!session) throw new Error(`Session not found: ${call.sessionId}`);
      return Effect.runPromise(
        expireRunnerCommandsForSessionEffect({
          orgId: call.orgId,
          session,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );
    }

    case "sweepExpiredRunnerCommands":
      return Effect.runPromise(
        sweepExpiredRunnerCommandsEffect({
          orgId: call.orgId,
          now: call.nowIso ? new Date(call.nowIso) : undefined,
          env,
        })
      );

    case "listWatchedRunners":
      return Effect.runPromise(listWatchedRunnersEffect({ orgId: call.orgId, env }));

    case "startRunnerExpirySweeper": {
      const sweepEnv: NodeJS.ProcessEnv =
        call.intervalMs !== undefined
          ? { ...env, CLAWQL_RUNNER_EXPIRE_INTERVAL_MS: String(call.intervalMs) }
          : env;
      resetRunnerChannelTimersForTests();
      ensureRunnerExpirySweeperStarted(sweepEnv);
      return { ok: true };
    }

    case "shutdown":
      resetRunnerChannelTimersForTests();
      await resetStatePostgresPoolForTests();
      return { ok: true };
  }
}

function sendIpc(payload: unknown): void {
  if (typeof process.send === "function") {
    process.send(payload);
  }
}

export function startTwoServerOpsWorker(options?: {
  readonly onShutdown?: () => Promise<void>;
}): void {
  const keepAlive = setInterval(() => undefined, 60_000);

  process.on("message", (raw: unknown) => {
    const req = raw as OpsWorkerRpcRequest | null;
    if (!req || typeof req.id !== "number" || !req.call) return;
    void handleCall(req.call)
      .then(async (value) => {
        if (req.call.op === "shutdown") {
          clearInterval(keepAlive);
          await options?.onShutdown?.();
        }
        const res: OpsWorkerRpcResponse = { id: req.id, ok: true, value };
        sendIpc(res);
        if (req.call.op === "shutdown") {
          setTimeout(() => process.exit(0), 10);
        }
      })
      .catch((cause: unknown) => {
        const message =
          (cause instanceof Error && cause.message ? cause.message : "") ||
          (cause && typeof cause === "object" && "message" in cause
            ? String((cause as { message?: unknown }).message)
            : String(cause));
        const res: OpsWorkerRpcResponse = { id: req.id, ok: false, error: message };
        sendIpc(res);
      });
  });

  sendIpc({
    ready: true,
    pid: process.pid,
    home: process.env.CLAWQL_HOME ?? "",
  });
}
