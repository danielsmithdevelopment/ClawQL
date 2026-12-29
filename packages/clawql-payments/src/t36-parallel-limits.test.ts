/** T36 attacks on limits: many requests at once, each trying to use the last unit. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Layer, ManagedRuntime } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCreditAccount, holdCredits, settleTopupByPaymentIntent } from "./credits/ledger.js";
import { createOrg, getOrg, inviteOrgMember } from "./credits/org.js";
import { acceptTeamInvite, createTeamInvite } from "./credits/team-invites.js";
import { reserveOrgDocument } from "./plans/org-plan-limits.js";
import { createUsageStore } from "./plans/usage.js";
import { resetPaymentsEffectRuntimeForTests } from "./runtime/payments-effect-runtime.js";
import { createMemoryOutboundSpendCounterLayer } from "./x402/outbound/counters.js";
import { runOutboundX402PayBatchEffect } from "./x402/outbound/pay-batch.js";
import {
  createMemoryOutboundPolicyStoreLayer,
  OutboundPolicyStoreService,
} from "./x402/outbound/policy-store.js";
import { createX402SignerLayer } from "./x402/outbound/signer-service.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "t36-limits-"));
  env = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_HOSTED_MODE: "1",
    CLAWQL_MANAGED_HOSTING: "1",
    CLAWQL_CONSOLE_ORIGIN: "https://console.example.test",
    CLAWQL_PAYMENTS_AUDIT_STORE: "memory",
    CLAWQL_PRICE_FILE: fileURLToPath(new URL("./plans/stripe-prices.test.json", import.meta.url)),
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  resetPaymentsEffectRuntimeForTests();
  await createOrg(
    {
      orgId: "acme",
      billingAdminTenantId: "boss",
      billingAdminEmail: "boss@acme.test",
      planId: "clock-small",
      seatLimit: 3,
    },
    env
  );
});

afterEach(async () => {
  resetPaymentsEffectRuntimeForTests();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

async function fulfilled<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(work);
  return results.flatMap((row) => (row.status === "fulfilled" ? [row.value] : []));
}

const twenty = Array.from({ length: 20 }, (_, i) => i);

describe("documents and storage", () => {
  const usage = async () =>
    createUsageStore(env).getUsage((await getOrg("acme", env))!.poolTenantId);

  it("20 uploads at once use 3 documents on a 3 document plan, and no more", async () => {
    const done = await fulfilled(
      twenty.map(() => reserveOrgDocument({ orgId: "acme", memoryMb: 1, env }))
    );
    expect(done).toHaveLength(3);
    expect(await usage()).toMatchObject({ documents: 3, memoryMbStored: 3 });
  });

  it("a storage refusal uses no document, and a failed upload gives both back", async () => {
    await expect(reserveOrgDocument({ orgId: "acme", memoryMb: 5, env })).rejects.toThrow(
      "memory_mb limit reached"
    );
    expect(await usage()).toMatchObject({ documents: 0, memoryMbStored: 0 });
    const giveBack = await reserveOrgDocument({ orgId: "acme", memoryMb: 4, env });
    expect(await usage()).toMatchObject({ documents: 1, memoryMbStored: 4 });
    await giveBack();
    expect(await usage()).toMatchObject({ documents: 0, memoryMbStored: 0 });
  });
});

describe("seats", () => {
  const invite = (i: number) =>
    createTeamInvite(
      { orgId: "acme", actorTenantId: "boss", email: `p${i}@acme.test`, orgRole: "member" },
      env
    );
  const active = async () =>
    (await getOrg("acme", env))!.members.filter((m) => m.status === "active").length;

  it("20 invitations at once leave room for the plan's seats only", async () => {
    expect(await fulfilled(twenty.map(invite))).toHaveLength(2);
  });

  it("20 people added at once fill the seats and no more", async () => {
    const added = await fulfilled(
      twenty.map((i) =>
        inviteOrgMember(
          {
            orgId: "acme",
            actorTenantId: "boss",
            email: `p${i}@acme.test`,
            allocationRoleId: "employee",
            orgRole: "member",
          },
          env
        )
      )
    );
    expect(added).toHaveLength(2);
    expect(await active()).toBe(3);
  });

  it("one invitation accepted 10 times at once adds one person", async () => {
    const { token } = await invite(1);
    const accepted = await fulfilled(
      twenty
        .slice(0, 10)
        .map((i) =>
          acceptTeamInvite(
            { token, acceptorTenantId: `person_${i}`, acceptorEmail: "p1@acme.test" },
            env
          )
        )
    );
    expect(accepted).toHaveLength(1);
    expect(await active()).toBe(2);
  });

  it("an invitation cannot be accepted once the seats were filled another way", async () => {
    const { token } = await invite(1);
    for (const i of [2, 3]) {
      await inviteOrgMember(
        {
          orgId: "acme",
          actorTenantId: "boss",
          email: `p${i}@acme.test`,
          allocationRoleId: "employee",
          orgRole: "member",
        },
        env
      );
    }
    await expect(
      acceptTeamInvite({ token, acceptorTenantId: "person_1", acceptorEmail: "p1@acme.test" }, env)
    ).rejects.toThrow("seat limit reached");
    expect(await active()).toBe(3);
  });
});

describe("credits", () => {
  it("20 calls at once cannot spend more than the balance", async () => {
    await settleTopupByPaymentIntent(
      { tenantId: "acme-pool", paymentIntentId: "pi_1", amountCents: 100 },
      env
    );
    const held = await fulfilled(
      twenty.map((i) =>
        holdCredits({ tenantId: "acme-pool", amountCents: 25, idempotencyKey: `call-${i}` }, env)
      )
    );
    expect(held).toHaveLength(4);
    expect((await getCreditAccount("acme-pool", env)).balanceCents).toBe(0);
  });
});

describe("money an agent sends (x402)", () => {
  const terms = {
    scheme: "exact",
    network: "eip155:8453",
    amount: "5000",
    asset: "0xusdc",
    payTo: "0xpayee",
  };

  async function pay(sessions: readonly string[], caps: { day: string; session: string }) {
    const runtime = ManagedRuntime.make(
      Layer.mergeAll(
        createMemoryOutboundPolicyStoreLayer(),
        createMemoryOutboundSpendCounterLayer(),
        createX402SignerLayer({ mode: "dry-run", dryRunPayerAddress: "0xpayer" })
      )
    );
    await runtime.runPromise(
      Effect.gen(function* () {
        const store = yield* OutboundPolicyStoreService;
        const accepted = yield* store.acceptPolicy("acme", {
          hostsAllowlist: ["api.example.com"],
          payToAllowlist: ["0xpayee"],
          networksAllowlist: ["eip155:8453"],
          assetsAllowlist: ["0xusdc"],
          maxUsdcPerCall: "0.005",
          maxUsdcPerDay: caps.day,
          maxUsdcPerSession: caps.session,
          humanApprovalAboveUsdc: "0.01",
          requireDocumentedJustification: true,
          documentedJustificationId: "ticket-1",
        });
        yield* store.markOutboundEnabled("acme", accepted.versionId);
      })
    );
    let paid = 0;
    await Promise.all(
      sessions.map((sessionId) =>
        runtime.runPromise(
          runOutboundX402PayBatchEffect({
            tenantId: "acme",
            agentId: "agent",
            sessionId,
            resourceUrl: "https://api.example.com/r",
            env: { CLAWQL_PAYMENTS_OUTBOUND: "1" },
            fetchImpl: async (_url, init) => {
              if (new Headers(init?.headers).has("PAYMENT-SIGNATURE")) {
                paid += 1;
                return new Response("ok");
              }
              return new Response(JSON.stringify({ x402Version: 2, accepts: [terms] }), {
                status: 402,
              });
            },
          })
        )
      )
    );
    await runtime.dispose();
    return paid;
  }

  it("20 payments at once in one session stop at the session cap", async () => {
    expect(
      await pay(
        twenty.map(() => "one"),
        { day: "1", session: "0.02" }
      )
    ).toBe(4);
  });

  it("a new session does not start a new day: 20 sessions share one day cap", async () => {
    expect(
      await pay(
        twenty.map((i) => `session-${i}`),
        { day: "0.02", session: "0.02" }
      )
    ).toBe(4);
  });
});
