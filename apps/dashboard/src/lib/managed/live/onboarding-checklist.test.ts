import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOrg,
  createTeamInvite,
  processStripeWebhookEvent,
  resetOrgCreditsForTests,
  resetOrgTeamInvitesForTests,
} from "clawql-payments";
import type Stripe from "stripe";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { enableConnectionProviderEffect } from "@/lib/managed/live/connection-accounts";
import { saveManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import { uploadManagedMemoryFileEffect } from "@/lib/managed/live/memory-upload";
import {
  loadManagedOnboardingChecklistEffect,
  setManagedOnboardingDismissedEffect,
} from "@/lib/managed/live/onboarding-checklist";
import { consumePairingCodeEffect, issuePairingCodeEffect } from "@/lib/managed/live/runners";
import type { ManagedSession } from "@/lib/managed/session";

const ORG_ID = "org_t34_onboard";

async function writeOrgOpenAiKey(home: string, orgId: string, openaiApiKey: string): Promise<void> {
  const dir = join(home, "orgs", orgId, "vault");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "providers.json"), JSON.stringify({ openaiApiKey }), "utf8");
}

describe("T34 first-run onboarding checklist (admin & member)", () => {
  let home = "";
  let env: NodeJS.ProcessEnv = {};

  const nowSec = Math.floor(Date.now() / 1000);
  const freshJwt = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "admin-1", auth_time: nowSec, iat: nowSec, exp: nowSec + 3600 })).toString("base64url")}.sig`;

  const adminSession: ManagedSession = {
    mode: "supabase",
    userId: "admin-1",
    email: "admin@onboard.test",
    displayName: "Admin User",
    role: "Billing admin",
    initials: "AU",
    orgId: ORG_ID,
    orgName: "Onboard Co",
    planLabel: "Team plan",
    accessToken: freshJwt,
  };

  const memberSession: ManagedSession = {
    mode: "supabase",
    userId: "member-1",
    email: "member@onboard.test",
    displayName: "Member User",
    role: "Member",
    initials: "MU",
    orgId: ORG_ID,
    orgName: "Onboard Co",
    planLabel: "Team plan",
  };

  const savedClawqlHome = process.env.CLAWQL_HOME;
  const savedCreditsEnabled = process.env.CLAWQL_CREDITS_ENABLED;
  const savedPriceFile = process.env.CLAWQL_PRICE_FILE;
  const testPriceFile = join(
    process.cwd(),
    "../../packages/clawql-payments/src/plans/stripe-prices.test.json"
  );

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-t34-onboard-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    process.env.CLAWQL_PRICE_FILE = testPriceFile;
    env = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_MANAGED_HOSTING: "1",
      CLAWQL_CREDITS_ENABLED: "1",
      CLAWQL_PRICE_FILE: testPriceFile,
      CLAWQL_CONSOLE_ORIGIN: "https://cloud.ontologiql.com",
      NODE_ENV: "test",
    };
    await resetOrgCreditsForTests(env);
    await resetOrgTeamInvitesForTests(env);
    await createOrg(
      {
        orgId: ORG_ID,
        billingAdminTenantId: "admin-1",
        billingAdminEmail: "admin@onboard.test",
        planId: "clock-small",
        stripeCustomerId: "cus_onboard_test",
        stripeSubscriptionId: "sub_onboard_test",
      },
      env
    );
    const nowUnix = Math.floor(Date.now() / 1000);
    await processStripeWebhookEvent(
      {
        id: "evt_onboard_sub_active",
        object: "event",
        type: "customer.subscription.created",
        created: nowUnix,
        data: {
          object: {
            id: "sub_onboard_test",
            object: "subscription",
            customer: "cus_onboard_test",
            status: "active",
            current_period_end: nowUnix + 30 * 86400,
            items: { data: [{ price: { id: "price_clock_small" } }] },
          },
        },
      } as unknown as Stripe.Event,
      { env }
    );
  });

  afterEach(async () => {
    if (savedClawqlHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = savedClawqlHome;
    if (savedCreditsEnabled === undefined) delete process.env.CLAWQL_CREDITS_ENABLED;
    else process.env.CLAWQL_CREDITS_ENABLED = savedCreditsEnabled;
    if (savedPriceFile === undefined) delete process.env.CLAWQL_PRICE_FILE;
    else process.env.CLAWQL_PRICE_FILE = savedPriceFile;
    await rm(home, { recursive: true, force: true });
  });

  it("starts with zero synthetic checks for a brand-new admin org and ticks every step from real state", async () => {
    const initial = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(initial.roleKind).toBe("admin");
    expect(initial.dismissed).toBe(false);
    expect(initial.totalCount).toBe(5);
    expect(initial.completedCount).toBe(0);
    expect(initial.canChatImmediately).toBe(false);
    expect(initial.items.map((i) => i.id)).toEqual([
      "model_or_computer",
      "document_policy",
      "upload_and_ask",
      "connect_tool",
      "invite_team",
    ]);
    // The document choice is under Data & privacy, not on the first Settings page.
    expect(initial.items.find((i) => i.id === "document_policy")?.href).toBe(
      "/settings?section=privacy"
    );
    // Ontologiql customer-facing wording: "computer", never "runner/node/host".
    for (const item of initial.items) {
      expect(item.done).toBe(false);
      expect(`${item.label} ${item.detail}`).not.toMatch(/\b(runner|node|host)\b/i);
    }

    // Step 1: Connect a computer OR add a model key.
    const issued = await Effect.runPromise(
      issuePairingCodeEffect({ orgId: ORG_ID, ownerUserId: "admin-1", env })
    );
    await Effect.runPromise(
      consumePairingCodeEffect({
        code: issued.code,
        label: "Admin MacBook",
        platform: "darwin",
        runnerVersion: "8.0.0",
        env,
      })
    );
    const afterComputer = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterComputer.items.find((i) => i.id === "model_or_computer")?.done).toBe(true);
    expect(afterComputer.completedCount).toBe(1);

    // Step 2: Choose where documents may go (T24).
    await Effect.runPromise(
      saveManagedDocumentDataPolicyEffect({
        session: adminSession,
        documents: "cloud_allowed",
        allowedProviders: ["openai"],
        env,
      })
    );
    const afterPolicy = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterPolicy.items.find((i) => i.id === "document_policy")?.done).toBe(true);
    expect(afterPolicy.completedCount).toBe(2);

    // Step 3: Upload a document AND ask a question (must require BOTH).
    await Effect.runPromise(
      uploadManagedMemoryFileEffect({
        session: adminSession,
        filename: "handbook.txt",
        bytes: Buffer.from("Company vacation policy is 20 days per year."),
        contentType: "text/plain",
        visibility: "org",
        env,
      })
    );
    const afterDocOnly = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterDocOnly.items.find((i) => i.id === "upload_and_ask")?.done).toBe(false);

    const baseThread = createAgentChatSession({
      title: "Policy question",
      codingAgent: null,
      providerId: "openai",
      providerLabel: "OpenAI",
      modelId: "gpt-4o-mini",
      createdByUserId: "admin-1",
    });
    const askedThread = appendAgentChatMessage(
      baseThread,
      "operator",
      "How many vacation days are in the handbook?"
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_ID,
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, askedThread),
          result: askedThread,
        }),
      })
    );
    const afterAsk = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterAsk.items.find((i) => i.id === "upload_and_ask")?.done).toBe(true);
    expect(afterAsk.completedCount).toBe(3);

    // Step 4: Connect a tool.
    await Effect.runPromise(
      enableConnectionProviderEffect({
        session: adminSession,
        providerId: "github",
        env,
      })
    );
    const afterTool = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterTool.items.find((i) => i.id === "connect_tool")?.done).toBe(true);
    expect(afterTool.completedCount).toBe(4);

    // Step 5: Invite the team.
    await createTeamInvite(
      {
        orgId: ORG_ID,
        actorTenantId: "admin-1",
        actorEmail: "admin@onboard.test",
        email: "teammate@onboard.test",
      },
      env
    );
    const afterInvite = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(afterInvite.items.find((i) => i.id === "invite_team")?.done).toBe(true);
    expect(afterInvite.completedCount).toBe(5);
    expect(afterInvite.allDone).toBe(true);

    // Dismissing persists for admin-1 without affecting member-1.
    await Effect.runPromise(
      setManagedOnboardingDismissedEffect({ session: adminSession, dismissed: true, env })
    );
    const dismissedAdmin = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    const undismissedMember = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: memberSession, env })
    );
    expect(dismissedAdmin.dismissed).toBe(true);
    expect(undismissedMember.dismissed).toBe(false);

    await Effect.runPromise(
      setManagedOnboardingDismissedEffect({ session: adminSession, dismissed: false, env })
    );
    const reopened = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: adminSession, env })
    );
    expect(reopened.dismissed).toBe(false);
  });

  it("gives a new member a shorter checklist and lets them chat immediately with zero setup when org has a model key", async () => {
    await writeOrgOpenAiKey(home, ORG_ID, "sk-org-live-model-key-123456");

    const memberChecklist = await Effect.runPromise(
      loadManagedOnboardingChecklistEffect({ session: memberSession, env })
    );
    expect(memberChecklist.roleKind).toBe("member");
    expect(memberChecklist.totalCount).toBe(3);
    expect(memberChecklist.canChatImmediately).toBe(true);
    expect(memberChecklist.items.map((i) => i.id)).toEqual([
      "start_chat",
      "upload_and_ask",
      "connect_computer",
    ]);
    expect(memberChecklist.items[0]?.detail).toMatch(/already has a model key/i);
    for (const item of memberChecklist.items) {
      expect(`${item.label} ${item.detail}`).not.toMatch(/\b(runner|node|host)\b/i);
    }

    // Prove the new member can send a real cloud-model chat turn immediately with zero setup!
    const fakeServer: Server = createServer((req, res) => {
      if (req.url?.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "Welcome to Ontologiql!" }, finish_reason: null }],
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        })}\n\n`
      );
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = fakeServer.address();
    if (!addr || typeof addr === "string") throw new Error("failed to bind fake model server");
    const chatEnv: NodeJS.ProcessEnv = {
      ...env,
      CLAWQL_OPENAI_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
    };

    try {
      const turn = await Effect.runPromise(
        sendAgentChatTurnEffect({
          orgId: ORG_ID,
          actor: memberSession.email,
          actorUserId: memberSession.userId,
          prompt: "Hello from a brand-new member!",
          providerId: "openai",
          modelId: "gpt-4o-mini",
          env: chatEnv,
        })
      );
      expect(turn.status).toBe("idle");
      expect(
        turn.messages.some(
          (m) => m.role === "agent" && m.text.includes("Welcome to Ontologiql!")
        )
      ).toBe(true);

      const updatedChecklist = await Effect.runPromise(
        loadManagedOnboardingChecklistEffect({ session: memberSession, env: chatEnv })
      );
      expect(updatedChecklist.items.find((i) => i.id === "start_chat")?.done).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) =>
        fakeServer.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
