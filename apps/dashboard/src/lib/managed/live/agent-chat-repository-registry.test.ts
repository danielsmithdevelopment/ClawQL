import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  addAgentChatRegisteredRepositoryEffect,
  findAgentChatRegisteredRepositoryByFullNameEffect,
  listAgentChatRegisteredRepositoriesEffect,
  removeAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
  updateAgentChatRepositoryCommandsEffect,
  updateAgentChatRepositoryIncludePathsEffect,
  REPOSITORY_ID_RE,
} from "./agent-chat-repository-registry";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

describe("agent-chat-repository-registry", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("adds, lists, finds, and removes registered repositories", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-reg-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const orgId = "org_test";

    const created = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester@example.test",
        env,
      })
    );
    expect(REPOSITORY_ID_RE.test(created.id)).toBe(true);
    expect(created.fullName).toBe("acme/widgets");
    expect(created.host).toBe("github.com");
    expect(created.baseState.status).toBe("missing");
    expect(created.includePaths).toEqual([]);

    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId, env })
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
    expect(listed[0]?.startCommand).toBeNull();

    const found = await Effect.runPromise(
      findAgentChatRegisteredRepositoryByFullNameEffect({
        orgId,
        fullName: "Acme/Widgets",
        env,
      })
    );
    expect(found?.id).toBe(created.id);

    // Idempotent re-add updates defaultRef when changed.
    const again = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "develop",
        actor: "tester@example.test",
        env,
      })
    );
    expect(again.id).toBe(created.id);
    expect(again.defaultRef).toBe("develop");

    const removed = await Effect.runPromise(
      removeAgentChatRegisteredRepositoryEffect({
        orgId,
        repositoryId: created.id,
        actor: "tester@example.test",
        env,
      })
    );
    expect(removed.repository.id).toBe(created.id);
    expect(removed.markedSessionIds).toEqual([]);
    // ADR 0023: removal never deletes the base directory (may not exist yet).
    expect(typeof removed.baseStillPresent).toBe("boolean");
    const after = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId, env })
    );
    expect(after).toHaveLength(0);
  });

  it("marks live sessions on remove and never deletes the base", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-rm-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const orgId = "org_rm";
    const created = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const baseDir = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId, repositoryId: created.id, env })
    );
    await mkdir(baseDir, { recursive: true });
    await writeFile(join(baseDir, "KEEP"), "base\n", "utf8");

    const session = createAgentChatSession({
      title: "bound",
      codingAgent: "Codex",
      providerId: "codex",
      providerLabel: "Codex",
      modelId: "gpt-test",
      repository: {
        owner: "acme",
        name: "widgets",
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl: "https://github.com/acme/widgets.git",
        headSha: null,
        provisionedAt: null,
        repositoryId: created.id,
        materialization: "worktree",
        baseHeadSha: null,
      },
    });
    const session2 = createAgentChatSession({
      title: "bound-2",
      codingAgent: "Codex",
      providerId: "codex",
      providerLabel: "Codex",
      modelId: "gpt-test",
      repository: {
        owner: "acme",
        name: "widgets",
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl: "https://github.com/acme/widgets.git",
        headSha: null,
        provisionedAt: null,
        repositoryId: created.id,
        materialization: "worktree",
        baseHeadSha: null,
      },
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => ({
          sessions: [...sessions, session, session2],
          result: session.id,
        }),
      })
    );

    const removed = await Effect.runPromise(
      removeAgentChatRegisteredRepositoryEffect({
        orgId,
        repositoryId: created.id,
        actor: "tester",
        env,
      })
    );
    expect(removed.markedSessionIds.sort()).toEqual([session.id, session2.id].sort());
    expect(removed.baseStillPresent).toBe(true);
    expect(await readFile(join(baseDir, "KEEP"), "utf8")).toBe("base\n");

    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId, env })
    );
    expect(listed).toHaveLength(0);

    const marked = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId, env })
    );
    expect(marked?.repository?.refreshNote).toBe("removed from org registry");
    expect(marked?.activity.some((row) => row.title === "Repository removed")).toBe(true);
    const marked2 = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session2.id, orgId, env })
    );
    expect(marked2?.repository?.refreshNote).toBe("removed from org registry");
  });

  it("stores a start command on the org record", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-start-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const created = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: "org_test",
        fullName: "acme/widgets",
        actor: "admin@example.test",
        env,
      })
    );
    const updated = await Effect.runPromise(
      updateAgentChatRepositoryCommandsEffect({
        orgId: "org_test",
        repositoryId: created.id,
        startCommand: "node recorded-start.mjs",
        actor: "admin@example.test",
        env,
      })
    );
    expect(updated.startCommand).toBe("node recorded-start.mjs");
    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId: "org_test", env })
    );
    expect(listed[0]?.startCommand).toBe("node recorded-start.mjs");
  });

  it("rejects traversal and client-style evil names", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-reg-bad-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    await expect(
      Effect.runPromise(
        addAgentChatRegisteredRepositoryEffect({
          orgId: "org_test",
          fullName: "../evil/repo",
          actor: "tester",
          env,
        })
      )
    ).rejects.toThrow(/Invalid repository/);
  });

  it("stores include paths and rejects path escape", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-repo-include-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const created = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: "org_include",
        fullName: "acme/widgets",
        actor: "admin",
        env,
      })
    );
    const stored = await Effect.runPromise(
      updateAgentChatRepositoryIncludePathsEffect({
        orgId: "org_include",
        repositoryId: created.id,
        includePaths: [".env.local", "config/local.json"],
        actor: "admin",
        env,
      })
    );
    expect(stored.includePaths).toEqual([".env.local", "config/local.json"]);
    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId: "org_include", env })
    );
    expect(listed[0]?.includePaths).toEqual([".env.local", "config/local.json"]);

    await expect(
      Effect.runPromise(
        updateAgentChatRepositoryIncludePathsEffect({
          orgId: "org_include",
          repositoryId: created.id,
          includePaths: ["../secret"],
          actor: "admin",
          env,
        })
      )
    ).rejects.toThrow(/stay inside/);
  });
});
