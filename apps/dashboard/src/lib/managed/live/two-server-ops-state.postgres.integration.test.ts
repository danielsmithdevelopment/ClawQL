/**
 * Two-server Postgres ops-state integration tests (T31 #1c, #1d, #1e).
 *
 * Boots TWO isolated Node server processes (`serverA` and `serverB`) with
 * completely separate disk directories (`homeA` and `homeB`, never sharing any
 * filesystem path) backed by ONE shared Postgres `clawql_state` database:
 *
 * - (c) Support impersonation sessions & audit entries across Server A and Server B
 * - (d) Shared console & webhook rate limits across Server A and Server B
 * - (e) Offline-runner command expiry when Server A enqueues and dies before TTL
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  acquireStatePostgresTestLock,
  queryStateAsRoleForTests,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";
import type {
  DurableImpersonationAuditRecord,
  ManagedAuditRuntimeEntry,
  StopImpersonationResult,
  SupportImpersonation,
} from "@/lib/managed/live/impersonation";
import { RUNNER_NO_RESPONSE, type WatchedRunnerDeadline } from "@/lib/managed/live/runner-channel";
import { listDiskFilesRecursive } from "../../../../test-utils/two-server-harness";
import type {
  OpsWorkerCall,
  OpsWorkerRpcRequest,
  OpsWorkerRpcResponse,
} from "../../../../test-utils/two-server-ops-worker";

const here = dirname(fileURLToPath(import.meta.url));
const dashboardRoot = join(here, "../../../..");
const workerBootScript = join(dashboardRoot, "test-utils/two-server-ops-worker-boot.mjs");

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

type OpsServerNode = {
  readonly name: string;
  readonly home: string;
  readonly pid: number;
  readonly call: <T = unknown>(call: OpsWorkerCall) => Promise<T>;
  readonly close: () => Promise<void>;
  readonly killHard: () => Promise<void>;
};

type OpsCluster = {
  readonly serverA: OpsServerNode;
  readonly serverB: OpsServerNode;
  readonly homeA: string;
  readonly homeB: string;
  readonly clusterKey: string;
  readonly close: () => Promise<void>;
};

function spawnOpsNode(input: {
  readonly name: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<OpsServerNode> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [workerBootScript], {
      cwd: dashboardRoot,
      env: {
        ...input.env,
        CLAWQL_HOME: input.home,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let stderr = "";
    let nextId = 1;
    let ready = false;
    const inflight = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >();

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const failAll = (reason: string) => {
      for (const pending of inflight.values()) {
        pending.reject(new Error(reason));
      }
      inflight.clear();
    };

    child.on("error", (err) => {
      if (!ready) reject(err);
      failAll(`${input.name} process error: ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      const detail = `${input.name} exited (code=${String(code)}, signal=${String(signal)}): ${stderr}`;
      if (!ready) reject(new Error(detail));
      failAll(detail);
    });

    const call = <T = unknown>(rpc: OpsWorkerCall): Promise<T> =>
      new Promise<T>((res, rej) => {
        if (!child.connected) {
          rej(new Error(`${input.name} IPC channel closed`));
          return;
        }
        const id = nextId++;
        inflight.set(id, { resolve: (v) => res(v as T), reject: rej });
        const req: OpsWorkerRpcRequest = { id, call: rpc };
        child.send(req);
      });

    const close = async (): Promise<void> => {
      if (child.exitCode !== null || child.killed) return;
      try {
        await Promise.race([call({ op: "shutdown" }), new Promise((r) => setTimeout(r, 2_000))]);
      } catch {
        // Ignore shutdown RPC error and force kill below.
      }
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    };

    const killHard = async (): Promise<void> => {
      if (child.exitCode !== null) return;
      await new Promise<void>((res) => {
        child.once("exit", () => res());
        child.kill("SIGKILL");
      });
    };

    child.on("message", (raw: unknown) => {
      const msg = raw as { readonly ready?: boolean; readonly pid?: number } | OpsWorkerRpcResponse;
      if (!msg || typeof msg !== "object") return;
      if ("ready" in msg && msg.ready === true && !ready) {
        ready = true;
        resolve({
          name: input.name,
          home: input.home,
          pid: msg.pid ?? child.pid ?? 0,
          call,
          close,
          killHard,
        });
        return;
      }
      if ("id" in msg && typeof msg.id === "number") {
        const pending = inflight.get(msg.id);
        if (!pending) return;
        inflight.delete(msg.id);
        if (msg.ok) pending.resolve(msg.value);
        else pending.reject(new Error(msg.error));
      }
    });
  });
}

async function createOpsCluster(input: {
  readonly dbUrl: string;
  readonly systemDbUrl: string;
  readonly adminDbUrl: string;
}): Promise<OpsCluster> {
  const homeA = await mkdtemp(join(tmpdir(), "clawql-ops-srv-a-"));
  const homeB = await mkdtemp(join(tmpdir(), "clawql-ops-srv-b-"));
  const clusterKey = `ops-cluster-${randomBytes(6).toString("hex")}`;
  const encryptionKey = randomBytes(32).toString("hex");

  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_STATE_DATABASE_URL: input.dbUrl,
    CLAWQL_STATE_SYSTEM_DATABASE_URL: input.systemDbUrl,
    CLAWQL_STATE_DATABASE_ADMIN_URL: input.adminDbUrl,
    CLAWQL_STATE_HOME: clusterKey,
    CLAWQL_CONNECTION_SECRETS_KEY: encryptionKey,
    CLAWQL_DEV_AUDIT_KEY: encryptionKey,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
  };

  const [serverA, serverB] = await Promise.all([
    spawnOpsNode({ name: "serverA", home: homeA, env: sharedEnv }),
    spawnOpsNode({ name: "serverB", home: homeB, env: sharedEnv }),
  ]);

  return {
    serverA,
    serverB,
    homeA,
    homeB,
    clusterKey,
    close: async () => {
      await Promise.all([serverA.close(), serverB.close()]);
      await Promise.all([
        rm(homeA, { recursive: true, force: true }),
        rm(homeB, { recursive: true, force: true }),
      ]);
    },
  };
}

describe.skipIf(!dbUrl)(
  "T31 two-server Postgres ops state (#1c impersonation, #1d rate limits, #1e runner expiry)",
  () => {
    const saved: Record<string, string | undefined> = {};

    beforeAll(async () => {
      for (const key of [
        "CLAWQL_STATE_DATABASE_URL",
        "CLAWQL_STATE_SYSTEM_DATABASE_URL",
        "CLAWQL_STATE_DATABASE_ADMIN_URL",
      ]) {
        saved[key] = process.env[key];
      }
      process.env.CLAWQL_STATE_DATABASE_URL = dbUrl!;
      process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL =
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl;
      process.env.CLAWQL_STATE_DATABASE_ADMIN_URL =
        process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl;
      await acquireStatePostgresTestLock();
    }, 90_000);

    afterAll(async () => {
      await resetStatePostgresPoolForTests();
      await releaseStatePostgresTestLock();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    async function withCluster<T>(fn: (cluster: OpsCluster) => Promise<T>): Promise<T> {
      await resetStatePostgresPoolForTests();
      await truncateStateTableForTests();
      const cluster = await createOpsCluster({
        dbUrl: dbUrl!,
        systemDbUrl: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl,
        adminDbUrl: process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl,
      });
      try {
        const [pingA, pingB] = await Promise.all([
          cluster.serverA.call<{ pid: number; home: string; homeKey: string }>({ op: "ping" }),
          cluster.serverB.call<{ pid: number; home: string; homeKey: string }>({ op: "ping" }),
        ]);
        expect(pingA.pid).not.toBe(pingB.pid);
        expect(pingA.home).not.toBe(pingB.home);
        expect(pingA.homeKey).toBe(cluster.clusterKey);
        expect(pingB.homeKey).toBe(cluster.clusterKey);
        return await fn(cluster);
      } finally {
        await cluster.close();
        await resetStatePostgresPoolForTests();
      }
    }

    it("(c) support impersonation sessions and audit entries work consistently across Server A and Server B with zero disk files", async () => {
      await withCluster(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
        const orgId = "org_ops_imp_a";
        const otherOrgId = "org_ops_imp_b";

        await serverA.call({
          op: "provisionOrg",
          orgId,
          adminUserId: "admin-imp",
          adminEmail: "admin@imp.test",
          memberUserId: "member-imp",
          memberEmail: "member@imp.test",
        });

        // Start impersonation on Server A.
        const started = await serverA.call<SupportImpersonation>({
          op: "startImpersonation",
          orgId,
          actorUserId: "admin-imp",
          actorEmail: "admin@imp.test",
          actorRole: "Org admin",
          targetUserId: "member_member-imp",
          targetEmail: "member@imp.test",
          targetDisplayName: "Member User",
          reason: "Investigating ticket T-9901 across console replicas",
        });
        expect(started.actorUserId).toBe("admin-imp");
        expect(started.targetUserId).toBe("member_member-imp");

        // Server B sees the active impersonation session and both runtime + durable START audit entries.
        const activeOnB = await serverB.call<SupportImpersonation | null>({
          op: "getActiveImpersonation",
          actorUserId: "admin-imp",
          orgId,
        });
        expect(activeOnB?.id).toBe(started.id);
        expect(activeOnB?.targetEmail).toBe("member@imp.test");

        const runtimeAuditOnB = await serverB.call<ManagedAuditRuntimeEntry[]>({
          op: "listSupportAuditRuntime",
          orgId,
        });
        expect(runtimeAuditOnB.length).toBeGreaterThanOrEqual(1);
        expect(runtimeAuditOnB[0]?.action).toContain("support.impersonation.start");
        expect(runtimeAuditOnB[0]?.orgId).toBe(orgId);

        // Tenant isolation: another org sees zero runtime audit entries and no active session.
        expect(
          await serverB.call<ManagedAuditRuntimeEntry[]>({
            op: "listSupportAuditRuntime",
            orgId: otherOrgId,
          })
        ).toEqual([]);
        expect(
          await serverB.call<SupportImpersonation | null>({
            op: "getActiveImpersonation",
            actorUserId: "admin-imp",
            orgId: otherOrgId,
          })
        ).toBeNull();

        // Stop impersonation on Server B.
        const stoppedOnB = await serverB.call<StopImpersonationResult | null>({
          op: "stopImpersonation",
          actorUserId: "admin-imp",
          actorEmail: "admin@imp.test",
          orgId,
        });
        expect(stoppedOnB?.ended.id).toBe(started.id);
        expect(stoppedOnB?.ended.endedAt).toBeTruthy();
        expect(stoppedOnB?.auditWritten).toBe(true);

        // Server A immediately sees impersonation ended and both START + STOP audit entries.
        expect(
          await serverA.call<SupportImpersonation | null>({
            op: "getActiveImpersonation",
            actorUserId: "admin-imp",
            orgId,
          })
        ).toBeNull();

        const runtimeAuditOnA = await serverA.call<ManagedAuditRuntimeEntry[]>({
          op: "listSupportAuditRuntime",
          orgId,
        });
        expect(runtimeAuditOnA.map((e) => e.action)).toEqual([
          "support.impersonation.stop",
          "support.impersonation.start",
        ]);
        for (const entry of runtimeAuditOnA) {
          expect(entry.action).not.toContain("member@imp.test");
          expect(entry.outcome).toContain("member@imp.test");
        }

        const durableAuditOnA = await serverA.call<DurableImpersonationAuditRecord[]>({
          op: "listDurableImpersonationAudit",
          orgId,
        });
        expect(durableAuditOnA.map((e) => e.action)).toEqual([
          "support.impersonation.start",
          "support.impersonation.stop",
        ]);
        for (const entry of durableAuditOnA) {
          expect(String(entry.action ?? "")).not.toContain("member@imp.test");
          expect(String(entry.outcome ?? "")).toContain("member@imp.test");
        }
        expect(durableAuditOnA[0]?.seq).toBe(1);
        expect(durableAuditOnA[1]?.seq).toBe(2);
        expect(durableAuditOnA[1]?.prev_hash).toBe(durableAuditOnA[0]?.hash);

        // Verify clawql_audit_chain hash-chain integrity from both replicas.
        const [chainOnA, chainOnB] = await Promise.all([
          serverA.call<{ status: string; entries: number }>({ op: "verifyAuditChain", orgId }),
          serverB.call<{ status: string; entries: number }>({ op: "verifyAuditChain", orgId }),
        ]);
        expect(chainOnA).toMatchObject({ status: "verified", entries: 2 });
        expect(chainOnB).toMatchObject({ status: "verified", entries: 2 });

        // Verify append-only immutability on clawql_audit_chain and absence of editable JSON audit row.
        await expect(
          queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "DELETE FROM clawql_audit_chain WHERE org_id = $1",
            params: [orgId],
          })
        ).rejects.toMatchObject({ reason: expect.stringMatching(/permission denied/i) });
        const legacyAuditRow = await queryStateAsRoleForTests({
          role: "tenant",
          orgId,
          sql: "SELECT path FROM clawql_state WHERE home = $1 AND path = $2",
          params: [clusterKey, `orgs/${orgId}/Dashboard/support-impersonation-audit.json`],
        });
        expect(legacyAuditRow.rows).toEqual([]);

        // Zero files written to either replica's local disk.
        expect(await listDiskFilesRecursive(homeA)).toEqual([]);
        expect(await listDiskFilesRecursive(homeB)).toEqual([]);
      });
    }, 45_000);

    it("(d) console and webhook rate limits enforce ONE shared quota across alternating Server A and Server B requests", async () => {
      await withCluster(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
        const t0 = 1_750_000_000_000;

        // Console per-user quota = 3: 2 on Server A + 1 on Server B succeed, 4th on either server returns 429.
        const r1 = await serverA.call<{ allowed: boolean; status: number }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0,
        });
        const r2 = await serverA.call<{ allowed: boolean; status: number }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0,
        });
        const r3 = await serverB.call<{ allowed: boolean; status: number }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0,
        });
        expect(r1.allowed).toBe(true);
        expect(r2.allowed).toBe(true);
        expect(r3.allowed).toBe(true);

        const r4OnA = await serverA.call<{ allowed: boolean; status: number; code?: string }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0,
        });
        const r5OnB = await serverB.call<{ allowed: boolean; status: number; code?: string }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0,
        });
        expect(r4OnA).toMatchObject({ allowed: false, status: 429, code: "rate_limited" });
        expect(r5OnB).toMatchObject({ allowed: false, status: 429, code: "rate_limited" });

        // Console per-IP quota = 3 via Effect API across Server A and Server B.
        const ipOpts = {
          op: "enforceConsoleRateLimitEffect" as const,
          route: "audit-verify" as const,
          ip: "198.51.100.42",
          ipSource: "cloudflare",
          userPerMin: 100,
          ipPerMin: 3,
          nowMs: t0,
        };
        expect((await serverA.call<{ allowed: boolean }>(ipOpts)).allowed).toBe(true);
        expect((await serverB.call<{ allowed: boolean }>(ipOpts)).allowed).toBe(true);
        expect((await serverA.call<{ allowed: boolean }>(ipOpts)).allowed).toBe(true);
        expect((await serverB.call<{ allowed: boolean }>(ipOpts)).allowed).toBe(false);

        // After window refills (t0 + 60_000), request succeeds again on Server B.
        const refilledOnB = await serverB.call<{ allowed: boolean; status: number }>({
          op: "enforceConsoleRateLimit",
          route: "org-export",
          userId: "user-shared-quota",
          userPerMin: 3,
          ipPerMin: 100,
          nowMs: t0 + 60_000,
        });
        expect(refilledOnB.allowed).toBe(true);

        // Webhook async rate limit = 3: 2 on Server A + 1 on Server B succeed, 4th on either server is 429.
        const whOpts = {
          op: "enforceWebhookRateLimit" as const,
          ip: "203.0.113.55",
          limitPerMin: 3,
          nowMs: t0,
        };
        expect((await serverA.call<{ allowed: boolean }>(whOpts)).allowed).toBe(true);
        expect((await serverA.call<{ allowed: boolean }>(whOpts)).allowed).toBe(true);
        expect((await serverB.call<{ allowed: boolean }>(whOpts)).allowed).toBe(true);
        expect(
          await serverB.call<{ allowed: boolean; statusCode: number; body?: unknown }>(whOpts)
        ).toEqual({
          allowed: false,
          statusCode: 429,
          body: { ok: false, error: "rate limit exceeded" },
        });
        expect(
          await serverA.call<{ allowed: boolean; statusCode: number; body?: unknown }>(whOpts)
        ).toEqual({
          allowed: false,
          statusCode: 429,
          body: { ok: false, error: "rate limit exceeded" },
        });

        // After webhook window resets, request succeeds again.
        expect(
          (
            await serverB.call<{ allowed: boolean }>({
              ...whOpts,
              nowMs: t0 + 60_001,
            })
          ).allowed
        ).toBe(true);

        // Express webhook middleware (`createWebhookRateLimiter`) also shares ONE quota across replicas.
        const mwOpts = {
          op: "invokeWebhookRateLimiterMiddleware" as const,
          ip: "203.0.113.99",
          limitPerMin: 3,
        };
        expect((await serverA.call<{ allowed: boolean }>(mwOpts)).allowed).toBe(true);
        expect((await serverA.call<{ allowed: boolean }>(mwOpts)).allowed).toBe(true);
        expect((await serverB.call<{ allowed: boolean }>(mwOpts)).allowed).toBe(true);
        expect(
          await serverB.call<{ allowed: boolean; statusCode: number; body?: unknown }>(mwOpts)
        ).toEqual({
          allowed: false,
          statusCode: 429,
          body: { ok: false, error: "rate limit exceeded" },
        });

        // Atomic per-key rows live in clawql_rate_limits (not shared JSON blobs in clawql_state),
        // and expired rows are pruned cleanly via pruneExpiredPostgresRateLimits.
        for (let i = 0; i < 6; i += 1) {
          await serverA.call({
            op: "enforceConsoleRateLimit",
            route: "team-invite",
            userId: `prune-user-${i}`,
            userPerMin: 10,
            ipPerMin: 10,
            nowMs: t0 + i * 100,
          });
          await serverB.call({
            op: "enforceWebhookRateLimit",
            ip: `203.0.113.${200 + i}`,
            limitPerMin: 10,
            nowMs: t0 + i * 100,
          });
        }
        const [rlRowsBeforePrune, legacyJsonRows] = await Promise.all([
          queryStateAsRoleForTests({
            role: "system",
            sql: "SELECT scope, bucket_key, count FROM clawql_rate_limits WHERE home = $1",
            params: [clusterKey],
          }),
          queryStateAsRoleForTests({
            role: "system",
            sql: "SELECT path FROM clawql_state WHERE home = $1 AND (path LIKE 'Dashboard/rate-limit/%' OR path = 'Web/webhook-rate-limit.json')",
            params: [clusterKey],
          }),
        ]);
        expect(rlRowsBeforePrune.rows.length).toBeGreaterThanOrEqual(12);
        // Console and webhook rows: no IP address or user id is stored in readable form.
        const scopes = rlRowsBeforePrune.rows.map((r) => String(r.scope));
        expect(scopes).toContain("webhook");
        expect(scopes.some((scope) => scope.startsWith("console:"))).toBe(true);
        for (const row of rlRowsBeforePrune.rows) {
          expect(String(row.bucket_key)).toMatch(/^hmac_v1:[0-9a-f]{64}$/);
        }
        expect(legacyJsonRows.rows).toEqual([]);

        const prunedCount = await serverA.call<number>({
          op: "pruneExpiredRateLimits",
          nowMs: t0 + 180_000,
        });
        expect(prunedCount).toBeGreaterThanOrEqual(12);

        // Zero local disk files written on either server.
        expect(await listDiskFilesRecursive(homeA)).toEqual([]);
        expect(await listDiskFilesRecursive(homeB)).toEqual([]);
      });
    }, 45_000);

    it("(e) offline-runner command expiry works on Server B after Server A enqueues and dies (sweep, session read, and poll)", async () => {
      await withCluster(async ({ serverA, serverB, homeA, homeB }) => {
        const orgId = "org_ops_runner_exp";

        await serverA.call({
          op: "provisionOrg",
          orgId,
          adminUserId: "admin-rnr",
          adminEmail: "admin@rnr.test",
          memberUserId: "user-rnr",
          memberEmail: "user@rnr.test",
        });

        const issued = await serverA.call<{ code: string }>({
          op: "issuePairingCode",
          orgId,
          ownerUserId: "user-rnr",
        });
        const paired = await serverA.call<{ runnerId: string; token: string }>({
          op: "consumePairingCode",
          code: issued.code,
          label: "Offline Laptop",
          platform: "darwin",
          runnerVersion: "0.3.0",
        });

        // Create three sessions bound to the same runner:
        // 1. sessionSweep -> expired by Server B's periodic sweep after Server A dies
        // 2. sessionPersist -> persist: true cleanup command that MUST survive expiry
        // 3. sessionRead -> expired on Server B session read after Server A dies
        for (const [sessionId, title] of [
          ["acs_exp_sweep", "Sweep expiry thread"],
          ["acs_exp_persist", "Persistent cleanup thread"],
          ["acs_exp_read", "Session-read expiry thread"],
          ["acs_exp_poll", "Poll expiry thread"],
        ] as const) {
          await serverA.call({
            op: "createChatSession",
            orgId,
            sessionId,
            title,
            createdByUserId: "user-rnr",
          });
          await serverA.call({
            op: "bindSessionToRunner",
            orgId,
            sessionId,
            runnerId: paired.runnerId,
          });
        }

        const t0 = new Date("2026-12-26T15:00:00.000Z");

        // Server A enqueues an expirable command (TTL 1000ms) + a persistent cleanup command.
        await serverA.call({
          op: "enqueueRunnerCommand",
          orgId,
          runnerId: paired.runnerId,
          nowIso: t0.toISOString(),
          ttlMs: 1_000,
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "acs_exp_sweep",
            seq: 0,
            at: t0.toISOString(),
            event: {
              type: "permission.decide",
              permissionId: "perm_offline_1",
              outcome: "allow-once",
              argumentDigest: null,
              highTierProof: null,
            },
          },
        });
        await serverA.call({
          op: "enqueueRunnerCommand",
          orgId,
          runnerId: paired.runnerId,
          nowIso: t0.toISOString(),
          persist: true,
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "acs_exp_persist",
            seq: 0,
            at: t0.toISOString(),
            event: { type: "session.stop" },
          },
        });

        // Hard-kill Server A (SIGKILL) — its process-local watchedRunners Map and timer are completely gone!
        await serverA.killHard();

        // Server B (which NEVER enqueued anything) sees the runner in Postgres shared watch state.
        const watchedOnB = await serverB.call<WatchedRunnerDeadline[]>({
          op: "listWatchedRunners",
        });
        expect(watchedOnB.some((row) => row.runnerId === paired.runnerId)).toBe(true);

        // Before TTL elapses (t0 + 500ms): sweep on Server B does NOT expire the command.
        const earlySweep = await serverB.call<{ checked: number; expiredRunners: number }>({
          op: "sweepExpiredRunnerCommands",
          nowIso: new Date(t0.getTime() + 500).toISOString(),
        });
        expect(earlySweep.expiredRunners).toBe(0);
        const beforeSession = await serverB.call<AgentChatSession | null>({
          op: "getChatSession",
          orgId,
          sessionId: "acs_exp_sweep",
        });
        expect(beforeSession?.status).not.toBe("blocked");

        // After TTL elapses (t0 + 1500ms): Server B's periodic sweep expires the command and blocks the session.
        const dueSweep = await serverB.call<{ checked: number; expiredRunners: number }>({
          op: "sweepExpiredRunnerCommands",
          nowIso: new Date(t0.getTime() + 1_500).toISOString(),
        });
        expect(dueSweep.expiredRunners).toBe(1);

        const expiredBySweep = await serverB.call<AgentChatSession | null>({
          op: "getChatSession",
          orgId,
          sessionId: "acs_exp_sweep",
        });
        expect(expiredBySweep?.status).toBe("blocked");
        expect(expiredBySweep?.reason).toBe(RUNNER_NO_RESPONSE);

        // Persistent command survived expiry, and runner watch entry is cleared since no expirable commands remain.
        const remainingAfterSweep = await serverB.call<
          Array<{ sessionId: string; persist?: boolean }>
        >({
          op: "ackAndListRunnerCommands",
          orgId,
          runnerId: paired.runnerId,
          ack: null,
          nowIso: new Date(t0.getTime() + 1_500).toISOString(),
        });
        expect(remainingAfterSweep).toHaveLength(1);
        expect(remainingAfterSweep[0]?.sessionId).toBe("acs_exp_persist");
        expect(remainingAfterSweep[0]?.persist).toBe(true);
        expect(await serverB.call<WatchedRunnerDeadline[]>({ op: "listWatchedRunners" })).toEqual(
          []
        );

        // Also verify session-read expiry path on Server B for a fresh command after TTL.
        const t1 = new Date("2026-12-26T15:05:00.000Z");
        await serverB.call({
          op: "enqueueRunnerCommand",
          orgId,
          runnerId: paired.runnerId,
          nowIso: t1.toISOString(),
          ttlMs: 1_000,
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "acs_exp_read",
            seq: 0,
            at: t1.toISOString(),
            event: {
              type: "permission.decide",
              permissionId: "perm_offline_2",
              outcome: "allow-once",
              argumentDigest: null,
              highTierProof: null,
            },
          },
        });
        const expiredByRead = await serverB.call<AgentChatSession>({
          op: "expireRunnerCommandsForSession",
          orgId,
          sessionId: "acs_exp_read",
          nowIso: new Date(t1.getTime() + 1_500).toISOString(),
        });
        expect(expiredByRead.status).toBe("blocked");
        expect(expiredByRead.reason).toBe(RUNNER_NO_RESPONSE);

        // Also verify poll expiry path on Server B for a fresh command after TTL.
        const t2 = new Date("2026-12-26T15:10:00.000Z");
        await serverB.call({
          op: "enqueueRunnerCommand",
          orgId,
          runnerId: paired.runnerId,
          nowIso: t2.toISOString(),
          ttlMs: 1_000,
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "acs_exp_poll",
            seq: 0,
            at: t2.toISOString(),
            event: {
              type: "permission.decide",
              permissionId: "perm_offline_3",
              outcome: "allow-once",
              argumentDigest: null,
              highTierProof: null,
            },
          },
        });
        const polled = await serverB.call<Array<{ sessionId: string }>>({
          op: "ackAndListRunnerCommands",
          orgId,
          runnerId: paired.runnerId,
          ack: null,
          nowIso: new Date(t2.getTime() + 1_500).toISOString(),
        });
        expect(polled.map((c) => c.sessionId)).toEqual(["acs_exp_persist"]);
        const expiredByPoll = await serverB.call<AgentChatSession | null>({
          op: "getChatSession",
          orgId,
          sessionId: "acs_exp_poll",
        });
        expect(expiredByPoll?.status).toBe("blocked");
        expect(expiredByPoll?.reason).toBe(RUNNER_NO_RESPONSE);

        // Verify live background periodic sweeper timer on Server B automatically expires an overdue command.
        await serverB.call({
          op: "createChatSession",
          orgId,
          sessionId: "acs_exp_timer",
          title: "Live background timer expiry thread",
          createdByUserId: "user-rnr",
        });
        await serverB.call({
          op: "bindSessionToRunner",
          orgId,
          sessionId: "acs_exp_timer",
          runnerId: paired.runnerId,
        });
        await serverB.call({
          op: "enqueueRunnerCommand",
          orgId,
          runnerId: paired.runnerId,
          ttlMs: 120,
          envelope: {
            protocolVersion: 1,
            direction: "console_to_runner",
            sessionId: "acs_exp_timer",
            seq: 0,
            at: new Date().toISOString(),
            event: {
              type: "permission.decide",
              permissionId: "perm_offline_timer",
              outcome: "allow-once",
              argumentDigest: null,
              highTierProof: null,
            },
          },
        });
        await serverB.call({ op: "startRunnerExpirySweeper", intervalMs: 50 });
        let timerExpired: AgentChatSession | null = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
          await new Promise((r) => setTimeout(r, 50));
          timerExpired = await serverB.call<AgentChatSession | null>({
            op: "getChatSession",
            orgId,
            sessionId: "acs_exp_timer",
          });
          if (timerExpired?.status === "blocked") break;
        }
        expect(timerExpired?.status).toBe("blocked");
        expect(timerExpired?.reason).toBe(RUNNER_NO_RESPONSE);

        // Zero local disk files written on either server.
        expect(await listDiskFilesRecursive(homeA)).toEqual([]);
        expect(await listDiskFilesRecursive(homeB)).toEqual([]);
      });
    }, 45_000);

    it("(e-load) 200 idle runners polling every 300ms across two servers produce 0 Postgres writes/sec", async () => {
      await withCluster(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
        const orgId = "org_ops_idle_200";
        const runnerIds = Array.from(
          { length: 200 },
          (_, i) => `rnr_${i.toString(16).padStart(16, "0")}`
        );
        const halfA = runnerIds.slice(0, 100);
        const halfB = runnerIds.slice(100);

        // Snapshot Postgres clawql_state (both system and tenant rows) and clawql_rate_limits before idle polling.
        const readWriteCounters = async () => {
          const [sysSnap, tenantSnap, watchSnap, rlSnap] = await Promise.all([
            queryStateAsRoleForTests({
              role: "system",
              sql: "SELECT COUNT(*)::int AS rows, COALESCE(SUM(version), 0)::bigint AS version_sum FROM clawql_state WHERE home = $1",
              params: [clusterKey],
            }),
            queryStateAsRoleForTests({
              role: "tenant",
              orgId,
              sql: "SELECT COUNT(*)::int AS rows, COALESCE(SUM(version), 0)::bigint AS version_sum FROM clawql_state WHERE home = $1",
              params: [clusterKey],
            }),
            queryStateAsRoleForTests({
              role: "system",
              sql: "SELECT COUNT(*)::int AS watch_rows FROM clawql_state WHERE home = $1 AND path LIKE 'Dashboard/runner-channel-watch/%'",
              params: [clusterKey],
            }),
            queryStateAsRoleForTests({
              role: "system",
              sql: "SELECT COUNT(*)::int AS rl_rows FROM clawql_rate_limits WHERE home = $1",
              params: [clusterKey],
            }),
          ]);
          const sRow = sysSnap.rows[0] as { rows: number; version_sum: string };
          const tRow = tenantSnap.rows[0] as { rows: number; version_sum: string };
          const wRow = watchSnap.rows[0] as { watch_rows: number };
          const rRow = rlSnap.rows[0] as { rl_rows: number };
          return {
            rows: Number(sRow.rows) + Number(tRow.rows),
            versionSum: BigInt(sRow.version_sum) + BigInt(tRow.version_sum),
            watchRows: Number(wRow.watch_rows),
            rlRows: Number(rRow.rl_rows),
          };
        };

        const before = await readWriteCounters();
        const rounds = 6;
        const startMs = Date.now();

        for (let round = 0; round < rounds; round += 1) {
          const [resA, resB] = await Promise.all([
            serverA.call<{ polled: number; totalCommands: number }>({
              op: "pollIdleRunnersBatch",
              orgId,
              runnerIds: halfA,
            }),
            serverB.call<{ polled: number; totalCommands: number }>({
              op: "pollIdleRunnersBatch",
              orgId,
              runnerIds: halfB,
            }),
          ]);
          expect(resA).toEqual({ polled: 100, totalCommands: 0 });
          expect(resB).toEqual({ polled: 100, totalCommands: 0 });

          // Also run the periodic sweeper on both replicas during idle polling.
          await Promise.all([
            serverA.call({ op: "sweepExpiredRunnerCommands" }),
            serverB.call({ op: "sweepExpiredRunnerCommands" }),
          ]);

          if (round < rounds - 1) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }

        const elapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
        const after = await readWriteCounters();
        const deltaWrites = Number(after.versionSum - before.versionSum);
        const writesPerSec = deltaWrites / elapsedSec;

        console.log(
          `[200-idle-runners] 200 runners x ${rounds} rounds (${200 * rounds} polls) in ${elapsedSec.toFixed(2)}s -> ${deltaWrites} Postgres writes (${writesPerSec.toFixed(2)} writes/sec), watchRows=${after.watchRows}`
        );

        expect(after.watchRows).toBe(0);
        expect(after.rows).toBe(before.rows);
        expect(deltaWrites).toBe(0);
        expect(writesPerSec).toBe(0);
        expect(await listDiskFilesRecursive(homeA)).toEqual([]);
        expect(await listDiskFilesRecursive(homeB)).toEqual([]);
      });
    }, 60_000);
  }
);
