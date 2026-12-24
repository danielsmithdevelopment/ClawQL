import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { listAgentChatRepositoriesEffect } from "@/lib/managed/live/agent-chat-provision";
import {
  requireOrgVaultFromEnv,
  resolveAgentChatModelSecretsEffect,
} from "@/lib/managed/live/agent-chat-model-secrets";
import { resolveAgentChatGithubTokenEffect } from "@/lib/managed/live/agent-chat-github-token";
import {
  watchAgentChatPullRequestChecksEffect,
  type GithubFetch,
} from "@/lib/managed/live/agent-chat-pr-watch";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const SERVER_GITHUB_TOKEN = "ghp_server_token_must_not_leave_host";
const ORG_A_GITHUB_TOKEN = "ghp_org_a_customer_token";
const ORG_B_GITHUB_TOKEN = "ghp_org_b_customer_token";
const SERVER_ANTHROPIC_KEY = "sk-ant-server-must-not-leave-host";

const homes: string[] = [];

afterEach(async () => {
  while (homes.length > 0) {
    const home = homes.pop();
    if (home) await rm(home, { recursive: true, force: true });
  }
});

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "clawql-t05-keys-"));
  homes.push(home);
  return home;
}

function hostedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_GITHUB_TOKEN: SERVER_GITHUB_TOKEN,
    GITHUB_TOKEN: SERVER_GITHUB_TOKEN,
    GH_TOKEN: SERVER_GITHUB_TOKEN,
    ANTHROPIC_API_KEY: SERVER_ANTHROPIC_KEY,
    CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT: "0",
    ...extra,
  };
}

function singleTenantEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_GITHUB_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    ANTHROPIC_API_KEY: "",
    CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT: "0",
    ...extra,
  };
}

async function writeOrgGithubToken(home: string, orgId: string, token: string): Promise<void> {
  const vaultDir = join(home, "orgs", orgId, "vault");
  await mkdir(vaultDir, { recursive: true });
  await writeFile(join(vaultDir, "providers.json"), JSON.stringify({ githubToken: token }), "utf8");
}

async function writeSingleTenantGithubToken(home: string, token: string): Promise<void> {
  const vaultDir = join(home, "vault");
  await mkdir(vaultDir, { recursive: true });
  await writeFile(join(vaultDir, "providers.json"), JSON.stringify({ githubToken: token }), "utf8");
}

function jsonResponse(body: unknown, status = 200): ReturnType<GithubFetch> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function recordingFetch(seen: string[]): GithubFetch {
  return async (url, init) => {
    seen.push(init.headers.Authorization ?? "");
    if (url.includes("/pulls/42")) return jsonResponse({ head: { sha: "abc123" } });
    if (url.includes("/check-runs")) {
      return jsonResponse({
        check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
      });
    }
    if (url.includes("/status")) return jsonResponse({ state: "success", statuses: [] });
    return jsonResponse({}, 404);
  };
}

async function seedWatchSession(input: {
  readonly home: string;
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  const session = {
    ...createAgentChatSession({
      title: "Watch checks",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    }),
    status: "done" as const,
    pullRequest: {
      url: "https://github.com/example/repo/pull/42",
      number: 42,
      title: "Watch checks",
      branch: "agent-chat/watch",
      base: "main",
      body: "body",
      comments: [],
      reviewers: [],
      checks: null,
    },
  };
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => ({
        sessions: replaceAgentChatSession(sessions, session),
        result: true,
      }),
    })
  );
  return session.id;
}

