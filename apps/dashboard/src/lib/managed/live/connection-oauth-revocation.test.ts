/**
 * T35 Decision 11 + Review Fix 4 — safe best-effort upstream OAuth revocation:
 * - ONLY revokes `authMethod === "oauth_code"` (NEVER pasted API keys / bot tokens)
 * - GitHub calls `DELETE /applications/{client_id}/token` (NEVER `/grant`)
 * - Google checks all other orgs and skips upstream revoke with a clear warning
 *   when another org still has the same Google account connected
 * - Failures NEVER prevent deleting local & Vault copies
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encryptConnectionSecret } from "clawql-auth";
import { Effect } from "effect";
import { ProvisionOrgService, resetOrgCreditsForTests } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  addOrRotateConnectionAccountEffect,
  listConnectionAccountsEffect,
  removeConnectionAccountEffect,
  upsertOAuthConnectionAccountEffect,
} from "@/lib/managed/live/connection-accounts";
import {
  revokeAllOrgUpstreamOAuthTokensBestEffortEffect,
  revokeUpstreamOAuthTokensBestEffortEffect,
} from "@/lib/managed/live/connection-oauth";
import type { ManagedSession } from "@/lib/managed/session";

const tempDirs: string[] = [];

afterEach(async () => {
  resetOrgCreditsForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeAdminSessionAndEnv(
  orgId: string,
  sharedHome?: string
): Promise<{
  env: NodeJS.ProcessEnv;
  session: ManagedSession;
  home: string;
}> {
  const home = sharedHome ?? (await mkdtemp(join(tmpdir(), "clawql-oauth-revoke-")));
  if (!sharedHome) tempDirs.push(home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_CREDITS_ENABLED: "1",
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_CONNECTION_SECRETS_KEY: "test-conn-secrets-key-32bytes-minimum!",
    CLAWQL_OAUTH_GITHUB_CLIENT_ID: "gh_client_123",
    CLAWQL_OAUTH_GITHUB_CLIENT_SECRET: "gh_secret_456",
  };
  await runPaymentsEffect(
    Effect.gen(function* () {
      const svc = yield* ProvisionOrgService;
      yield* svc.provisionOrg({
        orgName: `Org ${orgId}`,
        orgId,
        ownerEmail: "admin@revoke.example",
        planId: "internal",
        createdVia: "self_serve",
        billingMode: "credits_only",
        ownerMemberTenantId: "usr_admin",
        clawqlUserId: "usr_admin",
      });
    }),
    env
  );
  const session: ManagedSession = {
    mode: "mock",
    orgId,
    orgName: `Org ${orgId}`,
    userId: "usr_admin",
    email: "admin@revoke.example",
    displayName: "Admin",
    role: "Org admin",
    accessToken: "mock-token",
  };
  return { env, session, home };
}

describe("upstream OAuth token revocation (T35 Decision 11 + Review Fix 4)", () => {
  it("calls Google /revoke, GitHub /token (NEVER /grant), and Slack /auth.revoke for oauth_code accounts", async () => {
    const calls: Array<{ url: string; method: string; auth?: string; body?: string }> = [];
    const okFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (new URL(String(input)).hostname === "slack.com") {
        return new Response(JSON.stringify({ ok: true, revoked: true }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    };

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_OAUTH_GITHUB_CLIENT_ID: "gh_cid",
      CLAWQL_OAUTH_GITHUB_CLIENT_SECRET: "gh_sec",
    };

    const g = await Effect.runPromise(
      revokeUpstreamOAuthTokensBestEffortEffect({
        providerId: "google",
        accountId: "acc_g",
        authMethod: "oauth_code",
        plaintextSecret: JSON.stringify({
          kind: "oauth_token",
          token: { accessToken: "ya29.access", refreshToken: "1//refresh_tok" },
        }),
        env,
        fetchImpl: okFetch,
      })
    );
    expect(g.revoked).toBe(true);
    expect(g.warnings).toHaveLength(0);

    const gh = await Effect.runPromise(
      revokeUpstreamOAuthTokensBestEffortEffect({
        providerId: "github",
        accountId: "acc_gh",
        authMethod: "oauth_code",
        plaintextSecret: "gho_token_12345678",
        env,
        fetchImpl: okFetch,
      })
    );
    expect(gh.revoked).toBe(true);
    expect(gh.warnings).toHaveLength(0);

    const sl = await Effect.runPromise(
      revokeUpstreamOAuthTokensBestEffortEffect({
        providerId: "slack",
        accountId: "acc_sl",
        authMethod: "oauth_code",
        plaintextSecret: JSON.stringify({
          kind: "oauth_token",
          token: { accessToken: "xoxb-slack-token" },
        }),
        env,
        fetchImpl: okFetch,
      })
    );
    expect(sl.revoked).toBe(true);
    expect(sl.warnings).toHaveLength(0);

    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toContain("token=1%2F%2Frefresh_tok");

    // Review Fix 4: GitHub MUST use `/token`, NEVER `/grant`!
    expect(calls[1]?.url).toBe("https://api.github.com/applications/gh_cid/token");
    expect(calls[1]?.url).not.toContain("/grant");
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.auth).toMatch(/^Basic /);

    expect(calls[2]?.url).toBe("https://slack.com/api/auth.revoke");
    expect(calls[2]?.method).toBe("POST");
    expect(calls[2]?.auth).toBe("Bearer xoxb-slack-token");
  });

  it("Review Fix 4: NEVER revokes pasted API keys / bot tokens (authMethod !== oauth_code) on disconnect", async () => {
    const { env, session, home } = await makeAdminSessionAndEnv("org_pasted_slack");
    const added = await Effect.runPromise(
      addOrRotateConnectionAccountEffect({
        session,
        providerId: "slack",
        secret: "xoxb-pasted-bot-token-9999",
        handle: "Acme Pasted Bot",
        env,
      })
    );
    expect(added.account.authMethod).toBe("api_key");

    const upstreamCalls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      upstreamCalls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const removed = await Effect.runPromise(
      removeConnectionAccountEffect({
        session,
        accountId: added.account.id,
        env,
        fetchImpl: spyFetch,
      })
    );
    expect(removed.ok).toBe(true);
    expect(removed.upstreamRevocationWarnings).toBeUndefined();
    expect(upstreamCalls).toHaveLength(0);

    // Local copy is still deleted cleanly.
    expect(
      await Effect.runPromise(listConnectionAccountsEffect({ orgId: session.orgId, env }))
    ).toHaveLength(0);
    const secretsRaw = JSON.parse(
      await readFile(join(home, "orgs", session.orgId, "vault", "connection-secrets.json"), "utf8")
    ) as { secrets: Record<string, string> };
    expect(secretsRaw.secrets[added.account.id]).toBeUndefined();
  });

  it("still deletes local OAuth connection secrets cleanly when upstream revocation fails and returns clear warnings", async () => {
    const { env, session, home } = await makeAdminSessionAndEnv("org_rev_fail");

    const added = await Effect.runPromise(
      upsertOAuthConnectionAccountEffect({
        session,
        providerId: "slack",
        token: {
          accessToken: "xoxp-oauth-secret-9999",
          tokenType: "Bearer",
          obtainedAtMs: Date.now(),
        },
        handle: "Acme OAuth Slack",
        env,
      })
    );

    const failingFetch: typeof fetch = async () => {
      throw new Error("upstream network unreachable");
    };

    const removed = await Effect.runPromise(
      removeConnectionAccountEffect({
        session,
        accountId: added.account.id,
        env,
        fetchImpl: failingFetch,
      })
    );

    expect(removed.ok).toBe(true);
    expect(removed.upstreamRevocationWarnings).toHaveLength(1);
    expect(removed.upstreamRevocationWarnings?.[0]?.providerId).toBe("slack");
    expect(removed.upstreamRevocationWarnings?.[0]?.reason).toMatch(/network unreachable/);

    // Local metadata AND encrypted secret MUST be gone despite upstream failure!
    const remaining = await Effect.runPromise(
      listConnectionAccountsEffect({ orgId: session.orgId, env })
    );
    expect(remaining).toHaveLength(0);
    const secretsRaw = JSON.parse(
      await readFile(join(home, "orgs", session.orgId, "vault", "connection-secrets.json"), "utf8")
    ) as { secrets: Record<string, string> };
    expect(secretsRaw.secrets[added.account.id]).toBeUndefined();
  });

  it("Review Fix 4: skips upstream Google revocation with a clear warning when another org still has the same Google account connected", async () => {
    const orgA = await makeAdminSessionAndEnv("org_google_a");
    const orgB = await makeAdminSessionAndEnv("org_google_b", orgA.home);

    const seedGoogleOAuthAccount = async (
      orgId: string,
      accountId: string,
      refreshToken: string,
      env: NodeJS.ProcessEnv
    ) => {
      const orgHome = join(orgA.home, "orgs", orgId);
      await mkdir(join(orgHome, "Connections"), { recursive: true });
      await mkdir(join(orgHome, "vault"), { recursive: true });
      const now = new Date().toISOString();
      await seedState(
        join(orgHome, "Connections", "accounts.json"),
        {
          version: 1,
          accounts: [
            {
              id: accountId,
              connectionId: "google",
              providerId: "google",
              handle: "alice@shared.example",
              ownership: "org",
              authMethod: "oauth_code",
              lastFour: "orgA",
              status: "connected",
              createdAt: now,
              updatedAt: now,
              createdByUserId: "usr_admin",
            },
          ],
        },
        env
      );
      const cipher = encryptConnectionSecret(
        JSON.stringify({
          kind: "oauth_token",
          token: {
            accessToken: `ya29.${orgId}`,
            refreshToken,
            tokenType: "Bearer",
            obtainedAtMs: Date.now(),
          },
        }),
        env,
        { orgId, accountId }
      );
      await writeFile(
        join(orgHome, "vault", "connection-secrets.json"),
        JSON.stringify({ version: 1, secrets: { [accountId]: cipher } }),
        "utf8"
      );
    };

    await seedGoogleOAuthAccount("org_google_a", "acc_google_a", "1//shared_google_refresh_a", orgA.env);
    await seedGoogleOAuthAccount("org_google_b", "acc_google_b", "1//shared_google_refresh_b", orgB.env);

    const upstreamCalls: string[] = [];
    const spyFetch: typeof fetch = async (input) => {
      upstreamCalls.push(String(input));
      return new Response(null, { status: 204 });
    };

    const removedA = await Effect.runPromise(
      removeConnectionAccountEffect({
        session: orgA.session,
        accountId: "acc_google_a",
        env: orgA.env,
        fetchImpl: spyFetch,
      })
    );

    expect(removedA.ok).toBe(true);
    // Upstream Google revoke MUST NOT be called while org B still uses alice@shared.example!
    expect(upstreamCalls).toHaveLength(0);
    expect(removedA.upstreamRevocationWarnings).toHaveLength(1);
    expect(removedA.upstreamRevocationWarnings?.[0]?.providerId).toBe("google");
    expect(removedA.upstreamRevocationWarnings?.[0]?.reason).toMatch(/another organization/i);

    // Org A's local copy is gone, while Org B's copy remains untouched.
    expect(
      await Effect.runPromise(
        listConnectionAccountsEffect({ orgId: orgA.session.orgId, env: orgA.env })
      )
    ).toHaveLength(0);
    expect(
      await Effect.runPromise(
        listConnectionAccountsEffect({ orgId: orgB.session.orgId, env: orgB.env })
      )
    ).toHaveLength(1);

    // Now that Org A disconnected, revoking Org B calls Google upstream cleanly!
    const bulkB = await Effect.runPromise(
      revokeAllOrgUpstreamOAuthTokensBestEffortEffect({
        orgId: orgB.session.orgId,
        env: orgB.env,
        fetchImpl: spyFetch,
      })
    );
    expect(bulkB.revokedCount).toBe(1);
    expect(bulkB.warnings).toHaveLength(0);
    expect(upstreamCalls).toEqual(["https://oauth2.googleapis.com/revoke"]);
  });
});
