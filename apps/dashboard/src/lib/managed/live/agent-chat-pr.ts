/**
 * Track C4 — commit, push, and open a pull request from an Agent Chat workspace.
 * Push is never automatic: request parks a high-tier permission; allow executes.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access } from "node:fs/promises";
import { promisify } from "node:util";

import {
  decideReleaseForText,
  destinationFromAiProvider,
  LOCAL_ONLY_DOCUMENT_POLICY,
} from "clawql-core/data-policy";
import { Effect } from "effect";

import {
  envForGithubCli,
  resolveAgentChatGithubTokenEffect,
} from "@/lib/managed/live/agent-chat-github-token";
import { assertHostExecutionAllowed } from "@/lib/managed/live/hosted-execution-guard";

import { permissionArgumentDigest } from "@/lib/managed/live/agent-chat-permissions";
import { notifyAgentChatParkedEffect } from "@/lib/managed/live/agent-chat-push";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatPullRequest,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

const execFileAsync = promisify(execFile);

export const OPEN_PR_ARGS_KIND = "open_pull_request" as const;

export type OpenPullRequestArgs = {
  readonly kind: typeof OPEN_PR_ARGS_KIND;
  readonly sessionId: string;
  readonly branch: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
};

function gitBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_AGENT_CHAT_GIT_BIN?.trim() || "git";
}

function ghBin(env: NodeJS.ProcessEnv): string {
  return env.CLAWQL_AGENT_CHAT_GH_BIN?.trim() || "gh";
}

async function run(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<{ stdout: string; stderr: string }> {
  assertHostExecutionAllowed("agentChatPullRequest", env);
  try {
    return await execFileAsync(bin, args, {
      cwd,
      env,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 120_000,
    });
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string; message?: string };
    const detail = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n").trim();
    throw new Error(detail || `Command failed: ${bin} ${args.join(" ")}`);
  }
}

export function parseOpenPullRequestArgs(
  raw: string | null | undefined
): OpenPullRequestArgs | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OpenPullRequestArgs>;
    if (parsed.kind !== OPEN_PR_ARGS_KIND) return null;
    if (typeof parsed.sessionId !== "string" || !parsed.sessionId.trim()) return null;
    if (typeof parsed.branch !== "string" || !parsed.branch.trim()) return null;
    if (typeof parsed.base !== "string" || !parsed.base.trim()) return null;
    if (typeof parsed.title !== "string" || !parsed.title.trim()) return null;
    if (typeof parsed.body !== "string") return null;
    return {
      kind: OPEN_PR_ARGS_KIND,
      sessionId: parsed.sessionId.trim(),
      branch: parsed.branch.trim(),
      base: parsed.base.trim(),
      title: parsed.title.trim(),
      body: parsed.body,
    };
  } catch {
    return null;
  }
}

const PR_EXTERNAL_DESTINATION = destinationFromAiProvider(null);

function releaseAllowedForPullRequest(text: string, path?: string): boolean {
  return decideReleaseForText({
    text,
    path,
    policy: LOCAL_ONLY_DOCUMENT_POLICY,
    destination: PR_EXTERNAL_DESTINATION,
  }).release;
}

export function generateAgentChatPullRequestCopy(session: AgentChatSession): {
  readonly title: string;
  readonly body: string;
  readonly branch: string;
} {
  const short = session.id.replace(/^acs_/, "").slice(0, 10);
  const rawTitle = session.title.trim();
  const title =
    !session.localOnly &&
    rawTitle &&
    rawTitle !== "Agent Chat session" &&
    releaseAllowedForPullRequest(rawTitle)
      ? rawTitle.slice(0, 72)
      : `Agent Chat ${short}`;
  const operatorLines = session.messages
    .filter((message) => message.role === "operator")
    .map((message) => message.text.trim())
    .filter(Boolean)
    .slice(-6)
    .map((line) =>
      releaseAllowedForPullRequest(line)
        ? `- ${line.slice(0, 200)}`
        : "- (prompt omitted because it references local-only document text)"
    );
  const changeLines = session.changes.slice(0, 20).map((change) => {
    const safePath = releaseAllowedForPullRequest(change.path, change.path)
      ? change.path
      : "[local-only document path omitted]";
    return `- ${change.status} ${safePath}`;
  });
  const body = [
    "## Summary",
    "",
    `Opened from Cloud Agent Chat session \`${session.id}\`.`,
    session.codingAgent ? `Coding agent: ${session.codingAgent}.` : null,
    "",
    "## Operator prompts",
    "",
    ...(session.localOnly
      ? ["- (prompts omitted because this thread used local-only document text)"]
      : operatorLines.length > 0
        ? operatorLines
        : ["- (no operator prompts recorded)"]),
    "",
    "## Files touched in the console workspace",
    "",
    ...(changeLines.length > 0 ? changeLines : ["- (no change list on the session)"]),
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
  return {
    title,
    body,
    branch: `agent-chat/${short}`,
  };
}

async function ensureGitRepo(workspace: string, env: NodeJS.ProcessEnv): Promise<void> {
  const git = gitBin(env);
  try {
    await access(`${workspace}/.git`);
  } catch {
    await run(git, ["init"], workspace, env);
  }
  const remotes = await run(git, ["remote"], workspace, env);
  if (
    !remotes.stdout
      .split("\n")
      .map((line) => line.trim())
      .includes("origin")
  ) {
    throw new Error(
      "Workspace has no git remote named origin. Configure origin before opening a pull request."
    );
  }
}

async function commitAndPush(input: {
  readonly workspace: string;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<void> {
  const git = gitBin(input.env);
  const env = {
    ...input.env,
    GIT_AUTHOR_NAME: input.actor.slice(0, 64) || "Ontologiql Agent Chat",
    GIT_AUTHOR_EMAIL: "agent-chat@clawql.local",
    GIT_COMMITTER_NAME: input.actor.slice(0, 64) || "Ontologiql Agent Chat",
    GIT_COMMITTER_EMAIL: "agent-chat@clawql.local",
  };
  await run(git, ["checkout", "-B", input.branch], input.workspace, env);
  await run(git, ["add", "-A"], input.workspace, env);
  const status = await run(git, ["status", "--porcelain"], input.workspace, env);
  if (!status.stdout.trim()) {
    // Allow empty commit only when the branch already has commits to push.
    const log = await run(git, ["log", "--oneline", "-1"], input.workspace, env).catch(() => null);
    if (!log?.stdout.trim()) {
      throw new Error("Nothing to commit in the Agent Chat workspace.");
    }
  } else {
    const message = `${input.title}\n\n${input.body}`.slice(0, 8_000);
    await run(git, ["commit", "-m", message], input.workspace, env);
  }
  await run(git, ["push", "-u", "origin", `HEAD:${input.branch}`], input.workspace, env);
}

async function createPullRequest(input: {
  readonly workspace: string;
  readonly title: string;
  readonly body: string;
  readonly base: string;
  readonly branch: string;
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<AgentChatPullRequest> {
  const gh = ghBin(input.env);
  const token = await Effect.runPromise(
    resolveAgentChatGithubTokenEffect({ orgId: input.orgId, env: input.env })
  );
  const env = envForGithubCli(input.env, token);
  const created = await run(
    gh,
    [
      "pr",
      "create",
      "--title",
      input.title,
      "--body",
      input.body,
      "--base",
      input.base,
      "--head",
      input.branch,
      "--json",
      "url,number,title",
    ],
    input.workspace,
    env
  );
  let url = "";
  let number: number | null = null;
  let title = input.title;
  try {
    const parsed = JSON.parse(created.stdout) as {
      url?: string;
      number?: number;
      title?: string;
    };
    url = typeof parsed.url === "string" ? parsed.url : "";
    number = typeof parsed.number === "number" ? parsed.number : null;
    title = typeof parsed.title === "string" ? parsed.title : input.title;
  } catch {
    url = created.stdout.trim().split("\n").filter(Boolean).at(-1) ?? "";
  }
  if (!url) {
    throw new Error("gh pr create succeeded without a pull request URL");
  }

  let comments: AgentChatPullRequest["comments"] = [];
  let reviewers: string[] = [];
  try {
    const viewed = await run(
      gh,
      ["pr", "view", input.branch, "--json", "comments,reviews,reviewRequests"],
      input.workspace,
      env
    );
    const parsed = JSON.parse(viewed.stdout) as {
      comments?: { author?: { login?: string }; body?: string }[];
      reviews?: { author?: { login?: string } }[];
      reviewRequests?: { login?: string }[];
    };
    comments = (parsed.comments ?? []).slice(0, 20).map((comment) => ({
      author: comment.author?.login ?? "",
      body: (comment.body ?? "").slice(0, 500),
    }));
    reviewers = [
      ...(parsed.reviewRequests ?? []).map((row) => row.login ?? "").filter(Boolean),
      ...(parsed.reviews ?? []).map((row) => row.author?.login ?? "").filter(Boolean),
    ].slice(0, 20);
  } catch {
    // Comments/reviewers are best-effort; the open URL is the acceptance gate.
  }

  return {
    url,
    number,
    title,
    branch: input.branch,
    base: input.base,
    body: input.body,
    comments,
    reviewers,
    checks: null,
  };
}

/**
 * Park a high-tier "push and open pull request" permission. Does not push yet.
 */
export const requestOpenAgentChatPullRequestEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly base?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) return yield* Effect.fail(new Error("Session not found"));
    if (session.status === "working" || session.status === "waiting_approval") {
      return yield* Effect.fail(
        new Error("Finish or stop the current turn before opening a pull request.")
      );
    }
    if (session.pendingPermission) {
      return yield* Effect.fail(new Error("A permission is already parked for this session."));
    }

    const workspace = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env,
      segments: ["Dashboard", "agent-workspaces", session.id],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    yield* Effect.tryPromise({
      try: () => ensureGitRepo(workspace, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const copy = generateAgentChatPullRequestCopy(session);
    const base = (input.base ?? env.CLAWQL_AGENT_CHAT_PR_BASE ?? "main").trim() || "main";
    const args: OpenPullRequestArgs = {
      kind: OPEN_PR_ARGS_KIND,
      sessionId: session.id,
      branch: copy.branch,
      base,
      title: copy.title,
      body: copy.body,
    };
    const argumentsJson = JSON.stringify(args);
    const argumentDigest = permissionArgumentDigest(args);
    const permissionId = `perm_pr_${randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const prompt = `Push branch ${copy.branch} and open pull request "${copy.title}"`;

    const parked = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const row = sessions.find((item) => item.id === session.id);
        if (!row) throw new Error("Session not found");
        const next: AgentChatSession = {
          ...row,
          status: "waiting_approval",
          pendingPermission: {
            id: permissionId,
            prompt,
            createdAt,
            argumentDigest,
            wormEntryId: null,
            argumentsJson,
            decision: null,
            decidedBy: null,
            decidedAt: null,
          },
          updatedAt: createdAt,
        };
        const withActivity = appendAgentChatActivity(
          next,
          "status",
          "Pull request approval required",
          `Push and open PR parked for approval (${copy.branch}).`,
          { policyDecision: { outcome: "parked", ruleId: "agent_chat.open_pr" } }
        );
        return {
          sessions: replaceAgentChatSession(sessions, withActivity),
          result: withActivity,
        };
      },
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: `agent_chat.open_pr_parked:${session.id}:${permissionId}`,
        outcome: "warn",
        tone: "warn",
      },
      env
    ).pipe(Effect.catch(() => Effect.void));

    // Track E2: never block the park path on push delivery.
    yield* notifyAgentChatParkedEffect({
      orgId: input.orgId,
      sessionId: session.id,
      permissionId,
      prompt,
      env,
    }).pipe(Effect.catch(() => Effect.void));

    return parked;
  });

/**
 * After allow-once on an open_pull_request permission, commit/push/create PR.
 */
export const executeOpenAgentChatPullRequestEffect = (input: {
  readonly session: AgentChatSession;
  readonly args: OpenPullRequestArgs;
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (
      !releaseAllowedForPullRequest(input.args.title) ||
      !releaseAllowedForPullRequest(input.args.body)
    ) {
      return yield* Effect.fail(
        new Error(
          "Pull request title or body contains local-only document text and cannot be sent."
        )
      );
    }
    const workspace = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env,
      segments: ["Dashboard", "agent-workspaces", input.session.id],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    yield* Effect.tryPromise({
      try: async () => {
        await ensureGitRepo(workspace, env);
        await commitAndPush({
          workspace,
          branch: input.args.branch,
          title: input.args.title,
          body: input.args.body,
          actor: input.actor,
          env,
        });
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const pullRequest = yield* Effect.tryPromise({
      try: () =>
        createPullRequest({
          workspace,
          title: input.args.title,
          body: input.args.body,
          base: input.args.base,
          branch: input.args.branch,
          orgId: input.orgId,
          env,
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: `agent_chat.open_pr:${input.session.id}:${pullRequest.url}`,
        outcome: "ok",
        tone: "ok",
      },
      env
    ).pipe(Effect.catch(() => Effect.void));

    return yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const row = sessions.find((item) => item.id === input.session.id) ?? input.session;
        const withPr: AgentChatSession = {
          ...row,
          pullRequest,
          status: "done",
          updatedAt: new Date().toISOString(),
        };
        const withMessage = appendAgentChatMessage(
          withPr,
          "system",
          `Opened pull request ${pullRequest.url}`
        );
        const withActivity = appendAgentChatActivity(
          withMessage,
          "status",
          "Pull request opened",
          pullRequest.url,
          { policyDecision: { outcome: "allowed", ruleId: "agent_chat.open_pr" } }
        );
        return {
          sessions: replaceAgentChatSession(sessions, withActivity),
          result: withActivity,
        };
      },
    });
  });