describe("T05 customer GitHub and model keys", () => {
  it("hosted with a server GitHub token and no org token sends no GitHub request", async () => {
    const home = await tempHome();
    const env = hostedEnv(home);
    const orgId = "org_a";
    const sessionId = await seedWatchSession({ home, orgId, env });
    const seenAuth: string[] = [];

    await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId,
        actor: "dana@example.test",
        env,
        fetchImpl: recordingFetch(seenAuth),
        wakeThread: false,
      })
    );

    expect(seenAuth).toEqual([]);
    const token = await Effect.runPromise(resolveAgentChatGithubTokenEffect({ orgId, env }));
    expect(token).toBe("");
    expect(token).not.toBe(SERVER_GITHUB_TOKEN);
  });

  it("hosted with an org token uses only that token", async () => {
    const home = await tempHome();
    const env = hostedEnv(home);
    const orgId = "org_a";
    await writeOrgGithubToken(home, orgId, ORG_A_GITHUB_TOKEN);
    const sessionId = await seedWatchSession({ home, orgId, env });
    const seenAuth: string[] = [];

    await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId,
        actor: "dana@example.test",
        env,
        fetchImpl: recordingFetch(seenAuth),
        wakeThread: false,
      })
    );

    expect(seenAuth.length).toBeGreaterThan(0);
    for (const header of seenAuth) {
      expect(header).toBe(`Bearer ${ORG_A_GITHUB_TOKEN}`);
      expect(header).not.toContain(SERVER_GITHUB_TOKEN);
    }
    const token = await Effect.runPromise(resolveAgentChatGithubTokenEffect({ orgId, env }));
    expect(token).toBe(ORG_A_GITHUB_TOKEN);
  });

  it("never crosses GitHub tokens between two hosted orgs", async () => {
    const home = await tempHome();
    const env = hostedEnv(home);
    await writeOrgGithubToken(home, "org_a", ORG_A_GITHUB_TOKEN);
    await writeOrgGithubToken(home, "org_b", ORG_B_GITHUB_TOKEN);

    const tokenA = await Effect.runPromise(
      resolveAgentChatGithubTokenEffect({ orgId: "org_a", env })
    );
    const tokenB = await Effect.runPromise(
      resolveAgentChatGithubTokenEffect({ orgId: "org_b", env })
    );
    expect(tokenA).toBe(ORG_A_GITHUB_TOKEN);
    expect(tokenB).toBe(ORG_B_GITHUB_TOKEN);
    expect(tokenA).not.toBe(tokenB);

    const sessionA = await seedWatchSession({ home, orgId: "org_a", env });
    const sessionB = await seedWatchSession({ home, orgId: "org_b", env });
    const seenA: string[] = [];
    const seenB: string[] = [];
    await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId: sessionA,
        orgId: "org_a",
        actor: "dana@example.test",
        env,
        fetchImpl: recordingFetch(seenA),
        wakeThread: false,
      })
    );
    await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId: sessionB,
        orgId: "org_b",
        actor: "erin@example.test",
        env,
        fetchImpl: recordingFetch(seenB),
        wakeThread: false,
      })
    );
    expect(seenA.every((header) => header === `Bearer ${ORG_A_GITHUB_TOKEN}`)).toBe(true);
    expect(seenB.every((header) => header === `Bearer ${ORG_B_GITHUB_TOKEN}`)).toBe(true);
    expect(seenA.some((header) => header.includes(ORG_B_GITHUB_TOKEN))).toBe(false);
    expect(seenB.some((header) => header.includes(ORG_A_GITHUB_TOKEN))).toBe(false);
    expect([...seenA, ...seenB].some((header) => header.includes(SERVER_GITHUB_TOKEN))).toBe(false);
  });

  it("hosted with a server Anthropic key and no org key reports credentialSource none", async () => {
    const home = await tempHome();
    const env = hostedEnv(home);
    expect(requireOrgVaultFromEnv(env)).toBe(true);

    const resolved = await Effect.runPromise(
      resolveAgentChatModelSecretsEffect({
        orgId: "org_a",
        providerId: "claude",
        env,
      })
    );
    expect(resolved.credentialSource).toBe("none");
    expect(resolved.localFallbackEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(JSON.stringify(resolved.modelSecretRefs)).not.toContain(SERVER_ANTHROPIC_KEY);
  });

  it("single-tenant still falls back to the host GitHub token and host model key", async () => {
    const home = await tempHome();
    const env = singleTenantEnv(home, {
      CLAWQL_GITHUB_TOKEN: "ghp_single_tenant_host",
      ANTHROPIC_API_KEY: "sk-ant-single-tenant-host",
    });
    expect(requireOrgVaultFromEnv(env)).toBe(false);

    const token = await Effect.runPromise(
      resolveAgentChatGithubTokenEffect({ orgId: "org_live", env })
    );
    expect(token).toBe("ghp_single_tenant_host");

    const secrets = await Effect.runPromise(
      resolveAgentChatModelSecretsEffect({
        orgId: "org_live",
        providerId: "claude",
        env,
      })
    );
    expect(secrets.credentialSource).toBe("host_env");
    expect(secrets.localFallbackEnv.ANTHROPIC_API_KEY).toBe("sk-ant-single-tenant-host");
  });

  it("returns an empty repository list and a connect reason when no token is available", async () => {
    const home = await tempHome();
    const env = hostedEnv(home, {
      CLAWQL_GITHUB_TOKEN: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
    });
    const listed = await Effect.runPromise(
      listAgentChatRepositoriesEffect({ orgId: "org_a", env })
    );
    expect(listed.repositories).toEqual([]);
    expect(listed.reason).toBe("Connect GitHub to see your repositories.");
  });

  it("hosted repository listing does not read the server GitHub token", async () => {
    const home = await tempHome();
    const env = hostedEnv(home);
    const listed = await Effect.runPromise(
      listAgentChatRepositoriesEffect({ orgId: "org_a", env })
    );
    expect(listed.repositories).toEqual([]);
    expect(JSON.stringify(listed)).not.toContain(SERVER_GITHUB_TOKEN);
  });

  it("single-tenant vault token still wins over the host token", async () => {
    const home = await tempHome();
    await writeSingleTenantGithubToken(home, "ghp_single_tenant_vault");
    const env = singleTenantEnv(home, { CLAWQL_GITHUB_TOKEN: "ghp_single_tenant_host" });
    const token = await Effect.runPromise(
      resolveAgentChatGithubTokenEffect({ orgId: "org_live", env })
    );
    expect(token).toBe("ghp_single_tenant_vault");
  });
});
