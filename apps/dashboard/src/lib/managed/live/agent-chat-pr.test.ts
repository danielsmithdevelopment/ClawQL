import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  generateAgentChatPullRequestCopy,
  parseOpenPullRequestArgs,
  requestOpenAgentChatPullRequestEffect,
} from "@/lib/managed/live/agent-chat-pr";
import { decideAgentChatPermissionEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-c4-"));
}

function liveEnv(home: string, bins: { git?: string; gh?: string }): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
    ...(bins.git ? { CLAWQL_AGENT_CHAT_GIT_BIN: bins.git } : {}),
    ...(bins.gh ? { CLAWQL_AGENT_CHAT_GH_BIN: bins.gh } : {}),
  };
}

describe("Agent Chat open pull request (C4)", () => {
  it("generates copy and parses open_pr args", () => {
    const session = {
      ...createAgentChatSession({
        title: "Fix the park path",
        codingAgent: "Cursor",
        providerId: "cursor",
        providerLabel: "Cursor",
        modelId: "Agent default",
      }),
      messages: [
        {
          id: "m1",
          role: "operator" as const,
          text: "Please open a PR for the park fix",
          at: "2026-12-17T08:00:00.000Z",
        },
      ],
      changes: [
        {
          path: "src/app.ts",
          status: "changed" as const,
          diff: "+x",
          kind: "text" as const,
          renamedFrom: null,
          authoredBy: "agent" as const,
        },
      ],
    };
    const copy = generateAgentChatPullRequestCopy(session);
    expect(copy.title).toContain("Fix the park path");
    expect(copy.branch).toMatch(/^agent-chat\//);
    expect(copy.body).toContain("Please open a PR");
    expect(copy.body).toContain("src/app.ts");

    const args = parseOpenPullRequestArgs(
      JSON.stringify({
        kind: "open_pull_request",
        sessionId: session.id,
        branch: copy.branch,
        base: "main",
        title: copy.title,
        body: copy.body,
      })
    );
    expect(args?.kind).toBe("open_pull_request");
    expect(parseOpenPullRequestArgs("{")).toBeNull();
  });

  it("parks push for approval, then opens a PR after allow", async () => {
    const home = await tempHome();
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const gh = join(bin, "gh");
    await writeFile(
      gh,
      `#!/bin/sh
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  echo '{"url":"https://github.com/example/repo/pull/42","number":42,"title":"Fix the park path"}'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo '{"comments":[{"author":{"login":"dana"},"body":"lgtm"}],"reviews":[],"reviewRequests":[{"login":"priya"}]}'
  exit 0
fi
echo "unexpected: $*" >&2
exit 1
`,
      "utf8"
    );
    await chmod(gh, 0o755);

    const bare = join(home, "remote.git");
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });

    const session = createAgentChatSession({
      title: "Fix the park path",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    const env = liveEnv(home, { gh });
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: workspace, stdio: "ignore" });
    await writeFile(join(workspace, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["-c", "user.email=t@test", "-c", "user.name=t", "commit", "-m", "seed"], {
      cwd: workspace,
      stdio: "ignore",
    });
    await writeFile(join(workspace, "src.txt"), "change\n", "utf8");

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, {
            ...session,
            changes: [
              {
                path: "src.txt",
                status: "added",
                diff: "+change",
                kind: "text",
                renamedFrom: null,
                authoredBy: "agent",
              },
            ],
          }),
          result: true,
        }),
      })
    );

    const parked = await Effect.runPromise(
      requestOpenAgentChatPullRequestEffect({
        sessionId: session.id,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(parked.status).toBe("waiting_approval");
    expect(parked.pendingPermission?.prompt).toMatch(/Push branch/);
    expect(parked.pendingPermission?.argumentsJson).toContain("open_pull_request");

    const opened = await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId: parked.pendingPermission!.id,
        decision: "allow-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        argumentDigest: parked.pendingPermission!.argumentDigest,
        approvalProof: { method: "webauthn", response: { test: true } },
      })
    );
    expect(opened.pullRequest?.url).toBe("https://github.com/example/repo/pull/42");
    expect(opened.pullRequest?.number).toBe(42);
    expect(opened.pullRequest?.reviewers).toContain("priya");
    expect(opened.pullRequest?.comments[0]?.author).toBe("dana");
    expect(opened.status).toBe("done");
  });

  it("treats open_pull_request as high-tier and refuses allow without verify", async () => {
    const home = await tempHome();
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });
    const bare = join(home, "remote.git");
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
    const session = createAgentChatSession({
      title: "Needs passkey",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    const env = {
      ...liveEnv(home, {}),
      CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: undefined,
    };
    delete env.CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY;
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: workspace, stdio: "ignore" });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: true,
        }),
      })
    );
    const parked = await Effect.runPromise(
      requestOpenAgentChatPullRequestEffect({
        sessionId: session.id,
        orgId: "org_live",
        actor: "dana@example.test",
        env,
      })
    );
    expect(parked.pendingPermission?.prompt).toMatch(/Push/i);
    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: parked.pendingPermission!.id,
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
          approvalProof: { method: "webauthn", response: { test: true } },
        })
      )
    ).rejects.toThrow(/Passkey required/);
  });

  it("refuses to park when origin is missing", async () => {
    const home = await tempHome();
    await mkdir(join(home, "orgs", "org_live", "Dashboard"), { recursive: true });
    const session = createAgentChatSession({
      title: "No remote",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
    });
    const env = liveEnv(home, {});
    const workspace = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: true,
        }),
      })
    );
    await expect(
      Effect.runPromise(
        requestOpenAgentChatPullRequestEffect({
          sessionId: session.id,
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/no git remote named origin/i);
  });
});
