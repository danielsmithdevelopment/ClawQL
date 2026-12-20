import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  failedChecksFollowUpPrompt,
  interpretGithubCheckPayloads,
  parseGithubPullRequestUrl,
  watchAgentChatPullRequestChecksEffect,
  type GithubFetch,
} from "@/lib/managed/live/agent-chat-pr-watch";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-pr-watch-"));
}

function liveEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_GITHUB_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    ...extra,
  };
}

function jsonResponse(body: unknown, status = 200): ReturnType<GithubFetch> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

function mockGithub(handler: (url: string) => unknown): GithubFetch {
  return async (url) => jsonResponse(handler(url));
}

async function seedSession(input: {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly status?: "done" | "working" | "idle";
}): Promise<string> {
  await mkdir(join(input.home, "orgs", "org_live", "Dashboard"), { recursive: true });
  const session = {
    ...createAgentChatSession({
      title: "Watch checks",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    }),
    status: input.status ?? "done",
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
      orgId: "org_live",
      env: input.env,
      mutate: (sessions) => ({
        sessions: replaceAgentChatSession(sessions, session),
        result: true,
      }),
    })
  );
  return session.id;
}

describe("Agent Chat pull request check watch", () => {
  it("parses GitHub pull request URLs and interprets forge conclusions", () => {
    expect(parseGithubPullRequestUrl("https://github.com/example/repo/pull/42")).toEqual({
      host: "github.com",
      owner: "example",
      repo: "repo",
      number: 42,
    });
    expect(parseGithubPullRequestUrl("https://example.test/not-a-pr")).toBeNull();

    const failed = interpretGithubCheckPayloads({
      sha: "abc",
      checkRuns: {
        check_runs: [
          { name: "lint", status: "completed", conclusion: "failure" },
          { name: "test", status: "completed", conclusion: "success" },
        ],
      },
      combinedStatus: { state: "success", statuses: [] },
    });
    expect(failed.conclusion).toBe("failure");
    expect(failed.failed).toEqual(["lint"]);
    expect(failed.source).toBe("github");

    const passed = interpretGithubCheckPayloads({
      sha: "abc",
      checkRuns: {
        check_runs: [{ name: "test", status: "completed", conclusion: "success" }],
      },
      combinedStatus: { state: "success", statuses: [] },
    });
    expect(passed.conclusion).toBe("success");

    const empty = interpretGithubCheckPayloads({
      sha: "abc",
      checkRuns: { check_runs: [] },
      combinedStatus: { state: "pending", statuses: [] },
    });
    expect(empty.conclusion).toBe("pending");
  });

  it("records a GitHub pass and does not infer it from a finished turn", async () => {
    const home = await tempHome();
    const env = liveEnv(home, { CLAWQL_GITHUB_TOKEN: "ghs_test_token" });
    const sessionId = await seedSession({ home, env, status: "done" });
    const fetchImpl = mockGithub((url) => {
      if (url.includes("/pulls/42")) return { head: { sha: "deadbeef" } };
      if (url.includes("/check-runs")) {
        return {
          check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
        };
      }
      if (url.includes("/status")) return { state: "success", statuses: [] };
      throw new Error(`unexpected ${url}`);
    });

    const watched = await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        fetchImpl,
        wakeThread: false,
      })
    );
    expect(watched.status).toBe("done");
    expect(watched.pullRequest?.checks?.conclusion).toBe("success");
    expect(watched.pullRequest?.checks?.source).toBe("github");
    expect(watched.lastCommandResult?.passed).not.toBe(true);
    expect(watched.queued).toEqual([]);
    expect(watched.permissionPolicy).toBe("approval-required");
    expect(watched.pendingPermission).toBeNull();
  });

  it("queues a follow-up that names failed checks and does not auto-approve tools", async () => {
    const home = await tempHome();
    const env = liveEnv(home, { CLAWQL_GITHUB_TOKEN: "ghs_test_token" });
    const sessionId = await seedSession({ home, env, status: "working" });
    const fetchImpl = mockGithub((url) => {
      if (url.includes("/pulls/42")) return { head: { sha: "cafebabe" } };
      if (url.includes("/check-runs")) {
        return {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure" },
            { name: "unit", status: "completed", conclusion: "timed_out" },
          ],
        };
      }
      if (url.includes("/status")) return { state: "failure", statuses: [] };
      throw new Error(`unexpected ${url}`);
    });

    const watched = await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        fetchImpl,
        wakeThread: false,
      })
    );
    expect(watched.pullRequest?.checks?.conclusion).toBe("failure");
    expect(watched.pullRequest?.checks?.failed).toEqual(["lint", "unit"]);
    expect(watched.queued).toHaveLength(1);
    expect(watched.queued[0]?.text).toContain('"lint"');
    expect(watched.queued[0]?.text).toContain('"unit"');
    expect(watched.queued[0]?.text).toMatch(/^heuristic:/);
    expect(watched.queued[0]?.text).toMatch(/untrusted data/);
    expect(watched.queued[0]?.text).toMatch(/approval/i);
    expect(watched.pendingPermission).toBeNull();
    expect(watched.permissionPolicy).toBe("approval-required");

    const again = await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        fetchImpl,
        wakeThread: false,
      })
    );
    expect(again.queued).toHaveLength(1);
  });

  it("says checks could not be read when no token is available and does not invent a pass", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionId = await seedSession({ home, env, status: "done" });
    let fetched = false;
    const fetchImpl: GithubFetch = async () => {
      fetched = true;
      return jsonResponse({});
    };

    const watched = await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        fetchImpl,
        wakeThread: false,
      })
    );
    expect(fetched).toBe(false);
    expect(watched.pullRequest?.checks?.conclusion).toBe("unread");
    expect(watched.pullRequest?.checks?.source).toBeNull();
    expect(watched.pullRequest?.checks?.detail).toMatch(/could not be read/i);
    expect(watched.pullRequest?.checks?.conclusion).not.toBe("success");
    expect(watched.queued).toEqual([]);
    expect(watched.messages.some((message) => /could not be read/i.test(message.text))).toBe(true);
  });

  it("reads the org vault GitHub token and does not treat a local check exit as a forge pass", async () => {
    const home = await tempHome();
    await mkdir(join(home, "orgs", "org_live", "vault"), { recursive: true });
    await writeFile(
      join(home, "orgs", "org_live", "vault", "providers.json"),
      JSON.stringify({ githubToken: "ghs_org_vault" }),
      "utf8"
    );
    const env = liveEnv(home);
    const sessionId = await seedSession({ home, env, status: "done" });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const row = sessions.find((item) => item.id === sessionId);
          if (!row) throw new Error("missing");
          return {
            sessions: replaceAgentChatSession(sessions, {
              ...row,
              lastCommandResult: {
                kind: "check",
                command: "npm test",
                exitCode: 0,
                signal: null,
                output: "ok",
                passed: true,
                at: "2026-12-19T00:00:00.000Z",
              },
            }),
            result: true,
          };
        },
      })
    );

    const seenAuth: string[] = [];
    const fetchImpl: GithubFetch = async (url, init) => {
      seenAuth.push(init.headers.Authorization ?? "");
      if (url.includes("/pulls/42")) return jsonResponse({ head: { sha: "abc123" } });
      if (url.includes("/check-runs")) {
        return jsonResponse({
          check_runs: [{ name: "ci", status: "in_progress", conclusion: null }],
        });
      }
      if (url.includes("/status")) return jsonResponse({ state: "pending", statuses: [] });
      return jsonResponse({}, 404);
    };

    const watched = await Effect.runPromise(
      watchAgentChatPullRequestChecksEffect({
        sessionId,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        fetchImpl,
        wakeThread: false,
      })
    );
    expect(seenAuth.some((value) => value === "Bearer ghs_org_vault")).toBe(true);
    expect(watched.lastCommandResult?.passed).toBe(true);
    expect(watched.pullRequest?.checks?.conclusion).toBe("pending");
    expect(watched.pullRequest?.checks?.conclusion).not.toBe("success");
    expect(
      failedChecksFollowUpPrompt({ pullRequest: watched.pullRequest!, failed: ["ci"] })
    ).toMatch(/ci/);
  });
});
