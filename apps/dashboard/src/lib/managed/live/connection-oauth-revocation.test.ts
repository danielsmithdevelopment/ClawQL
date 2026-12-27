/**
 * T35 Decision 11 — best-effort upstream OAuth revocation for Google, GitHub,
 * and Slack on single-connection disconnect and org deletion.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { ProvisionOrgService, resetOrgCreditsForTests } from "clawql-payments";
import { runPaymentsEffect } from "clawql-payments/plugin";
import { afterEach, describe, expect, it } from "vitest";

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

async function makeAdminSessionAndEnv(orgId: string): Promise<{
  env: NodeJS.ProcessEnv;
  session: ManagedSession;
  home: string;
}> {
  const home = await mkdtemp(join(tmpdir(), "clawql-oauth-revoke-"));
  tempDirs.push(home);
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
        orgName: "Revoke Co",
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
    orgName: "Revoke Co",
    userId: "usr_admin",
    email: "admin@revoke.example",
    displayName: "Admin",
    role: "Org admin",
    accessToken: "mock-token",
  };
  return { env, session, home };
}

describe("upstream OAuth token revocation (T35 Decision 11)", () => {
  it("calls Google, GitHub, and Slack revocation endpoints with the expected methods and headers", async () => {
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

    expect(calls[1]?.url).toBe("https://api.github.com/applications/gh_cid/grant");
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.auth).toMatch(/^Basic /);

    expect(calls[2]?.url).toBe("https://slack.com/api/auth.revoke");
    expect(calls[2]?.method).toBe("POST");
    expect(calls[2]?.auth).toBe("Bearer xoxb-slack-token");
  });

  it("still deletes local connection secrets cleanly when upstream revocation fails and returns clear warnings", async () => {
    const { env, session, home } = await makeAdminSessionAndEnv("org_rev_fail");

    const added = await Effect.runPromise(
      addOrRotateConnectionAccountEffect({
        session,
        providerId: "slack",
        secret: "xoxb-live-secret-9999",
        handle: "Acme Slack",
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

  it("revokes all org OAuth tokens best-effort before org delete and collects per-provider warnings", async () => {
    const { env, session } = await makeAdminSessionAndEnv("org_rev_bulk");
    const envWithoutGhCreds: NodeJS.ProcessEnv = {
      ...env,
      CLAWQL_OAUTH_GITHUB_CLIENT_ID: "",
      CLAWQL_OAUTH_GITHUB_CLIENT_SECRET: "",
    };

    await Effect.runPromise(
      upsertOAuthConnectionAccountEffect({
        session,
        providerId: "slack",
        token: {
          accessToken: "xoxp-user-token-12345",
          tokenType: "Bearer",
          obtainedAtMs: Date.now(),
        },
        env: envWithoutGhCreds,
      })
    );
    await Effect.runPromise(
      addOrRotateConnectionAccountEffect({
        session,
        providerId: "github",
        secret: "gho_org_token_987654321",
        env: envWithoutGhCreds,
      })
    );

    const bulk = await Effect.runPromise(
      revokeAllOrgUpstreamOAuthTokensBestEffortEffect({
        orgId: session.orgId,
        env: envWithoutGhCreds,
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      })
    );
    expect(bulk.revokedCount).toBe(1); // Slack succeeded
    expect(bulk.warnings).toHaveLength(1); // GitHub lacked OAuth client creds -> clear manual warning
    expect(bulk.warnings[0]?.providerId).toBe("github");
  });
});
