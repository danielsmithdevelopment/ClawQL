/**
 * Two-server Postgres state integration tests (T31 step 6).
 *
 * Simulates TWO real console server processes (`serverA` and `serverB`) with
 * completely separate disk directories (`homeA` and `homeB`, never sharing any
 * filesystem path) backed by ONE shared Postgres database
 * (`CLAWQL_STATE_DATABASE_URL`).
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  queryStateAsRoleForTests,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import type { DocumentDataPolicy, DocumentReleaseDecision } from "clawql-core/data-policy";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { ManagedAuditEntry } from "@/lib/managed/live/audit";
import type {
  ManagedAuditChainRecord,
  ManagedAuditChainStatus,
} from "@/lib/managed/live/audit-chain";
import type {
  AddConnectionAccountResult,
  ConnectionAccountRecord,
} from "@/lib/managed/live/connection-accounts";

import type {
  AgentChatGuestLinkPublic,
  AgentChatGuestView,
} from "@/lib/managed/live/agent-chat-guest-links";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";
import type { ManagedDocumentDataPolicyBundle } from "@/lib/managed/live/data-policy";
import type { AgentChatPartial } from "@/lib/managed/live/runner-channel-partials";
import type { ApplyRunnerEventsResult } from "@/lib/managed/live/runner-channel";
import type { RunnerRecord } from "@/lib/managed/live/runners";
import { startSupabaseStub } from "@/test-utils/d6b-wire-harness";
import {
  PROJECT_ID,
  setUpComputer,
  waitFor,
} from "../../../../test-utils/paired-computer-harness";
import {
  createTwoServerCluster,
  listDiskFilesRecursive,
  type TwoServerCluster,
} from "../../../../test-utils/two-server-harness";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";
const defaultAdminDbUrl =
  "postgres://clawql_state_admin:clawql_state_admin@127.0.0.1:5432/clawql_state";

const ALLOWLISTED_STATE_FILE_RE =
  /(?:^|\/)(?:agent-sessions(?:\/|\.json)|runners\.json|runner-channel\/|agent-chat-partials\/|agent-chat-control-results\/|agent-chat-terminals\/|agent-chat-terminal-chunks\/|agent-chat-terminal-cleanup(?:-index)?\/|data-policy\.json|agent-chat-private-threads\.json|agent-chat-guest-links\.json|org-credits\.json|credits-balances\/|credits-history\/|credits-transfers\/|org-team-invites\.json|api-keys\.json|issued-api-key-orgs\.json|audit-chain\.jsonl|secrets-generation\.json|connection-secrets\.generation)/;

function runnerEnvelope(
  sessionId: string,
  seq: number,
  event: Record<string, unknown>
): Record<string, unknown> {
  return {
    protocolVersion: 1,
    direction: "runner_to_console",
    sessionId,
    seq,
    at: new Date().toISOString(),
    event,
  };
}

describe.skipIf(!dbUrl)("T31 two-server Postgres state (separate disks, one Postgres)", () => {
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

  let sharedCluster: TwoServerCluster | null = null;

  async function clearDirContents(dir: string): Promise<void> {
    const entries = await readdir(dir);
    await Promise.all(
      entries.map((entry) => rm(join(dir, entry), { recursive: true, force: true }))
    );
  }

  afterAll(async () => {
    if (sharedCluster) {
      await sharedCluster.close();
      sharedCluster = null;
    }
    await resetStatePostgresPoolForTests();
    await releaseStatePostgresTestLock();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function withTwoServers<T>(
    fn: (cluster: TwoServerCluster) => Promise<T>,
    opts?: { readonly extraEnv?: NodeJS.ProcessEnv }
  ): Promise<T> {
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    const ephemeral = Boolean(opts?.extraEnv);
    let cluster: TwoServerCluster;
    if (ephemeral) {
      cluster = await createTwoServerCluster({
        dbUrl: dbUrl!,
        systemDbUrl: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl,
        adminDbUrl: process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl,
        extraEnv: opts?.extraEnv,
      });
    } else {
      if (!sharedCluster) {
        sharedCluster = await createTwoServerCluster({
          dbUrl: dbUrl!,
          systemDbUrl: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl,
          adminDbUrl: process.env.CLAWQL_STATE_DATABASE_ADMIN_URL ?? defaultAdminDbUrl,
        });
      } else {
        await Promise.all([
          sharedCluster.serverA.call({ op: "reset" }),
          sharedCluster.serverB.call({ op: "reset" }),
          clearDirContents(sharedCluster.homeA),
          clearDirContents(sharedCluster.homeB),
        ]);
      }
      cluster = sharedCluster;
    }
    try {
      const [pingA, pingB] = await Promise.all([
        cluster.serverA.call<{ pid: number; home: string; homeKey: string }>({ op: "ping" }),
        cluster.serverB.call<{ pid: number; home: string; homeKey: string }>({ op: "ping" }),
      ]);
      expect(pingA.pid).not.toBe(pingB.pid);
      expect(pingA.home).toBe(cluster.homeA);
      expect(pingB.home).toBe(cluster.homeB);
      expect(pingA.home).not.toBe(pingB.home);
      expect(pingA.homeKey).toBe(cluster.clusterKey);
      expect(pingB.homeKey).toBe(cluster.clusterKey);
      return await fn(cluster);
    } finally {
      if (ephemeral) {
        await cluster.close();
      }
      await resetStatePostgresPoolForTests();
    }
  }

  it("Agent Chat encrypted session created on Server A is read and mutated on Server B with zero disk fallback", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
      const orgId = "org_two_srv_chat";
      const secretArgs = '{"token":"two-server-secret-arg-value"}';
      const secretOutput = "two-server-secret-stdout-value";

      const created = await serverA.call<AgentChatSession>({
        op: "createChatSession",
        orgId,
        sessionId: "acs_two_srv_001",
        title: "Encrypted two-server thread",
        createdByUserId: "user-alice",
        initialText: "Prompt started on Server A",
        sensitiveArgsJson: secretArgs,
        sensitiveCommandOutput: secretOutput,
      });
      expect(created.id).toBe("acs_two_srv_001");

      // Server B's disk must be completely empty before and after reads/writes.
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);

      const listedOnB = await serverB.call<AgentChatSession[]>({
        op: "listChatSessions",
        orgId,
      });
      expect(listedOnB.map((row) => row.id)).toEqual(["acs_two_srv_001"]);
      expect(listedOnB[0]?.messages.map((m) => m.text)).toEqual(["Prompt started on Server A"]);
      expect(listedOnB[0]?.pendingPermission?.argumentsJson).toBe(secretArgs);
      expect(listedOnB[0]?.lastCommandResult?.output).toBe(secretOutput);

      // Mutate/append on Server B, then verify Server A sees Server B's update.
      await serverB.call<AgentChatSession>({
        op: "appendChatMessage",
        orgId,
        sessionId: "acs_two_srv_001",
        role: "assistant",
        text: "Reply persisted by Server B",
      });

      const readBackOnA = await serverA.call<AgentChatSession | null>({
        op: "getChatSession",
        orgId,
        sessionId: "acs_two_srv_001",
      });
      expect(readBackOnA?.messages.map((m) => m.text)).toEqual([
        "Prompt started on Server A",
        "Reply persisted by Server B",
      ]);
      expect(readBackOnA?.pendingPermission?.argumentsJson).toBe(secretArgs);
      expect(readBackOnA?.lastCommandResult?.output).toBe(secretOutput);

      // Verify raw Postgres row holds encrypted ciphertext, not cleartext secrets.
      const rawRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: "SELECT path, body FROM clawql_state WHERE home = $1 AND path = $2",
        params: [clusterKey, `orgs/${orgId}/Dashboard/agent-sessions/acs_two_srv_001.json`],
      });
      expect(rawRows.rows).toHaveLength(1);
      const rawText = JSON.stringify(rawRows.rows[0]);
      expect(rawText).toContain("clawql-conn-v1:");
      expect(rawText).not.toContain("two-server-secret-arg-value");
      expect(rawText).not.toContain("two-server-secret-stdout-value");

      // Neither server wrote any Agent Chat session files to disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);
    });
  }, 45_000);

  it("Runner pairing, check-in, partial streaming, and EVT-06 once-only event delivery work across Server A and Server B", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB }) => {
      const orgId = "org_two_srv_runner";

      await serverA.call({
        op: "provisionOrg",
        orgId,
        adminUserId: "admin-1",
        adminEmail: "admin@two-srv.test",
        memberUserId: "user-runner",
        memberEmail: "runner@two-srv.test",
      });

      // Server A issues pairing code -> Server B consumes it.
      const issued = await serverA.call<{ code: string }>({
        op: "issuePairingCode",
        orgId,
        ownerUserId: "user-runner",
      });
      const paired = await serverB.call<{ runnerId: string; token: string }>({
        op: "consumePairingCode",
        code: issued.code,
        label: "MacBook Pro",
        platform: "darwin",
        runnerVersion: "0.2.0",
      });

      // Server A authenticates runner check-in and lists runner.
      const authedOnA = await serverA.call<{ orgId: string; runner: RunnerRecord }>({
        op: "authenticateRunner",
        token: paired.token,
        touch: true,
      });
      expect(authedOnA.orgId).toBe(orgId);
      expect(authedOnA.runner.id).toBe(paired.runnerId);

      const runnersOnA = await serverA.call<RunnerRecord[]>({
        op: "listRunners",
        orgId,
      });
      expect(runnersOnA).toHaveLength(1);
      expect(runnersOnA[0]?.lastSeenAt).toBeTruthy();

      // Create chat session on Server A, bind to runner on Server B, enqueue command on Server A, ack on Server B.
      await serverA.call({
        op: "createChatSession",
        orgId,
        sessionId: "acs_runner_001",
        title: "Cross-replica runner turn",
        createdByUserId: "user-runner",
      });
      await serverB.call({
        op: "bindSessionToRunner",
        orgId,
        sessionId: "acs_runner_001",
        runnerId: paired.runnerId,
      });
      const queued = await serverA.call<{ seq: number; commandId: string }>({
        op: "enqueueRunnerCommand",
        orgId,
        runnerId: paired.runnerId,
        envelope: {
          protocolVersion: 1,
          direction: "console_to_runner",
          sessionId: "acs_runner_001",
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "permission.decide",
            permissionId: "perm_two_srv_1",
            outcome: "allow-once",
            argumentDigest: null,
            highTierProof: null,
          },
        },
      });
      const polledOnB = await serverB.call<Array<{ seq: number; commandId: string }>>({
        op: "ackAndListRunnerCommands",
        orgId,
        runnerId: paired.runnerId,
        ack: null,
      });
      expect(polledOnB.map((c) => c.commandId)).toEqual([queued.commandId]);

      const afterAckOnB = await serverB.call<Array<{ seq: number }>>({
        op: "ackAndListRunnerCommands",
        orgId,
        runnerId: paired.runnerId,
        ack: queued.seq,
      });
      expect(afterAckOnB).toEqual([]);
      expect(
        await serverA.call<Array<{ seq: number }>>({
          op: "ackAndListRunnerCommands",
          orgId,
          runnerId: paired.runnerId,
          ack: null,
        })
      ).toEqual([]);

      // Partial streaming alternating rapidly (<250ms) across Server A and Server B.
      const d1 = await serverA.call<ApplyRunnerEventsResult>({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope("acs_runner_001", 1, {
            type: "message.delta",
            id: "msg_stream_1",
            textDelta: "Hello ",
          }),
        ],
      });
      expect(d1).toEqual({ ok: true, applied: 1 });

      const partialAfter1OnB = await serverB.call<AgentChatPartial | null>({
        op: "readPartial",
        orgId,
        sessionId: "acs_runner_001",
      });
      expect(partialAfter1OnB?.text).toBe("Hello ");
      expect(partialAfter1OnB?.seq).toBe(1);

      const d2 = await serverA.call<ApplyRunnerEventsResult>({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope("acs_runner_001", 2, {
            type: "message.delta",
            id: "msg_stream_1",
            textDelta: "from A ",
          }),
        ],
      });
      expect(d2).toEqual({ ok: true, applied: 1 });

      const d3 = await serverB.call<ApplyRunnerEventsResult>({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope("acs_runner_001", 3, {
            type: "message.delta",
            id: "msg_stream_1",
            textDelta: "and B!",
          }),
        ],
      });
      expect(d3).toEqual({ ok: true, applied: 1 });

      const [partialOnA, partialOnB] = await Promise.all([
        serverA.call<AgentChatPartial | null>({
          op: "readPartial",
          orgId,
          sessionId: "acs_runner_001",
        }),
        serverB.call<AgentChatPartial | null>({
          op: "readPartial",
          orgId,
          sessionId: "acs_runner_001",
        }),
      ]);
      expect(partialOnA?.text).toBe("Hello from A and B!");
      expect(partialOnB?.text).toBe("Hello from A and B!");

      // EVT-06 sequential duplicate replay across replicas: Server A applies seq 4, Server B skips it.
      const appendEnv4 = runnerEnvelope("acs_runner_001", 4, {
        type: "message.append",
        id: "msg_stream_1",
        role: "agent",
        text: "Hello from A and B!",
      });
      expect(
        await serverA.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [appendEnv4],
        })
      ).toEqual({ ok: true, applied: 1 });
      expect(
        await serverB.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [appendEnv4],
        })
      ).toEqual({ ok: true, applied: 0 });

      // Partial must now be cleared on BOTH replicas (no stale in-memory partial on Server A or B).
      expect(
        await serverA.call<AgentChatPartial | null>({
          op: "readPartial",
          orgId,
          sessionId: "acs_runner_001",
        })
      ).toBeNull();
      expect(
        await serverB.call<AgentChatPartial | null>({
          op: "readPartial",
          orgId,
          sessionId: "acs_runner_001",
        })
      ).toBeNull();

      // EVT-06 concurrent duplicate delivery to Server A and Server B simultaneously.
      const appendEnv5 = runnerEnvelope("acs_runner_001", 5, {
        type: "message.append",
        id: "msg_evt06_race",
        role: "agent",
        text: "Delivered concurrently to both replicas",
      });
      await Promise.all([
        serverA.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [appendEnv5],
        }),
        serverB.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [appendEnv5],
        }),
      ]);

      // Alternating status events on Server B (seq 6) and Server A (seq 7).
      expect(
        await serverB.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [
            runnerEnvelope("acs_runner_001", 6, {
              type: "session.status",
              status: "working",
              reason: null,
            }),
          ],
        })
      ).toEqual({ ok: true, applied: 1 });
      expect(
        await serverA.call<ApplyRunnerEventsResult>({
          op: "applyRunnerEvents",
          token: paired.token,
          envelopes: [
            runnerEnvelope("acs_runner_001", 7, {
              type: "session.status",
              status: "idle",
              reason: null,
            }),
          ],
        })
      ).toEqual({ ok: true, applied: 1 });

      const finalOnB = await serverB.call<AgentChatSession | null>({
        op: "getChatSession",
        orgId,
        sessionId: "acs_runner_001",
      });
      expect(finalOnB?.status).toBe("idle");
      expect(finalOnB?.runnerEventSeq).toBe(7);
      expect(finalOnB?.messages.filter((m) => m.id === "msg_stream_1")).toHaveLength(1);
      expect(finalOnB?.messages.filter((m) => m.id === "msg_evt06_race")).toHaveLength(1);

      // Revoke runner on Server B -> Server A immediately refuses the token.
      await serverB.call({
        op: "revokeRunner",
        orgId,
        runnerId: paired.runnerId,
        actorUserId: "user-runner",
        actorIsAdmin: false,
      });
      await expect(
        serverA.call({ op: "authenticateRunner", token: paired.token, touch: false })
      ).rejects.toThrow(/Pairing failed/i);

      // Zero allowlisted state files written to either disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(
        (await listDiskFilesRecursive(homeB)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
    });
  }, 45_000);

  it("Document data policy saved on Server A is enforced immediately on Server B with zero disk file on Server B", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB }) => {
      const orgId = "org_two_srv_policy";

      // Before any policy exists, Server B fails closed to local_only.
      const beforeBundle = await serverB.call<ManagedDocumentDataPolicyBundle>({
        op: "loadDataPolicyBundle",
        orgId,
      });
      expect(beforeBundle.needsAdminChoice).toBe(true);
      const beforeDecision = await serverB.call<DocumentReleaseDecision>({
        op: "decideDocumentRelease",
        orgId,
        labels: ["source:untrusted-upload"],
        isDocument: true,
        destination: { kind: "third-party", provider: "anthropic" },
      });
      expect(beforeDecision).toEqual({ release: false, reason: "local_only" });

      // Server A allows cloud documents for anthropic only.
      await serverA.call<DocumentDataPolicy>({
        op: "saveDataPolicy",
        orgId,
        userId: "admin-policy",
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
      });

      // Server B immediately sees and enforces Server A's policy with zero disk files.
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);

      const bundleOnB = await serverB.call<ManagedDocumentDataPolicyBundle>({
        op: "loadDataPolicyBundle",
        orgId,
      });
      expect(bundleOnB.needsAdminChoice).toBe(false);
      expect(bundleOnB.policy.documents).toBe("cloud_allowed");
      expect(bundleOnB.policy.allowedProviders).toEqual(["anthropic"]);

      expect(
        await serverB.call<DocumentReleaseDecision>({
          op: "decideDocumentRelease",
          orgId,
          labels: ["source:untrusted-upload"],
          isDocument: true,
          destination: { kind: "third-party", provider: "anthropic" },
        })
      ).toEqual({ release: true });

      expect(
        await serverB.call<DocumentReleaseDecision>({
          op: "decideDocumentRelease",
          orgId,
          labels: ["source:untrusted-upload"],
          isDocument: true,
          destination: { kind: "third-party", provider: "openai" },
        })
      ).toEqual({ release: false, reason: "provider_not_allowed" });

      // Server B switches policy back to local_only -> Server A immediately enforces local_only.
      await serverB.call<DocumentDataPolicy>({
        op: "saveDataPolicy",
        orgId,
        userId: "admin-policy",
        documents: "local_only",
        allowedProviders: [],
      });

      expect(
        await serverA.call<DocumentReleaseDecision>({
          op: "decideDocumentRelease",
          orgId,
          labels: ["source:untrusted-upload"],
          isDocument: true,
          destination: { kind: "third-party", provider: "anthropic" },
        })
      ).toEqual({ release: false, reason: "local_only" });

      // Neither server wrote Dashboard/data-policy.json to disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(
        (await listDiskFilesRecursive(homeB)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
    });
  }, 45_000);

  it("Private thread marker written on Server A immediately refuses guest link creation and viewing on Server B", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB }) => {
      const orgId = "org_two_srv_private";

      // Create a normal (non-private) session on Server A.
      await serverA.call<AgentChatSession>({
        op: "createChatSession",
        orgId,
        sessionId: "acs_priv_001",
        title: "Becomes private later",
        createdByUserId: "user-owner",
        initialText: "General discussion",
      });

      // Server B creates a guest link BEFORE the thread touches a private note.
      const createdLink = await serverB.call<{
        link: AgentChatGuestLinkPublic;
        token: string;
        path: string;
      }>({
        op: "createGuestLink",
        orgId,
        sessionId: "acs_priv_001",
        actorUserId: "user-owner",
        actor: "owner@two-srv.test",
      });

      // Server A can open the guest link created on Server B.
      const viewOnA = await serverA.call<AgentChatGuestView>({
        op: "readGuestView",
        orgId,
        token: createdLink.token,
      });
      expect(viewOnA.title).toBe("Becomes private later");

      // Now Server A records that this thread used a private note in Postgres
      // (Dashboard/agent-chat-private-threads.json).
      await serverA.call({
        op: "markPrivateThread",
        orgId,
        sessionId: "acs_priv_001",
      });

      // Server B immediately sees the private-thread marker and refuses BOTH
      // creating a new guest link and reading the previously issued guest link.
      expect(
        await serverB.call<boolean>({
          op: "isPrivateThread",
          orgId,
          sessionId: "acs_priv_001",
        })
      ).toBe(true);

      await expect(
        serverB.call({
          op: "createGuestLink",
          orgId,
          sessionId: "acs_priv_001",
          actorUserId: "user-owner",
          actor: "owner@two-srv.test",
        })
      ).rejects.toThrow(/private note or document/i);

      await expect(
        serverB.call({
          op: "readGuestView",
          orgId,
          token: createdLink.token,
        })
      ).rejects.toThrow(/private note or document/i);

      // Neither server wrote private-threads or guest-links JSON files to disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(
        (await listDiskFilesRecursive(homeB)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
    });
  }, 45_000);

  it("Org credits, team membership, invites, and issued API keys written on Server A are read and revoked accurately on Server B", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB }) => {
      const orgId = "org_two_srv_billing";

      const provisioned = await serverA.call<{ ok: true; poolTenantId: string }>({
        op: "provisionOrg",
        orgId,
        adminUserId: "admin-bill",
        adminEmail: "admin@billing.test",
        memberUserId: "member-bill",
        memberEmail: "member@billing.test",
        stripeCheckoutSessionId: "cs_two_server_encrypted_secret",
      });

      await serverA.call({
        op: "createTeamInvite",
        orgId,
        actorTenantId: "admin-bill",
        email: "newcomer@billing.test",
        orgRole: "member",
      });

      await serverA.call({
        op: "fundOrgPool",
        orgId,
        amountCents: 25_000,
        idempotencyKey: "fund-two-srv-1",
      });

      await serverA.call({
        op: "allocateCredits",
        orgId,
        toMemberTenantId: "member-bill",
        amountCents: 7_500,
        actorTenantId: "admin-bill",
        idempotencyKey: "alloc-two-srv-1",
      });

      const issuedKey = await serverA.call<{
        key: { id: string; name: string };
        secret: string;
      }>({
        op: "issueApiKey",
        orgId,
        subjectId: "member-bill",
        name: "Server A Production Key",
        scope: ["execute", "memory"],
      });

      // Server B's disk must be completely empty before reading anything.
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);

      // Server B reads org record (including encrypted billing fields) and team roster.
      const orgOnB = await serverB.call<{
        orgId: string;
        stripeCheckoutSessionId?: string;
        members: Array<{ memberTenantId: string; email?: string; status: string }>;
      } | null>({
        op: "getOrg",
        orgId,
      });
      expect(orgOnB?.orgId).toBe(orgId);
      expect(orgOnB?.stripeCheckoutSessionId).toBe("cs_two_server_encrypted_secret");
      expect(orgOnB?.members.map((m) => m.memberTenantId)).toContain("member-bill");

      const teamOnB = await serverB.call<{
        people: Array<{ email: string; invitePending?: boolean }>;
        source: "live" | "fixture";
      }>({
        op: "listTeam",
        orgId,
        actorTenantId: "admin-bill",
      });
      expect(teamOnB.source).toBe("live");
      expect(teamOnB.people.map((p) => p.email)).toEqual(
        expect.arrayContaining(["member@billing.test", "newcomer@billing.test"])
      );
      expect(teamOnB.people.find((p) => p.email === "newcomer@billing.test")?.invitePending).toBe(
        true
      );

      // Server B reads exact credit balances for org pool and member.
      const poolOnB = await serverB.call<{ balanceCents: number }>({
        op: "getCreditBalance",
        tenantId: provisioned.poolTenantId,
      });
      const memberBalanceOnB = await serverB.call<{ balanceCents: number }>({
        op: "getCreditBalance",
        tenantId: "member-bill",
      });
      expect(poolOnB.balanceCents).toBe(17_500);
      expect(memberBalanceOnB.balanceCents).toBe(7_500);

      // Server B lists and validates the API key issued on Server A.
      const keysOnB = await serverB.call<{ keys: Array<{ id: string; name: string }> }>({
        op: "listApiKeys",
        orgId,
      });
      expect(keysOnB.keys.map((k) => k.id)).toEqual([issuedKey.key.id]);

      const validatedOnB = await serverB.call<{
        ok: boolean;
        record?: { id: string; orgId?: string; subjectId: string };
      }>({
        op: "validateApiKey",
        orgId,
        secret: issuedKey.secret,
      });
      expect(validatedOnB.ok).toBe(true);
      expect(validatedOnB.record?.id).toBe(issuedKey.key.id);
      expect(validatedOnB.record?.orgId).toBe(orgId);
      expect(validatedOnB.record?.subjectId).toBe("member-bill");

      // Revoke the API key on Server B -> Server A sees it revoked immediately.
      await serverB.call({
        op: "revokeApiKey",
        orgId,
        keyId: issuedKey.key.id,
      });
      const keysOnAAfterRevoke = await serverA.call<{ keys: Array<{ id: string }> }>({
        op: "listApiKeys",
        orgId,
      });
      expect(keysOnAAfterRevoke.keys).toEqual([]);
      const validatedOnAAfterRevoke = await serverA.call<{ ok: boolean; reason?: string }>({
        op: "validateApiKey",
        orgId,
        secret: issuedKey.secret,
      });
      expect(validatedOnAAfterRevoke).toMatchObject({ ok: false, reason: "revoked" });

      // Zero allowlisted state files written to either server's disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);
    });
  }, 45_000);

  it("encrypted runner control result written on Server A is ciphertext-only in Postgres, decrypted on Server B, and deleted once read", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
      const orgId = "org_two_srv_ctrl";
      const runnerId = "rnr_0123456789abcdef";
      const requestId = "ctrl_abcdef0123456789";
      const sensitiveFileContent = "TWO_SERVER_ENCRYPTED_WORKSPACE_FILE_CONTENT_4242";
      const payloadJson = JSON.stringify({
        path: "src/secret-free-file.ts",
        content: sensitiveFileContent,
        contentHash: "a".repeat(64),
      });

      await serverA.call({
        op: "rememberControlResult",
        orgId,
        requestId,
        runnerId,
        sessionId: "acs_two_srv_ctrl",
        ok: true,
        error: null,
        payloadJson,
      });

      // Postgres row must store ciphertext only — never plaintext file content.
      const stored = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT home, path, body FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-control-results/${requestId}.json`,
        ],
      });
      expect(stored.rows).toHaveLength(1);
      const rawRowText = JSON.stringify(stored.rows[0]);
      expect(rawRowText).toContain("clawql-conn-v1:");
      expect(rawRowText).not.toContain(sensitiveFileContent);

      // Neither server writes the control result to disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);

      // Server B reads, decrypts, and deletes the row.
      const firstRead = await serverB.call<{
        requestId: string;
        runnerId: string;
        ok: boolean;
        payloadJson: string | null;
      } | null>({
        op: "takeControlResult",
        orgId,
        runnerId,
        requestId,
      });
      expect(firstRead).not.toBeNull();
      expect(firstRead?.ok).toBe(true);
      expect(firstRead?.requestId).toBe(requestId);
      expect(firstRead?.runnerId).toBe(runnerId);
      expect(firstRead?.payloadJson).toBe(payloadJson);

      // Second read on Server B and Server A both return null (deleted once read).
      expect(
        await serverB.call({
          op: "takeControlResult",
          orgId,
          runnerId,
          requestId,
        })
      ).toBeNull();
      expect(
        await serverA.call({
          op: "takeControlResult",
          orgId,
          runnerId,
          requestId,
        })
      ).toBeNull();

      // Confirm Postgres row was removed.
      const afterRead = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-control-results/${requestId}.json`,
        ],
      });
      expect(afterRead.rows).toHaveLength(0);

      // Unread result older than 5 minutes written on Server A is automatically deleted on Server B.
      const expiredRequestId = "ctrl_expired_two_srv_1";
      const freshRequestId = "ctrl_fresh_two_srv_002";
      const t0 = "2026-12-26T16:00:00.000Z";
      const tAfter5m = "2026-12-26T16:05:01.000Z";
      await serverA.call({
        op: "rememberControlResult",
        orgId,
        requestId: expiredRequestId,
        runnerId,
        sessionId: "acs_two_srv_ctrl",
        ok: true,
        error: null,
        payloadJson,
        nowIso: t0,
      });
      // Writing another result on Server B after 5 minutes sweeps the expired unread row in Postgres.
      await serverB.call({
        op: "rememberControlResult",
        orgId,
        requestId: freshRequestId,
        runnerId,
        sessionId: "acs_two_srv_ctrl",
        ok: true,
        error: null,
        payloadJson,
        nowIso: tAfter5m,
      });
      const expiredRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-control-results/${expiredRequestId}.json`,
        ],
      });
      expect(expiredRows.rows).toHaveLength(0);
      const freshRead = await serverA.call<{ ok: boolean } | null>({
        op: "takeControlResult",
        orgId,
        runnerId,
        requestId: freshRequestId,
        nowIso: tAfter5m,
      });
      expect(freshRead?.ok).toBe(true);

      // Regular background sweep on Server B deletes unread results older than 5 minutes
      // across multiple orgs written on Server A WITHOUT calling listPostgresJsonStatePaths,
      // while leaving fresh control results and other state rows untouched.
      const orgIdB = "org_two_srv_ctrl_b";
      const bgExpiredA = "ctrl_bg_sweep_srv_01";
      const bgExpiredB = "ctrl_bg_sweep_srv_02";
      const bgFreshB = "ctrl_bg_fresh_srv_03";
      await serverA.call({
        op: "rememberControlResult",
        orgId,
        requestId: bgExpiredA,
        runnerId,
        sessionId: "acs_two_srv_ctrl",
        ok: true,
        error: null,
        payloadJson,
        nowIso: "2026-12-26T17:00:00.000Z",
      });
      await serverA.call({
        op: "rememberControlResult",
        orgId: orgIdB,
        requestId: bgExpiredB,
        runnerId,
        sessionId: "acs_two_srv_ctrl_b",
        ok: true,
        error: null,
        payloadJson,
        nowIso: "2026-12-26T17:00:00.000Z",
      });
      await serverA.call({
        op: "rememberControlResult",
        orgId: orgIdB,
        requestId: bgFreshB,
        runnerId,
        sessionId: "acs_two_srv_ctrl_b",
        ok: true,
        error: null,
        payloadJson,
        nowIso: "2026-12-26T17:04:00.000Z",
      });
      await serverA.call({
        op: "saveDataPolicy",
        orgId,
        userId: "user_ctrl_admin",
        documents: "local_only",
        allowedProviders: [],
      });

      // Direct sweepExpiredControlResults proves 0 calls to listPostgresJsonStatePaths.
      const directSweep = await serverB.call<{ deleted: number; listPathsCalls: number }>({
        op: "sweepExpiredControlResults",
        nowIso: "2026-12-26T17:05:01.000Z",
      });
      expect(directSweep).toEqual({ deleted: 2, listPathsCalls: 0 });

      const bgRowsAfterSweep = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-control-results/${bgExpiredA}.json`,
        ],
      });
      expect(bgRowsAfterSweep.rows).toHaveLength(0);
      const bgRowsBAfterSweep = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgIdB,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path LIKE '%agent-chat-control-results%' ORDER BY path`,
        params: [clusterKey],
      });
      expect(bgRowsBAfterSweep.rows).toEqual([
        { path: `orgs/${orgIdB}/Dashboard/agent-chat-control-results/${bgFreshB}.json` },
      ]);
      // Other org state rows remain untouched.
      const policyAfterSweep = await serverB.call<{ documents: string }>({
        op: "loadDataPolicy",
        orgId,
      });
      expect(policyAfterSweep.documents).toBe("local_only");

      // And sweepExpiredRunnerCommands also cleans up newly-expired control results end-to-end.
      const swept = await serverB.call<{
        checked: number;
        expiredRunners: number;
        expiredControlResults: number;
      }>({
        op: "sweepExpiredRunnerCommands",
        nowIso: "2026-12-26T17:10:01.000Z",
      });
      expect(swept.expiredControlResults).toBe(1);
    });
  }, 45_000);

  it("T42 terminal: encrypted control.invoke commands and incremental terminal chunks work across Server A and Server B in Postgres with zero plaintext", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
      const orgId = "org_two_srv_t42_term";
      const ownerId = "user_two_srv_term_owner";
      await serverA.call({
        op: "provisionOrg",
        orgId,
        adminUserId: "user_two_srv_term_admin",
        adminEmail: "admin@t42-term.test",
        memberUserId: ownerId,
        memberEmail: "owner@t42-term.test",
        stripeCheckoutSessionId: "cs_test_t42_term_two_srv",
      });
      const pairing = await serverA.call<{ code: string }>({
        op: "issuePairingCode",
        orgId,
        ownerUserId: ownerId,
      });
      const paired = await serverA.call<{ runnerId: string; token: string }>({
        op: "consumePairingCode",
        code: pairing.code,
        label: "Two-server Mac",
        platform: "darwin",
        runnerVersion: "0.1.0",
      });
      const session = await serverA.call<{ id: string }>({
        op: "createChatSession",
        orgId,
        title: "Two-server terminal",
        createdByUserId: ownerId,
      });
      await serverA.call({
        op: "bindSessionToRunner",
        orgId,
        sessionId: session.id,
        runnerId: paired.runnerId,
      });

      const typedPassword = "PostgresTypedPassword_4242!\n";
      const fileContent = "POSTGRES_PRIVATE_FILE_CONTENT_8888\n";
      await serverA.call({
        op: "enqueueRunnerCommand",
        orgId,
        runnerId: paired.runnerId,
        envelope: {
          protocolVersion: 1,
          direction: "console_to_runner",
          sessionId: session.id,
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_pg_pwd_1",
            ownerUserId: ownerId,
            command: { kind: "terminal.input", data: typedPassword },
          },
        },
      });
      await serverA.call({
        op: "enqueueRunnerCommand",
        orgId,
        runnerId: paired.runnerId,
        envelope: {
          protocolVersion: 1,
          direction: "console_to_runner",
          sessionId: session.id,
          seq: 0,
          at: new Date().toISOString(),
          event: {
            type: "control.invoke",
            requestId: "ctrl_pg_file_2",
            ownerUserId: ownerId,
            command: {
              kind: "workspace.file.write",
              path: "pg-secret.txt",
              content: fileContent,
              ifMatchContentHash: "b".repeat(64),
            },
          },
        },
      });

      // Raw Postgres commands.json row must hold ciphertext and ZERO plaintext password or file content!
      const cmdRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path, body FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/runner-channel/${paired.runnerId}/commands.json`,
        ],
      });
      expect(cmdRows.rows).toHaveLength(1);
      const rawCmdRow = JSON.stringify(cmdRows.rows[0]);
      expect(rawCmdRow).toContain("clawql-conn-v1:");
      expect(rawCmdRow).not.toContain("PostgresTypedPassword_4242!");
      expect(rawCmdRow).not.toContain("POSTGRES_PRIVATE_FILE_CONTENT_8888");

      // Server B delivers both commands decrypted to the runner!
      const delivered = await serverB.call<
        Array<{ envelope: { event: { command?: Record<string, unknown> } } }>
      >({
        op: "ackAndListRunnerCommands",
        orgId,
        runnerId: paired.runnerId,
        ack: null,
      });
      expect(delivered).toHaveLength(2);
      expect(delivered[0]?.envelope.event.command).toEqual({
        kind: "terminal.input",
        data: typedPassword,
      });
      expect(delivered[1]?.envelope.event.command).toMatchObject({
        kind: "workspace.file.write",
        path: "pg-secret.txt",
        content: fileContent,
      });

      // Runner pushes 12 terminal.output chunks to Server A.
      const twelveEvents = Array.from({ length: 12 }, (_, idx) => {
        const seq = idx + 1;
        return runnerEnvelope(session.id, seq, {
          type: "terminal.output",
          ptyId: "pty_pg_two_srv",
          data: `PG_CHUNK_LINE_${seq}\n`,
          seq,
        });
      });
      await serverA.call({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: twelveEvents,
      });

      // Raw Postgres terminal chunk rows must hold ciphertext and ZERO plaintext!
      const chunkRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path, body FROM clawql_state WHERE home = $1 AND path LIKE $2 ORDER BY path`,
        params: [clusterKey, `orgs/${orgId}/Dashboard/agent-chat-terminal-chunks/${session.id}/%`],
      });
      expect(chunkRows.rows).toHaveLength(12);
      const rawChunks = JSON.stringify(chunkRows.rows);
      expect(rawChunks).toContain("clawql-conn-v1:");
      expect(rawChunks).not.toContain("PG_CHUNK_LINE_1");
      expect(rawChunks).not.toContain("PG_CHUNK_LINE_12");

      // Server B reads all 12 chunks in ONE exact-path Postgres query (0 per-chunk reads, 0 prefix scans)!
      const fullRead = await serverB.call<{
        chunks: Array<{ seq: number; data: string }>;
        latestSeq: number;
        exactPathsQueryCalls: number;
        exactPathsRowsReturned: number;
        prefixQueryCalls: number;
        fileReadCalls: number;
      } | null>({
        op: "readTerminalChunksAfter",
        orgId,
        sessionId: session.id,
        afterSeq: 0,
      });
      expect(fullRead).not.toBeNull();
      expect(fullRead?.latestSeq).toBe(12);
      expect(fullRead?.chunks).toHaveLength(12);
      expect(fullRead?.chunks.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(fullRead?.exactPathsQueryCalls).toBe(1);
      expect(fullRead?.exactPathsRowsReturned).toBe(12);
      expect(fullRead?.prefixQueryCalls).toBe(0);
      expect(fullRead?.fileReadCalls).toBe(1);

      // Item 1: with 12 stored chunks and afterSeq=11, Postgres runs 1 query and returns EXACTLY 1 row!
      const singleDelta = await serverB.call<{
        chunks: Array<{ seq: number; data: string }>;
        latestSeq: number;
        exactPathsQueryCalls: number;
        exactPathsRowsReturned: number;
        prefixQueryCalls: number;
        fileReadCalls: number;
      } | null>({
        op: "readTerminalChunksAfter",
        orgId,
        sessionId: session.id,
        afterSeq: 11,
      });
      expect(singleDelta).not.toBeNull();
      expect(singleDelta?.latestSeq).toBe(12);
      expect(singleDelta?.chunks).toEqual([{ seq: 12, data: "PG_CHUNK_LINE_12\n" }]);
      expect(singleDelta?.exactPathsQueryCalls).toBe(1);
      expect(singleDelta?.exactPathsRowsReturned).toBe(1);
      expect(singleDelta?.prefixQueryCalls).toBe(0);
      expect(singleDelta?.fileReadCalls).toBe(1);

      // Caught-up poll (afterSeq=12) executes 0 chunk queries!
      const caughtUp = await serverB.call<{
        chunks: Array<{ seq: number; data: string }>;
        exactPathsQueryCalls: number;
        exactPathsRowsReturned: number;
      } | null>({
        op: "readTerminalChunksAfter",
        orgId,
        sessionId: session.id,
        afterSeq: 12,
      });
      expect(caughtUp?.chunks).toEqual([]);
      expect(caughtUp?.exactPathsQueryCalls).toBe(0);
      expect(caughtUp?.exactPathsRowsReturned).toBe(0);

      // Item 3: simulate first cleanup failure during thread delete -> marker stays in Postgres,
      // late terminal.output on Server A is rejected, and regular sweep on Server A finishes cleanup!
      await serverB.call({ op: "failNextTerminalDelete", count: 1 });
      await serverB.call({
        op: "deleteChatSession",
        orgId,
        sessionId: session.id,
        actorUserId: ownerId,
        hostedMode: true,
      });
      const markerAfterFailedDelete = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-terminal-cleanup/${session.id}.json`,
        ],
      });
      expect(markerAfterFailedDelete.rows).toHaveLength(1);

      // Late terminal.output arriving on Server A while cleanup is pending must not leave new chunk 13.
      await serverA.call({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope(session.id, 13, {
            type: "terminal.output",
            ptyId: "pty_pg_two_srv",
            data: "LATE_CHUNK_13\n",
            seq: 13,
          }),
        ],
      });

      // Regular sweep on Server A retries cleanup, removes all chunks + state + cleanup marker!
      const swept = await serverA.call<{ cleanedUpTerminals: number }>({
        op: "sweepExpiredRunnerCommands",
      });
      expect(swept.cleanedUpTerminals).toBeGreaterThanOrEqual(1);

      const chunksAfterDelete = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path LIKE $2`,
        params: [clusterKey, `orgs/${orgId}/Dashboard/agent-chat-terminal-chunks/${session.id}/%`],
      });
      expect(chunksAfterDelete.rows).toHaveLength(0);
      const metaAfterDelete = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [clusterKey, `orgs/${orgId}/Dashboard/agent-chat-terminals/${session.id}.json`],
      });
      expect(metaAfterDelete.rows).toHaveLength(0);
      const markerAfterSweep = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-terminal-cleanup/${session.id}.json`,
        ],
      });
      expect(markerAfterSweep.rows).toHaveLength(0);
      const indexAfterSweep = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [clusterKey, `Dashboard/agent-chat-terminal-cleanup-index/${session.id}.json`],
      });
      expect(indexAfterSweep.rows).toHaveLength(0);

      // Follow-up to #1944: if marking the thread deleted fails after saving the cleanup marker,
      // the live thread keeps recording new output and the sweep removes the stale orphan marker
      // after 5 minutes WITHOUT deleting that thread's terminal output!
      const liveSession = await serverA.call<{ id: string }>({
        op: "createChatSession",
        orgId,
        title: "Live terminal after failed delete save",
        createdByUserId: ownerId,
      });
      await serverA.call({
        op: "bindSessionToRunner",
        orgId,
        sessionId: liveSession.id,
        runnerId: paired.runnerId,
      });
      await serverA.call({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope(liveSession.id, 1, {
            type: "terminal.output",
            ptyId: "pty_pg_failed_save",
            data: "PG_BEFORE_FAILED_SAVE\n",
            seq: 1,
          }),
        ],
      });

      await serverB.call({ op: "failNextDeleteSessionJournalSave", count: 1 });
      await expect(
        serverB.call({
          op: "deleteChatSession",
          orgId,
          sessionId: liveSession.id,
          actorUserId: ownerId,
          hostedMode: true,
        })
      ).rejects.toThrow(/Simulated thread delete journal save failure/);

      // Both orphan marker and index row exist in Postgres while thread is still alive.
      const orphanOrgMarker = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-terminal-cleanup/${liveSession.id}.json`,
        ],
      });
      expect(orphanOrgMarker.rows).toHaveLength(1);
      const orphanIdxMarker = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [clusterKey, `Dashboard/agent-chat-terminal-cleanup-index/${liveSession.id}.json`],
      });
      expect(orphanIdxMarker.rows).toHaveLength(1);

      // New terminal output arriving on Server A is NOT dropped!
      await serverA.call({
        op: "applyRunnerEvents",
        token: paired.token,
        envelopes: [
          runnerEnvelope(liveSession.id, 2, {
            type: "terminal.output",
            ptyId: "pty_pg_failed_save",
            data: "PG_AFTER_FAILED_SAVE\n",
            seq: 2,
          }),
        ],
      });
      const liveChunks = await serverB.call<{
        chunks: Array<{ seq: number; data: string }>;
      } | null>({
        op: "readTerminalChunksAfter",
        orgId,
        sessionId: liveSession.id,
        afterSeq: 0,
      });
      expect(liveChunks?.chunks).toEqual([
        { seq: 1, data: "PG_BEFORE_FAILED_SAVE\n" },
        { seq: 2, data: "PG_AFTER_FAILED_SAVE\n" },
      ]);

      // Sweep before 5 minutes: does NOT delete terminal output and leaves marker in place.
      const earlyLiveSweep = await serverA.call<{ cleanedUpTerminals: number }>({
        op: "sweepExpiredRunnerCommands",
        nowIso: new Date(Date.now() + 2 * 60_000).toISOString(),
      });
      expect(earlyLiveSweep.cleanedUpTerminals).toBe(0);
      const orphanStillThere = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-terminal-cleanup/${liveSession.id}.json`,
        ],
      });
      expect(orphanStillThere.rows).toHaveLength(1);

      // Sweep after 5 minutes: removes stale orphan marker + index row, preserving ALL terminal chunks!
      const lateLiveSweep = await serverA.call<{ cleanedUpTerminals: number }>({
        op: "sweepExpiredRunnerCommands",
        nowIso: new Date(Date.now() + 6 * 60_000).toISOString(),
      });
      expect(lateLiveSweep.cleanedUpTerminals).toBe(0);

      const orphanRemoved = await queryStateAsRoleForTests({
        role: "tenant",
        orgId,
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [
          clusterKey,
          `orgs/${orgId}/Dashboard/agent-chat-terminal-cleanup/${liveSession.id}.json`,
        ],
      });
      expect(orphanRemoved.rows).toHaveLength(0);
      const orphanIdxRemoved = await queryStateAsRoleForTests({
        role: "system",
        sql: `SELECT path FROM clawql_state WHERE home = $1 AND path = $2`,
        params: [clusterKey, `Dashboard/agent-chat-terminal-cleanup-index/${liveSession.id}.json`],
      });
      expect(orphanIdxRemoved.rows).toHaveLength(0);

      const preservedChunks = await serverB.call<{
        chunks: Array<{ seq: number; data: string }>;
      } | null>({
        op: "readTerminalChunksAfter",
        orgId,
        sessionId: liveSession.id,
        afterSeq: 0,
      });
      expect(preservedChunks?.chunks).toEqual([
        { seq: 1, data: "PG_BEFORE_FAILED_SAVE\n" },
        { seq: 2, data: "PG_AFTER_FAILED_SAVE\n" },
      ]);

      // Neither server writes terminal metadata, chunks, or commands to disk.
      expect(
        (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
      ).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);
    });
  }, 45_000);

  it("Managed audit chain alternating and concurrent appends across Server A and Server B form one linear verified chain with zero local audit-chain.jsonl", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB }) => {
      const orgId = "org_two_srv_audit";
      const otherOrgId = "org_two_srv_audit_other";

      // Alternating appends across Server A and Server B.
      const alt1 = await serverA.call<ManagedAuditChainRecord>({
        op: "appendAuditChainEntry",
        entry: {
          id: "aud_alt_1",
          orgId,
          time: "10:00:01",
          actor: "alice@two-srv.test",
          action: "key.issue",
          outcome: "Issued on Server A",
          tone: "ok",
        },
      });
      const alt2 = await serverB.call<ManagedAuditChainRecord>({
        op: "appendAuditChainEntry",
        entry: {
          id: "aud_alt_2",
          orgId,
          time: "10:00:02",
          actor: "bob@two-srv.test",
          action: "data_policy.update",
          outcome: "Updated on Server B",
          tone: "warn",
        },
      });
      const alt3 = await serverA.call<ManagedAuditChainRecord>({
        op: "appendAuditChainEntry",
        entry: {
          id: "aud_alt_3",
          orgId,
          time: "10:00:03",
          actor: "alice@two-srv.test",
          action: "runner.pair",
          outcome: "Paired on Server A",
          tone: "ok",
        },
      });
      expect(alt1.seq).toBe(1);
      expect(alt2.seq).toBe(2);
      expect(alt2.prev_hash).toBe(alt1.hash);
      expect(alt3.seq).toBe(3);
      expect(alt3.prev_hash).toBe(alt2.hash);

      // Cross-replica retry with same id returns the existing sealed record without duplicating.
      const retriedOnB = await serverB.call<ManagedAuditChainRecord>({
        op: "appendAuditChainEntry",
        retry: true,
        entry: {
          id: "aud_alt_3",
          orgId,
          time: "10:00:03",
          actor: "alice@two-srv.test",
          action: "runner.pair",
          outcome: "Paired on Server A",
          tone: "ok",
        },
      });
      expect(retriedOnB.seq).toBe(alt3.seq);
      expect(retriedOnB.hash).toBe(alt3.hash);

      // Concurrent appends from BOTH Server A and Server B simultaneously (20 total) + isolated org.
      const concurrentPerServer = 10;
      await Promise.all([
        ...Array.from({ length: concurrentPerServer }, (_, i) =>
          serverA.call<ManagedAuditChainRecord>({
            op: "appendAuditChainEntry",
            entry: {
              id: `aud_conc_a_${i}`,
              orgId,
              time: `10:01:${String(i).padStart(2, "0")}`,
              actor: "server-a@two-srv.test",
              action: "audit.append",
              outcome: `from-a-${i}`,
              tone: "ok",
            },
          })
        ),
        ...Array.from({ length: concurrentPerServer }, (_, i) =>
          serverB.call<ManagedAuditChainRecord>({
            op: "appendAuditChainEntry",
            entry: {
              id: `aud_conc_b_${i}`,
              orgId,
              time: `10:02:${String(i).padStart(2, "0")}`,
              actor: "server-b@two-srv.test",
              action: "audit.append",
              outcome: `from-b-${i}`,
              tone: "ok",
            },
          })
        ),
        serverB.call<ManagedAuditChainRecord>({
          op: "appendAuditChainEntry",
          entry: {
            id: "aud_other_org_1",
            orgId: otherOrgId,
            time: "10:03:00",
            actor: "other@two-srv.test",
            action: "settings.update",
            outcome: "Isolated tenant",
            tone: "neutral",
          },
        }),
      ]);

      const expectedCount = 3 + concurrentPerServer * 2;
      const [recordsA, recordsB, verifyA, verifyB, listOnB, otherRecordsOnA] = await Promise.all([
        serverA.call<ManagedAuditChainRecord[]>({ op: "loadAuditChainRecords", orgId }),
        serverB.call<ManagedAuditChainRecord[]>({ op: "loadAuditChainRecords", orgId }),
        serverA.call<ManagedAuditChainStatus>({ op: "verifyAuditChain", orgId }),
        serverB.call<ManagedAuditChainStatus>({ op: "verifyAuditChain", orgId }),
        serverB.call<{
          entries: ManagedAuditEntry[];
          chain: ManagedAuditChainStatus;
          source: "live" | "fixture";
        }>({ op: "listManagedAudit", orgId }),
        serverA.call<ManagedAuditChainRecord[]>({
          op: "loadAuditChainRecords",
          orgId: otherOrgId,
        }),
      ]);

      expect(recordsA).toHaveLength(expectedCount);
      expect(recordsB).toEqual(recordsA);
      expect(recordsA.map((r) => r.seq)).toEqual(
        Array.from({ length: expectedCount }, (_, i) => i + 1)
      );
      for (let i = 1; i < recordsA.length; i++) {
        expect(recordsA[i]!.prev_hash).toBe(recordsA[i - 1]!.hash);
      }

      expect(verifyA.status).toBe("verified");
      expect(verifyA.entries).toBe(expectedCount);
      expect(verifyB.status).toBe("verified");
      expect(verifyB.entries).toBe(expectedCount);
      expect(verifyB.latestRoot).toBe(verifyA.latestRoot);

      expect(listOnB.source).toBe("live");
      expect(listOnB.chain.status).toBe("verified");
      expect(listOnB.entries).toHaveLength(expectedCount);
      expect(listOnB.entries.map((e) => e.id)).toEqual(
        expect.arrayContaining(["aud_alt_1", "aud_alt_2", "aud_conc_a_0", "aud_conc_b_0"])
      );

      // Tenant isolation: second org has its own independent chain starting at seq 1.
      expect(otherRecordsOnA).toHaveLength(1);
      expect(otherRecordsOnA[0]?.seq).toBe(1);
      expect(otherRecordsOnA[0]?.id).toBe("aud_other_org_1");

      // Zero audit-chain.jsonl (or any files) on Server A or Server B disk.
      expect(await listDiskFilesRecursive(homeA)).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);
    });
  }, 45_000);

  async function startMockCasVaultServer(opts?: {
    /** Hold the first N GETs to the same path until all N arrive so concurrent writes collide on CAS. */
    readonly barrierGets?: number;
  }): Promise<{
    readonly addr: string;
    readonly token: string;
    readonly getCount: () => number;
    readonly casConflicts: () => number;
    readonly close: () => Promise<void>;
  }> {
    const vaultStore = new Map<string, { version: number; secrets: Record<string, string> }>();
    let vaultGetCount = 0;
    let vaultCasConflicts = 0;
    const vaultToken = "two-server-mock-vault-token";
    let barrierRemaining = opts?.barrierGets ?? 0;
    const barrierWaiters: Array<() => void> = [];

    const vaultServer = createServer((req, res) => {
      if (req.headers["x-vault-token"] !== vaultToken) {
        res.statusCode = 403;
        res.end(JSON.stringify({ errors: ["permission denied"] }));
        return;
      }
      const key = req.url ?? "";
      if (req.method === "GET") {
        vaultGetCount += 1;
        const respond = () => {
          const entry = vaultStore.get(key);
          res.setHeader("content-type", "application/json");
          if (!entry) {
            res.statusCode = 404;
            res.end(JSON.stringify({ errors: [] }));
            return;
          }
          res.end(
            JSON.stringify({
              data: {
                data: { version: 1, secrets: entry.secrets },
                metadata: { version: entry.version },
              },
            })
          );
        };
        if (barrierRemaining > 0) {
          barrierRemaining -= 1;
          barrierWaiters.push(respond);
          if (barrierRemaining === 0) {
            for (const release of barrierWaiters.splice(0)) release();
          } else {
            setTimeout(() => {
              if (barrierWaiters.length > 0) {
                barrierRemaining = 0;
                for (const release of barrierWaiters.splice(0)) release();
              }
            }, 2_000);
          }
          return;
        }
        respond();
        return;
      }
      if (req.method === "POST") {
        let raw = "";
        req.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          const parsed = JSON.parse(raw) as {
            options?: { cas?: number };
            data?: { secrets?: Record<string, string> };
          };
          const currentVersion = vaultStore.get(key)?.version ?? 0;
          const cas = parsed.options?.cas;
          res.setHeader("content-type", "application/json");
          if (typeof cas !== "number" || cas !== currentVersion) {
            vaultCasConflicts += 1;
            res.statusCode = 400;
            res.end(
              JSON.stringify({
                errors: ["check-and-set parameter did not match the current version"],
              })
            );
            return;
          }
          const nextVersion = currentVersion + 1;
          vaultStore.set(key, {
            version: nextVersion,
            secrets: { ...(parsed.data?.secrets ?? {}) },
          });
          res.end(JSON.stringify({ data: { version: nextVersion } }));
        });
        return;
      }
      res.statusCode = 405;
      res.end();
    });

    await new Promise<void>((resolve) => vaultServer.listen(0, "127.0.0.1", resolve));
    const address = vaultServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock Vault server did not bind");
    }
    return {
      addr: `http://127.0.0.1:${address.port}`,
      token: vaultToken,
      getCount: () => vaultGetCount,
      casConflicts: () => vaultCasConflicts,
      close: () =>
        new Promise<void>((resolve, reject) =>
          vaultServer.close((err) => (err ? reject(err) : resolve()))
        ),
    };
  }

  it("Connection secret rotate and delete on Server A immediately invalidates Server B cache with zero secret plaintext in Postgres", async () => {
    const vault = await startMockCasVaultServer();

    try {
      await withTwoServers(
        async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
          const orgId = "org_two_srv_conn_secrets";
          const initialSecret = "ghp_two_server_initial_secret_1111";
          const rotatedSecret = "ghp_two_server_rotated_secret_2222";
          const longTtlMs = 60_000;

          await serverA.call({
            op: "provisionOrg",
            orgId,
            adminUserId: "admin-conn",
            adminEmail: "admin@conn.test",
            memberUserId: "member-conn",
            memberEmail: "member@conn.test",
          });

          // 1. Server A writes a connection secret (bumps shared generation to 1).
          const added = await serverA.call<AddConnectionAccountResult>({
            op: "addOrRotateConnectionAccount",
            orgId,
            userId: "admin-conn",
            providerId: "github",
            secret: initialSecret,
          });
          expect(added.lastFour).toBe("1111");

          // 2. Server B resolves and caches the secret (60s TTL).
          const envOnB1 = await serverB.call<Record<string, string>>({
            op: "resolveConnectionProviderEnv",
            orgId,
            ttlMs: longTtlMs,
          });
          expect(envOnB1.CLAWQL_GITHUB_TOKEN).toBe(initialSecret);
          const getsAfterWarm = vault.getCount();

          // Repeated lookup on Server B at same generation serves from in-memory cache.
          const envOnB1Cached = await serverB.call<Record<string, string>>({
            op: "resolveConnectionProviderEnv",
            orgId,
            ttlMs: longTtlMs,
          });
          expect(envOnB1Cached.CLAWQL_GITHUB_TOKEN).toBe(initialSecret);
          expect(vault.getCount()).toBe(getsAfterWarm);

          // 3. Server A rotates the secret (bumps shared generation to 2).
          await serverA.call<AddConnectionAccountResult>({
            op: "addOrRotateConnectionAccount",
            orgId,
            userId: "admin-conn",
            providerId: "github",
            secret: rotatedSecret,
            accountId: added.account.id,
          });

          // Server B IMMEDIATELY sees the rotated secret (well inside its 60s TTL!).
          const envOnB2 = await serverB.call<Record<string, string>>({
            op: "resolveConnectionProviderEnv",
            orgId,
            ttlMs: longTtlMs,
          });
          expect(envOnB2.CLAWQL_GITHUB_TOKEN).toBe(rotatedSecret);

          // 4. Server A deletes the connection account (bumps shared generation to 3).
          await serverA.call({
            op: "removeConnectionAccount",
            orgId,
            userId: "admin-conn",
            accountId: added.account.id,
          });

          // Server B IMMEDIATELY stops serving the deleted secret (never returns stale key!).
          const envOnB3 = await serverB.call<Record<string, string>>({
            op: "resolveConnectionProviderEnv",
            orgId,
            ttlMs: longTtlMs,
          });
          expect(envOnB3.CLAWQL_GITHUB_TOKEN).toBeUndefined();

          // 5. Verify Postgres holds ONLY the generation counter and ZERO secret values.
          const genRows = await queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "SELECT path, body FROM clawql_state WHERE home = $1 AND path = $2",
            params: [clusterKey, `orgs/${orgId}/Connections/secrets-generation.json`],
          });
          expect(genRows.rows).toHaveLength(1);
          const genBody = (genRows.rows[0] as { body: Record<string, unknown> }).body;
          expect(Object.keys(genBody).sort()).toEqual(["generation", "updatedAt", "version"]);
          expect(genBody.version).toBe(1);
          expect(genBody.generation).toBe(3);

          const allTenantState = await queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "SELECT path, body FROM clawql_state WHERE home = $1",
            params: [clusterKey],
          });
          const allTenantAudit = await queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "SELECT record FROM clawql_audit_chain WHERE home = $1",
            params: [clusterKey],
          });
          const pgDump = JSON.stringify({
            state: allTenantState.rows,
            audit: allTenantAudit.rows,
          });
          expect(pgDump).not.toContain(initialSecret);
          expect(pgDump).not.toContain(rotatedSecret);
          expect(pgDump).not.toContain("clawql-conn-v1:");
          expect(
            (allTenantState.rows as Array<{ path: string }>).filter((r) =>
              r.path.includes("vault/")
            )
          ).toEqual([]);

          // Zero fallback disk files on Server B and zero connection/audit files on Server A.
          expect(
            (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
          ).toEqual([]);
          expect(await listDiskFilesRecursive(homeB)).toEqual([]);
        },
        {
          extraEnv: {
            VAULT_ADDR: vault.addr,
            VAULT_TOKEN: vault.token,
          },
        }
      );
    } finally {
      await vault.close();
    }
  }, 45_000);

  it("Two servers adding different connections concurrently preserve both in accounts.json, registry.json, and Vault (CAS) with zero lost entries", async () => {
    // Hold the first 2 concurrent GETs so Server A and Server B are guaranteed to
    // both observe version 0 and trigger a real HTTP 400 Vault KV v2 CAS conflict.
    const vault = await startMockCasVaultServer({ barrierGets: 2 });

    try {
      await withTwoServers(
        async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
          const orgId = "org_two_srv_conn_cas";
          const githubSecret = "ghp_concurrent_server_a_1111";
          const linearSecret = "lin_api_concurrent_server_b_2222";
          const notionSecret = "secret_concurrent_server_a_3333";
          const cfSecret = "cf_token_concurrent_server_b_4444";

          await serverA.call({
            op: "provisionOrg",
            orgId,
            adminUserId: "admin-cas",
            adminEmail: "admin@cas.test",
            memberUserId: "member-cas",
            memberEmail: "member@cas.test",
          });

          // Wave 1: Server A adds GitHub and Server B adds Linear concurrently.
          const [addedGithub, addedLinear] = await Promise.all([
            serverA.call<AddConnectionAccountResult>({
              op: "addOrRotateConnectionAccount",
              orgId,
              userId: "admin-cas",
              providerId: "github",
              secret: githubSecret,
            }),
            serverB.call<AddConnectionAccountResult>({
              op: "addOrRotateConnectionAccount",
              orgId,
              userId: "admin-cas",
              providerId: "linear",
              secret: linearSecret,
            }),
          ]);
          expect(addedGithub.account.providerId).toBe("github");
          expect(addedLinear.account.providerId).toBe("linear");
          // Confirm a real Vault KV v2 CAS conflict occurred and was retried cleanly.
          expect(vault.casConflicts()).toBeGreaterThanOrEqual(1);

          // Wave 2: second concurrent pair across Server A (Notion) and Server B (Cloudflare).
          await Promise.all([
            serverA.call<AddConnectionAccountResult>({
              op: "addOrRotateConnectionAccount",
              orgId,
              userId: "admin-cas",
              providerId: "notion",
              secret: notionSecret,
            }),
            serverB.call<AddConnectionAccountResult>({
              op: "addOrRotateConnectionAccount",
              orgId,
              userId: "admin-cas",
              providerId: "cloudflare",
              secret: cfSecret,
            }),
          ]);

          // Both servers see all 4 accounts in Connections/accounts.json and all 4 in Connections/registry.json.
          const [accountsOnA, accountsOnB, providersOnA, providersOnB, envOnA, envOnB] =
            await Promise.all([
              serverA.call<ConnectionAccountRecord[]>({ op: "listConnectionAccounts", orgId }),
              serverB.call<ConnectionAccountRecord[]>({ op: "listConnectionAccounts", orgId }),
              serverA.call<string[]>({ op: "listEnabledConnectionProviders", orgId }),
              serverB.call<string[]>({ op: "listEnabledConnectionProviders", orgId }),
              serverA.call<Record<string, string>>({
                op: "resolveConnectionProviderEnv",
                orgId,
              }),
              serverB.call<Record<string, string>>({
                op: "resolveConnectionProviderEnv",
                orgId,
              }),
            ]);

          const expectedProviders = ["cloudflare", "github", "linear", "notion"];
          expect(accountsOnA.map((a) => a.providerId).sort()).toEqual(expectedProviders);
          expect(accountsOnB.map((a) => a.providerId).sort()).toEqual(expectedProviders);
          expect(accountsOnA.every((a) => a.status === "connected")).toBe(true);
          expect(accountsOnB.every((a) => a.status === "connected")).toBe(true);

          expect([...providersOnA].sort()).toEqual(expectedProviders);
          expect([...providersOnB].sort()).toEqual(expectedProviders);

          // All 4 secrets survived in Vault and decrypt accurately on both servers.
          const expectedEnv = {
            CLAWQL_GITHUB_TOKEN: githubSecret,
            LINEAR_API_KEY: linearSecret,
            NOTION_API_TOKEN: notionSecret,
            CLAWQL_CLOUDFLARE_API_TOKEN: cfSecret,
          };
          expect(envOnA).toMatchObject(expectedEnv);
          expect(envOnB).toMatchObject(expectedEnv);

          // Generation counter bumped atomically for all 4 concurrent writes (zero lost bumps)
          // and Postgres holds zero secret values.
          const genRows = await queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "SELECT path, body FROM clawql_state WHERE home = $1 AND path = $2",
            params: [clusterKey, `orgs/${orgId}/Connections/secrets-generation.json`],
          });
          expect(genRows.rows).toHaveLength(1);
          const genBody = (genRows.rows[0] as { body: Record<string, unknown> }).body;
          expect(genBody.generation).toBe(4);

          const allTenantState = await queryStateAsRoleForTests({
            role: "tenant",
            orgId,
            sql: "SELECT path, body FROM clawql_state WHERE home = $1",
            params: [clusterKey],
          });
          const dump = JSON.stringify(allTenantState.rows);
          for (const secret of [githubSecret, linearSecret, notionSecret, cfSecret]) {
            expect(dump).not.toContain(secret);
          }
          expect(dump).not.toContain("clawql-conn-v1:");

          expect(
            (await listDiskFilesRecursive(homeA)).filter((p) => ALLOWLISTED_STATE_FILE_RE.test(p))
          ).toEqual([]);
          expect(await listDiskFilesRecursive(homeB)).toEqual([]);
        },
        {
          extraEnv: {
            VAULT_ADDR: vault.addr,
            VAULT_TOKEN: vault.token,
          },
        }
      );
    } finally {
      await vault.close();
    }
  }, 45_000);

  it("OPS-12: two servers make 1,000 changes to one store at the same time and none is lost", async () => {
    await withTwoServers(async ({ serverA, serverB }) => {
      const orgId = "org_two_srv_thousand";
      await serverA.call({
        op: "provisionOrg",
        orgId,
        adminUserId: "admin-thousand",
        adminEmail: "admin@thousand.test",
        memberUserId: "member-thousand",
        memberEmail: "member@thousand.test",
      });
      const issue = async (server: typeof serverA, label: string) => {
        let next = 0;
        const worker = async () => {
          while (next < 500) {
            const name = `${label}-${next++}`;
            await server.call({ op: "issueApiKey", orgId, subjectId: "admin", name, scope: ["search"] });
          }
        };
        await Promise.all(Array.from({ length: 5 }, worker));
      };
      await Promise.all([issue(serverA, "a"), issue(serverB, "b")]);

      const expected = ["a", "b"].flatMap((label) =>
        Array.from({ length: 500 }, (_, index) => `${label}-${index}`)
      );
      for (const server of [serverA, serverB]) {
        const { keys } = await server.call<{ keys: { name: string }[] }>({
          op: "listApiKeys",
          orgId,
        });
        expect(keys.map((key) => key.name).sort()).toEqual([...expected].sort());
      }
    });
  }, 180_000);

  it("delivers encrypted live preview frames across two servers via UNLOGGED clawql_preview_frames, deletes on close, enforces owner/org RLS, and expires after 30s (T42d)", async () => {
    await withTwoServers(async ({ serverA, serverB, homeA, homeB, clusterKey }) => {
      const orgA = "org_two_srv_preview_a";
      const orgB = "org_two_srv_preview_b";
      const ownerUserId = "user_preview_owner";
      const otherMemberId = "user_preview_other_member";
      const runnerId = "rnr_0123456789abcdef";
      const sessionId = "acs_two_srv_preview_1";

      const frame1Bytes = Buffer.from("LIVE_TWO_SERVER_PREVIEW_JPEG_MARKER_1", "utf8");
      const frame2Bytes = Buffer.from("LIVE_TWO_SERVER_PREVIEW_JPEG_MARKER_2", "utf8");
      const baseNowMs = Date.now();

      // 1. Server A receives live preview frame 1 from runner.
      const stored1 = await serverA.call<boolean>({
        op: "rememberPreviewFrame",
        orgId: orgA,
        sessionId,
        runnerId,
        ownerUserId,
        previewId: "prv_two_srv",
        frameSeq: 1,
        dataBase64: frame1Bytes.toString("base64"),
        sha256: "1".repeat(64),
        width: 1280,
        height: 800,
        url: "http://127.0.0.1:4173/",
        title: "Live App",
        nowMs: baseNowMs,
        ttlMs: 30_000,
      });
      expect(stored1).toBe(true);

      // 2. Verify table is UNLOGGED, holds 1 encrypted row (zero plaintext), and clawql_state + disks have 0 frame data!
      const tableMeta = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT relpersistence FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'clawql_preview_frames'",
      });
      expect((tableMeta.rows[0] as { relpersistence?: string })?.relpersistence).toBe("u");

      const rawRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT encrypted_payload, frame_seq FROM public.clawql_preview_frames WHERE home = $1 AND org_id = $2 AND session_id = $3",
        params: [clusterKey, orgA, sessionId],
      });
      expect(rawRows.rows).toHaveLength(1);
      const rawEncrypted = String(
        (rawRows.rows[0] as { encrypted_payload?: string })?.encrypted_payload ?? ""
      );
      expect(rawEncrypted.startsWith("clawql-conn-v1:")).toBe(true);
      expect(rawEncrypted).not.toContain("LIVE_TWO_SERVER_PREVIEW_JPEG_MARKER_1");

      const stateRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT path FROM clawql_state WHERE home = $1 AND body::text LIKE '%LIVE_TWO_SERVER_PREVIEW_JPEG_MARKER%'",
        params: [clusterKey],
      });
      expect(stateRows.rows).toHaveLength(0);
      expect(await listDiskFilesRecursive(homeA)).toEqual([]);
      expect(await listDiskFilesRecursive(homeB)).toEqual([]);

      // 3. Server B serves frame 1 to the thread owner with exact bytes!
      const readOnB = await serverB.call<{
        readonly frameSeq: number;
        readonly sha256: string;
        readonly dataBase64: string;
        readonly url: string | null;
      } | null>({
        op: "readPreviewFrame",
        orgId: orgA,
        sessionId,
        actorUserId: ownerUserId,
        runnerId,
        nowMs: baseNowMs + 5_000,
      });
      expect(readOnB).not.toBeNull();
      expect(readOnB!.frameSeq).toBe(1);
      expect(readOnB!.sha256).toBe("1".repeat(64));
      expect(Buffer.from(readOnB!.dataBase64, "base64").toString("utf8")).toBe(
        "LIVE_TWO_SERVER_PREVIEW_JPEG_MARKER_1"
      );

      // 4. Server B refuses another member AND refuses another org (tenant RLS)!
      const deniedMember = await serverB.call<unknown>({
        op: "readPreviewFrame",
        orgId: orgA,
        sessionId,
        actorUserId: otherMemberId,
        runnerId,
        nowMs: baseNowMs + 5_000,
      });
      expect(deniedMember).toBeNull();

      const deniedOrgB = await serverB.call<unknown>({
        op: "readPreviewFrame",
        orgId: orgB,
        sessionId,
        actorUserId: ownerUserId,
        runnerId,
        nowMs: baseNowMs + 5_000,
      });
      expect(deniedOrgB).toBeNull();

      // 5. Upsert overwrites the single row with frame 2 (still exactly 1 row!).
      await serverA.call<boolean>({
        op: "rememberPreviewFrame",
        orgId: orgA,
        sessionId,
        runnerId,
        ownerUserId,
        previewId: "prv_two_srv",
        frameSeq: 2,
        dataBase64: frame2Bytes.toString("base64"),
        sha256: "2".repeat(64),
        width: 1280,
        height: 800,
        url: "http://127.0.0.1:4173/updated",
        title: "Live App 2",
        nowMs: baseNowMs + 1_000,
        ttlMs: 30_000,
      });
      const afterUpsertRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT frame_seq FROM public.clawql_preview_frames WHERE home = $1 AND org_id = $2",
        params: [clusterKey, orgA],
      });
      expect(afterUpsertRows.rows).toHaveLength(1);
      expect((afterUpsertRows.rows[0] as { frame_seq: number }).frame_seq).toBe(2);

      // 6. Expired (> 30s) frame is unreadable on Server B and purged automatically by the periodic sweeper!
      const expiredOnB = await serverB.call<unknown>({
        op: "readPreviewFrame",
        orgId: orgA,
        sessionId,
        actorUserId: ownerUserId,
        runnerId,
        nowMs: baseNowMs + 35_000,
      });
      expect(expiredOnB).toBeNull();
      // Cross-org periodic sweeper (no orgId passed) purges expired rows via clawql_delete_expired_preview_frames!
      const swept = await serverB.call<{ readonly expiredPreviewFrames: number }>({
        op: "sweepExpiredRunnerCommands",
        nowIso: new Date(baseNowMs + 35_000).toISOString(),
      });
      expect(swept.expiredPreviewFrames).toBeGreaterThanOrEqual(1);
      const afterSweepRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT 1 FROM public.clawql_preview_frames WHERE home = $1 AND org_id = $2",
        params: [clusterKey, orgA],
      });
      expect(afterSweepRows.rows).toHaveLength(0);

      // 7. Store again on Server A, then preview.close clears immediately -> 0 rows!
      await serverA.call<boolean>({
        op: "rememberPreviewFrame",
        orgId: orgA,
        sessionId,
        runnerId,
        ownerUserId,
        previewId: "prv_two_srv",
        frameSeq: 3,
        dataBase64: frame2Bytes.toString("base64"),
        sha256: "3".repeat(64),
        width: 1280,
        height: 800,
        url: "http://127.0.0.1:4173/",
        title: "Live App 3",
        nowMs: baseNowMs + 40_000,
        ttlMs: 30_000,
      });
      await serverB.call({
        op: "clearPreviewFrame",
        orgId: orgA,
        sessionId,
      });
      const afterCloseRows = await queryStateAsRoleForTests({
        role: "tenant",
        orgId: orgA,
        sql: "SELECT 1 FROM public.clawql_preview_frames WHERE home = $1 AND org_id = $2",
        params: [clusterKey, orgA],
      });
      expect(afterCloseRows.rows).toHaveLength(0);
    });
  }, 45_000);
});

