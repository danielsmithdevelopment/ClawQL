/**
 * T29 leftover stores live Postgres 16 integration tests.
 *
 * Verifies every newly converted store in `apps/dashboard/src/lib/managed/`,
 * `packages/clawql-payments`, and `packages/clawql-inference`:
 * - Writes to `clawql_state` under tenant RLS with zero local JSON files created.
 * - Shares state cleanly across two separate `CLAWQL_HOME` disks via `CLAWQL_STATE_HOME`.
 * - Serializes concurrent read-modify-write updates via `updateJsonObject` (zero lost updates).
 *
 * Skips cleanly when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireStatePostgresTestLock,
  releaseStatePostgresTestLock,
  resetStatePostgresPoolForTests,
  stateDatabaseUrl,
  truncateStateTableForTests,
} from "clawql-core";
import { createVirtualKey, listVirtualKeys, recordKeySpendEffect } from "clawql-inference";
import {
  creditAgentAccount,
  ensureAchTopupIntent,
  getAgentAccount,
  getCreatorPayoutPreference,
  getTaxProfile,
  setCreatorPayoutPreference,
  setTaxProfile,
} from "clawql-payments";
import { ensureMppStripeIntent } from "clawql-payments/mpp";
import {
  usageStoreLiveLayer,
  UsageStoreService,
  x402GateLiveLayer,
  X402GateService,
} from "clawql-payments/plugin";
import { Effect } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  enrollApproveCredentialEffect,
  listApproveCredentialsEffect,
  updateCredentialCounterEffect,
} from "@/lib/managed/approve-webauthn";
import { readProviderModels, rememberProviderModels } from "@/lib/managed/live/agent-chat-models";
import { readAgentChatUsage, recordAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";
import {
  assertConsoleDeviceSessionNotRevokedEffect,
  DEVICE_SESSION_COOKIE,
  endOtherConsoleSessionsEffect,
  loadOrInitConsoleSessionsEffect,
} from "@/lib/managed/live/console-sessions";
import { addManagedEvidenceEffect, listManagedEvidenceEffect } from "@/lib/managed/live/evidence";
import {
  loadLocalInferenceEffect,
  updateLocalInferenceEffect,
} from "@/lib/managed/live/local-inference-store";
import {
  eraseManagedMemorySubjectEffect,
  listManagedMemoryUploadsEffect,
} from "@/lib/managed/live/memory";
import {
  completePasskeyRecoveryEffect,
  requestPasskeyRecoveryEffect,
} from "@/lib/managed/live/passkey-recovery";
import { loadStoredSettingsEffect, saveManagedSettingsEffect } from "@/lib/managed/live/settings-save";
import {
  loadManagedUsageLimitsEffect,
  saveManagedUsageLimitsEffect,
} from "@/lib/managed/live/usage-limits";
import type { ManagedSession } from "@/lib/managed/session";

const dbUrl = stateDatabaseUrl();
const defaultSystemDbUrl =
  "postgres://clawql_state_system_login:clawql_state_system_login@127.0.0.1:5432/clawql_state";

function makeSession(orgId: string, userId = "usr_t29"): ManagedSession {
  return {
    mode: "supabase",
    userId,
    email: "t29@acme.test",
    displayName: "T29 Tester",
    orgId,
    orgName: "Acme T29",
    role: "admin",
    accessToken: "mock-access-token",
  };
}

describe.skipIf(!dbUrl)("T29 leftover stores on live Postgres 16", () => {
  const dirs: string[] = [];

  beforeAll(async () => {
    await acquireStatePostgresTestLock();
  }, 90_000);

  afterAll(async () => {
    await releaseStatePostgresTestLock();
  });

  afterEach(async () => {
    await resetStatePostgresPoolForTests();
    for (const d of dirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  async function makeTwoServerEnvs(): Promise<{
    readonly homeA: string;
    readonly homeB: string;
    readonly envA: NodeJS.ProcessEnv;
    readonly envB: NodeJS.ProcessEnv;
  }> {
    const homeA = await mkdtemp(join(tmpdir(), "clawql-t29-a-"));
    const homeB = await mkdtemp(join(tmpdir(), "clawql-t29-b-"));
    dirs.push(homeA, homeB);
    const cluster = `t29-cluster-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const base: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_STATE_DATABASE_URL: dbUrl!,
      CLAWQL_STATE_SYSTEM_DATABASE_URL:
        process.env.CLAWQL_STATE_SYSTEM_DATABASE_URL ?? defaultSystemDbUrl,
      CLAWQL_STATE_HOME: cluster,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_SUPPORT_RECOVERY_TOKEN: "support-token-t29-test",
      CLAWQL_PASSKEY_RECOVERY_HOLD_MS: "0",
    };
    await resetStatePostgresPoolForTests();
    await truncateStateTableForTests();
    return {
      homeA,
      homeB,
      envA: { ...base, CLAWQL_HOME: homeA },
      envB: { ...base, CLAWQL_HOME: homeB },
    };
  }

  it("shares webauthn credentials and passkey recovery across two servers with zero local files", async () => {
    const { homeA, homeB, envA, envB } = await makeTwoServerEnvs();
    const orgId = "org-t29-webauthn";

    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "usr_1",
          credentialId: "cred_1",
          publicKeyBase64Url: "cHVibGljLWtleS0x",
          counter: 1,
          label: "Key 1",
          orgId,
        },
        envA
      )
    );
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: "usr_1",
          credentialId: "cred_2",
          publicKeyBase64Url: "cHVibGljLWtleS0y",
          counter: 2,
          label: "Key 2",
          orgId,
        },
        envB
      )
    );

    await Effect.runPromise(updateCredentialCounterEffect("cred_1", 7, envB, orgId));
    const listedOnA = await Effect.runPromise(listApproveCredentialsEffect("usr_1", envA, orgId));
    expect(listedOnA.map((c) => `${c.credentialId}:${c.counter}`).sort()).toEqual([
      "cred_1:7",
      "cred_2:2",
    ]);

    const req = await Effect.runPromise(
      requestPasskeyRecoveryEffect({
        orgId,
        subjectId: "usr_1",
        subjectEmail: "usr1@acme.test",
        requestedBy: "admin@acme.test",
        reason: "Lost both hardware keys during travel",
        env: envA,
        nowMs: 1_000,
      })
    );
    const completed = await Effect.runPromise(
      completePasskeyRecoveryEffect({
        orgId,
        requestId: req.id,
        supportToken: "support-token-t29-test",
        env: envB,
        nowMs: 2_000,
      })
    );
    expect(completed.removed).toBe(2);
    expect(await Effect.runPromise(listApproveCredentialsEffect("usr_1", envA, orgId))).toEqual([]);

    await expect(
      access(join(homeA, "orgs", orgId, "Dashboard", "webauthn-credentials.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      access(join(homeB, "orgs", orgId, "Dashboard", "passkey-recovery.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shares console-sessions revocation across two servers with zero local files", async () => {
    const { homeA, envA, envB } = await makeTwoServerEnvs();
    const orgId = "org-t29-sessions";
    const session = makeSession(orgId, "usr_sess");

    const reqA = new Request("https://console.example/home", {
      headers: { "user-agent": "Mac OS" },
    });
    const first = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({ session, req: reqA, env: envA })
    );

    const reqB = new Request("https://console.example/home", {
      headers: { "user-agent": "Linux" },
    });
    const second = await Effect.runPromise(
      loadOrInitConsoleSessionsEffect({ session, req: reqB, env: envB })
    );
    expect(second.currentId).not.toBe(first.currentId);

    const reqBWithCookie = new Request("https://console.example/home", {
      headers: {
        "user-agent": "Linux",
        cookie: `${DEVICE_SESSION_COOKIE}=${second.currentId}`,
      },
    });
    const ended = await Effect.runPromise(
      endOtherConsoleSessionsEffect({ session, req: reqBWithCookie, env: envB })
    );
    expect(ended.ended).toBe(1);

    const reqAWithCookie = new Request("https://console.example/home", {
      headers: { cookie: `${DEVICE_SESSION_COOKIE}=${first.currentId}` },
    });
    await expect(
      Effect.runPromise(
        assertConsoleDeviceSessionNotRevokedEffect({ session, req: reqAWithCookie, env: envA })
      )
    ).rejects.toThrow(/Device session ended/);

    await expect(
      access(join(homeA, "orgs", orgId, "Dashboard", "console-sessions", "usr_sess.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes concurrent dashboard store updates across two servers via updateJsonObject", async () => {
    const { homeA, envA, envB } = await makeTwoServerEnvs();
    const orgId = "org-t29-dash";
    const session = makeSession(orgId);

    // Concurrent agent-chat-usage increments lose zero turns.
    await Promise.all([
      ...Array.from({ length: 10 }, () =>
        recordAgentChatUsage({
          orgId,
          sessionId: "sess_1",
          promptTokens: 5,
          completionTokens: 3,
          env: envA,
        })
      ),
      ...Array.from({ length: 10 }, () =>
        recordAgentChatUsage({
          orgId,
          sessionId: "sess_1",
          promptTokens: 5,
          completionTokens: 3,
          env: envB,
        })
      ),
    ]);
    const usage = await readAgentChatUsage(orgId, envB);
    expect(usage.sessions.find((r) => r.sessionId === "sess_1")).toMatchObject({
      turns: 20,
      promptTokens: 100,
      completionTokens: 60,
    });

    // Concurrent review-evidence attachments lose none.
    await Promise.all([
      addManagedEvidenceEffect({
        orgId,
        env: envA,
        attachment: {
          id: "att_a",
          reviewId: "rev_1",
          uri: "https://files.example/a.png",
          fileName: "a.png",
          mimeType: "image/png",
          source: "camera",
          capturedAtMs: 1,
        },
      }),
      addManagedEvidenceEffect({
        orgId,
        env: envB,
        attachment: {
          id: "att_b",
          reviewId: "rev_1",
          uri: "https://files.example/b.png",
          fileName: "b.png",
          mimeType: "image/png",
          source: "library",
          capturedAtMs: 2,
        },
      }),
    ].map((e) => Effect.runPromise(e)));
    const evidence = await Effect.runPromise(
      listManagedEvidenceEffect({ reviewId: "rev_1", orgId, env: envA })
    );
    expect(evidence.attachments.map((a) => a.id).sort()).toEqual(["att_a", "att_b"]);

    // Concurrent memory-erasure tombstones lose none.
    await Promise.all([
      Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          subject: "subject-alpha",
          acceptIrreversible: true,
          acceptAuditKept: true,
          orgId,
          env: envA,
        })
      ),
      Effect.runPromise(
        eraseManagedMemorySubjectEffect({
          subject: "subject-beta",
          acceptIrreversible: true,
          acceptAuditKept: true,
          orgId,
          env: envB,
        })
      ),
    ]);
    const uploads = await Effect.runPromise(listManagedMemoryUploadsEffect({ orgId, env: envA }));
    expect([...uploads.erasedSubjects].sort()).toEqual(["subject-alpha", "subject-beta"]);

    // Concurrent settings patches merge cleanly without losing sibling fields.
    await Promise.all([
      Effect.runPromise(
        saveManagedSettingsEffect({
          session,
          patch: { timeZone: "America/Los_Angeles" },
          env: envA,
        })
      ),
      Effect.runPromise(
        saveManagedSettingsEffect({
          session,
          patch: { idleTimeoutMinutes: 45 },
          env: envB,
        })
      ),
    ]);
    const settings = await Effect.runPromise(loadStoredSettingsEffect({ orgId, env: envA }));
    expect(settings).toMatchObject({
      timeZone: "America/Los_Angeles",
      idleTimeoutMinutes: 45,
    });

    // Usage limits, agent models, and local-inference updates share across Server A and B.
    await Effect.runPromise(
      saveManagedUsageLimitsEffect({ session, patch: { monthBudget: 500 }, env: envA })
    );
    expect(
      await Effect.runPromise(loadManagedUsageLimitsEffect({ orgId, env: envB }))
    ).toMatchObject({ monthBudget: 500 });

    await Promise.all([
      rememberProviderModels(orgId, "anthropic", ["claude-sonnet-4"], envA),
      rememberProviderModels(orgId, "openai", ["gpt-5"], envB),
    ]);
    expect(await readProviderModels(orgId, "anthropic", envB)).toEqual(["claude-sonnet-4"]);
    expect(await readProviderModels(orgId, "openai", envA)).toEqual(["gpt-5"]);

    await Promise.all([
      Effect.runPromise(
        updateLocalInferenceEffect({
          orgId,
          env: envA,
          change: (cur) => ({ ...cur, nodeName: "studio-node" }),
        })
      ),
      Effect.runPromise(
        updateLocalInferenceEffect({
          orgId,
          env: envB,
          change: (cur) => ({ ...cur, selectedModel: "qwen2.5-coder:32b" }),
        })
      ),
    ]);
    expect(await Effect.runPromise(loadLocalInferenceEffect({ orgId, env: envA }))).toMatchObject({
      nodeName: "studio-node",
      selectedModel: "qwen2.5-coder:32b",
    });

    await expect(
      access(join(homeA, "orgs", orgId, "Dashboard", "settings.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      access(join(homeA, "orgs", orgId, "Auth", "memory-erasure.json"))
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes converted clawql-payments and clawql-inference stores on Postgres 16", async () => {
    const { envA, envB } = await makeTwoServerEnvs();

    // Virtual keys spend increments lose zero updates across two servers.
    const created = await createVirtualKey({ team: "team-t29", label: "k1" }, envA);
    await Promise.all([
      ...Array.from({ length: 8 }, () =>
        Effect.runPromise(recordKeySpendEffect(created.key.id, 1, envA))
      ),
      ...Array.from({ length: 8 }, () =>
        Effect.runPromise(recordKeySpendEffect(created.key.id, 1, envB))
      ),
    ]);
    const vkKeys = await listVirtualKeys(envB);
    expect(vkKeys.find((k) => k.id === created.key.id)?.spentUsd).toBe(16);

    // Tax profiles & payout preferences concurrent writes preserve sibling keys.
    await Promise.all([
      setTaxProfile({ partyId: "party-a", taxForm: "1099nec", collected: true }, envA),
      setTaxProfile({ partyId: "party-b", taxForm: "none", collected: false }, envB),
    ]);
    expect((await getTaxProfile("party-a", envB))?.collected).toBe(true);
    expect((await getTaxProfile("party-b", envA))?.taxForm).toBe("none");

    await Promise.all([
      setCreatorPayoutPreference({ creatorId: "cr-a", method: "bank" }, envA),
      setCreatorPayoutPreference({ creatorId: "cr-b", method: "usdc" }, envB),
    ]);
    expect((await getCreatorPayoutPreference("cr-a", envB))?.method).toBe("bank");
    expect((await getCreatorPayoutPreference("cr-b", envA))?.method).toBe("usdc");

    // Agent compensation accounts concurrent credits lose zero cents.
    await Promise.all([
      ...Array.from({ length: 5 }, () =>
        creditAgentAccount({ agentId: "ag-1", creditsUsd: 2 }, envA)
      ),
      ...Array.from({ length: 5 }, () =>
        creditAgentAccount({ agentId: "ag-1", creditsUsd: 2 }, envB)
      ),
    ]);
    expect((await getAgentAccount("ag-1", envB))?.creditsUsd).toBe(20);

    // ACH/MPP intents, usage counters, and x402 gates serialize cleanly across two servers.
    await Promise.all([
      ensureAchTopupIntent(
        {
          durableId: "ach_a",
          tenantId: "t1",
          amountCents: 1000,
          customerId: "cus_1",
          idempotencyKey: "ik_a",
          createdAt: "2026-12-27T00:00:00.000Z",
          updatedAt: "2026-12-27T00:00:00.000Z",
        },
        envA
      ),
      ensureMppStripeIntent(
        {
          durableId: "mpp_b",
          tenantId: "t1",
          resource: "/v1/pay",
          amount: 500,
          currency: "usd",
          idempotencyKey: "ik_b",
          createdAt: "2026-12-27T00:00:00.000Z",
          updatedAt: "2026-12-27T00:00:00.000Z",
        },
        envB
      ),
    ]);

    const usageLayerA = usageStoreLiveLayer(envA);
    const usageLayerB = usageStoreLiveLayer(envB);
    await Promise.all([
      ...Array.from({ length: 5 }, () =>
        Effect.runPromise(
          Effect.flatMap(UsageStoreService, (s) => s.increment("tenant-u", "inference_calls", 1)).pipe(
            Effect.provide(usageLayerA)
          )
        )
      ),
      ...Array.from({ length: 5 }, () =>
        Effect.runPromise(
          Effect.flatMap(UsageStoreService, (s) => s.increment("tenant-u", "inference_calls", 1)).pipe(
            Effect.provide(usageLayerB)
          )
        )
      ),
    ]);
    const usageTotal = await Effect.runPromise(
      Effect.flatMap(UsageStoreService, (s) => s.getUsage("tenant-u")).pipe(
        Effect.provide(usageLayerB)
      )
    );
    expect(usageTotal.inferenceCalls).toBe(10);

    await Promise.all([
      Effect.runPromise(
        Effect.flatMap(X402GateService, (s) =>
          s.create({ resource: "/api/a", price: 0.01 })
        ).pipe(Effect.provide(x402GateLiveLayer(envA)))
      ),
      Effect.runPromise(
        Effect.flatMap(X402GateService, (s) =>
          s.create({ resource: "/api/b", price: 0.02 })
        ).pipe(Effect.provide(x402GateLiveLayer(envB)))
      ),
    ]);
    const gates = await Effect.runPromise(
      Effect.flatMap(X402GateService, (s) => s.list()).pipe(Effect.provide(x402GateLiveLayer(envA)))
    );
    expect(gates.map((g) => g.resource).sort()).toEqual(["/api/a", "/api/b"]);
  });
});