describe.skipIf(!dbUrl)("T40 approvals for a customer's computer across two console servers", () => {
  const ORG = "org_two_srv_approve";
  const saved: Record<string, string | undefined> = {};
  const closers: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    for (const [key, fallback] of [
      ["CLAWQL_STATE_SYSTEM_DATABASE_URL", defaultSystemDbUrl],
      ["CLAWQL_STATE_DATABASE_ADMIN_URL", defaultAdminDbUrl],
    ] as const) {
      saved[key] = process.env[key];
      process.env[key] = process.env[key] ?? fallback;
    }
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await resetStatePostgresPoolForTests();
  });

  afterAll(async () => {
    await releaseStatePostgresTestLock();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * Two console processes behind one address, and a computer that connects to
   * that address with the published runner client.
   */
  async function startCloud() {
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    const stub = await startSupabaseStub();
    closers.push(() => stub.close());
    stub.users.set("tok-owner", {
      id: "user-owner",
      email: "owner@example.test",
      app_metadata: { role: "Member", org_id: ORG, org_name: "Two servers" },
      user_metadata: {},
    });
    const cluster = await createTwoServerCluster({
      dbUrl: dbUrl!,
      systemDbUrl: process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL!,
      adminDbUrl: process.env.CLAWQL_STATE_DATABASE_ADMIN_URL!,
      extraEnv: {
        NODE_ENV: "development",
        CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE: "managed",
        NEXT_PUBLIC_SUPABASE_URL: stub.baseUrl,
        NEXT_PUBLIC_SUPABASE_ANON_KEY: stub.anonKey,
        CLAWQL_E2E_HARNESS: "1",
        CLAWQL_RUNNER_COMMAND_WAIT_MS: "40",
      },
    });
    closers.push(() => cluster.close());
    await cluster.serverA.call({
      op: "provisionOrg",
      orgId: ORG,
      adminUserId: "admin-1",
      adminEmail: "admin@example.test",
      memberUserId: "user-owner",
      memberEmail: "owner@example.test",
    });

    const up = [cluster.serverA, cluster.serverB];
    let turn = 0;
    const balancer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const headers = Object.fromEntries(
          Object.entries(req.headers).filter((row): row is [string, string] => {
            return typeof row[1] === "string";
          })
        );
        const target = up[turn++ % up.length]!;
        target
          .call<{ status: number; body: string }>({
            op: "route",
            method: req.method === "POST" ? "POST" : "GET",
            path: req.url ?? "/",
            headers,
            ...(req.method === "POST" ? { body: Buffer.concat(chunks).toString("utf8") } : {}),
          })
          .then(
            (answer) => {
              res.writeHead(answer.status, { "content-type": "application/json" });
              res.end(answer.body);
            },
            () => {
              res.writeHead(503);
              res.end("{}");
            }
          );
      });
    });
    await new Promise<void>((resolve) => balancer.listen(0, "127.0.0.1", resolve));
    closers.push(async () => {
      balancer.closeAllConnections();
      await new Promise((resolve) => balancer.close(resolve));
    });
    const address = balancer.address();
    if (!address || typeof address === "string") throw new Error("no port");

    const scratch = await mkdtemp(join(tmpdir(), "clawql-two-server-computer-"));
    closers.push(() => rm(scratch, { recursive: true, force: true }));
    const computer = await setUpComputer({
      scratch,
      cloudUrl: `http://127.0.0.1:${address.port}`,
      options: {
        turns: {
          ask: `
            const option = await ask("Save notes.txt", { path: "notes.txt" });
            if (option === "allow-once") fs.appendFileSync("notes.txt", "written\\n");
            say("answer " + option);
          `,
        },
      },
      pair: async (label) => {
        const issued = await cluster.serverA.call<{ code: string }>({
          op: "issuePairingCode",
          orgId: ORG,
          ownerUserId: "user-owner",
        });
        return cluster.serverB.call({
          op: "consumePairingCode",
          code: issued.code,
          label,
          platform: "darwin",
          runnerVersion: "8.0.0",
        });
      },
    });
    closers.push(() => computer.disconnect());
    computer.connect();

    const request = async (
      server: TwoServerCluster["serverA"],
      method: "GET" | "POST",
      path: string,
      body?: Record<string, unknown>
    ) => {
      const answer = await server.call<{ status: number; body: string }>({
        op: "route",
        method,
        path: `/api/managed/agent-chat${path}`,
        headers: {
          authorization: "Bearer tok-owner",
          "content-type": "application/json",
          host: "127.0.0.1:3040",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: answer.status, body: JSON.parse(answer.body) as Record<string, unknown> };
    };
    const thread = async (server: TwoServerCluster["serverA"], id: string) => {
      const read = await request(server, "GET", `?sessionId=${id}`);
      expect(read.status, JSON.stringify(read.body)).toBe(200);
      return read.body.session as AgentChatSession;
    };
    /** A thread on the computer that waits for a person, started on server A. */
    const park = async () => {
      await waitFor("the computer to appear online", async () => {
        const listed = await request(cluster.serverA, "GET", "");
        return (listed.body.providers as { id: string; available: boolean }[]).some(
          (row) => row.id === "opencode" && row.available
        );
      });
      const sent = await request(cluster.serverA, "POST", "", {
        prompt: "run:ask",
        providerId: "opencode",
        modelId: "Agent default",
        runnerId: computer.runnerId,
        projectId: PROJECT_ID,
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const { id } = sent.body.session as AgentChatSession;
      return waitFor("the agent to ask", async () => {
        const row = await thread(cluster.serverA, id);
        return row.status === "waiting_approval" && row.pendingPermission ? row : null;
      });
    };
    const allow = (server: TwoServerCluster["serverA"], row: AgentChatSession) =>
      request(server, "POST", "", {
        action: "decide_permission",
        permissionId: row.pendingPermission?.id,
        decision: "allow-once",
        argumentDigest: row.pendingPermission?.argumentDigest,
      });
    const records = async (server: TwoServerCluster["serverA"], row: AgentChatSession) =>
      (
        await server.call<ManagedAuditChainRecord[]>({ op: "loadAuditChainRecords", orgId: ORG })
      ).filter((item) => item.outcome.includes(row.pendingPermission?.id ?? "?"));
    const answers = () => computer.agentLog().filter((item) => item.event === "answer");
    const notes = (row: AgentChatSession) =>
      readFileSync(join(computer.worktree(row.id), "notes.txt"), "utf8");
    return { cluster, up, computer, thread, park, allow, records, answers, notes };
  }

  it("ACG-17 applies two allows at the same moment on two servers once, with one audit record", async () => {
    const cloud = await startCloud();
    const { serverA, serverB } = cloud.cluster;
    for (let round = 0; round < 3; round += 1) {
      const waiting = await cloud.park();
      const results = await Promise.all([
        cloud.allow(serverA, waiting),
        cloud.allow(serverB, waiting),
      ]);
      expect(results.map((row) => row.status).sort()).not.toEqual([200, 200]);
      expect(results.filter((row) => row.status === 200)).toHaveLength(1);
      await waitFor("the turn to finish", async () => {
        return (await cloud.thread(serverB, waiting.id)).status === "idle";
      });
      expect(await cloud.records(serverA, waiting)).toHaveLength(1);
      expect(cloud.answers()).toHaveLength(round + 1);
      expect(cloud.notes(waiting)).toBe("written\n");
    }
  }, 120_000);

  it("ACG-11 delivers an approval from the second server once, after the first server stopped", async () => {
    const cloud = await startCloud();
    const { serverA, serverB } = cloud.cluster;
    const waiting = await cloud.park();

    cloud.up.splice(0, cloud.up.length, serverB);
    await serverA.close();
    await expect(serverA.call({ op: "ping" })).rejects.toThrow();
    expect((await cloud.thread(serverB, waiting.id)).status).toBe("waiting_approval");

    expect((await cloud.allow(serverB, waiting)).status).toBe(200);
    expect((await cloud.allow(serverB, waiting)).status).not.toBe(200);
    const finished = await waitFor("the turn to finish", async () => {
      const row = await cloud.thread(serverB, waiting.id);
      return row.status === "idle" ? row : null;
    });
    expect(finished.messages.map((row) => row.text)).toContain("answer allow-once");
    expect(cloud.answers()).toEqual([expect.objectContaining({ option: "allow-once" })]);
    expect(cloud.notes(waiting)).toBe("written\n");
    expect(await cloud.records(serverB, waiting)).toHaveLength(1);
  }, 120_000);

  it("ACG-11 says that the turn ended when the runner itself was restarted, and applies nothing", async () => {
    const cloud = await startCloud();
    const { serverB } = cloud.cluster;
    const waiting = await cloud.park();
    await cloud.computer.disconnect();
    cloud.computer.connect();

    const ended = await waitFor("the thread to say so", async () => {
      const row = await cloud.thread(serverB, waiting.id);
      return row.status === "blocked" ? row : null;
    });
    expect(ended.reason).toBe("The runner restarted. This session did not continue.");
    expect(ended.messages.at(-1)?.text).toBe(ended.reason);
    await cloud.allow(serverB, waiting);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(cloud.answers()).toEqual([]);
    expect(() => cloud.notes(waiting)).toThrow();
  }, 120_000);
});
