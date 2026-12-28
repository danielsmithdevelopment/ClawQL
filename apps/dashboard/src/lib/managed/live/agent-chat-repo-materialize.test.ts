import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  anchorGitCheckpointRef,
  applyGitBeforeRef,
  captureGitBeforeRef,
  listClawqlWorktreeCheckpointIds,
} from "./agent-chat-git-checkpoint";
import {
  getAgentChatCheckpointEffect,
  persistAgentChatCheckpointEffect,
} from "./agent-chat-checkpoints";
import { refreshExistingCheckout } from "./agent-chat-provision";
import {
  clearCowProbeCacheForTests,
  ensureAgentChatRepositoryBaseEffect,
  ensureAndMaterializeAgentChatRepositoryEffect,
  evictAgentChatRepositoryBaseEffect,
  probeCowSupport,
  teardownSessionWorktreeEffect,
} from "./agent-chat-repo-materialize";
import { deleteAgentChatSessionEffect } from "./agent-chat-session-lifecycle";
import {
  addAgentChatRegisteredRepositoryEffect,
  listAgentChatRegisteredRepositoriesEffect,
  resolveAgentChatRepoBaseDirEffect,
  updateAgentChatRepositoryIncludePathsEffect,
} from "./agent-chat-repository-registry";
import {
  createAgentChatSession,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function run(cwd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`git ${args}`))));
  });
}

async function makeBareSource(): Promise<{ bare: string; cloneUrl: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "clawql-mat-src-"));
  const work = join(root, "work");
  const bare = join(root, "bare.git");
  await mkdir(work, { recursive: true });
  await run(work, ["init"]);
  await run(work, ["config", "user.email", "test@example.test"]);
  await run(work, ["config", "user.name", "Test"]);
  await writeFile(join(work, "README.md"), "# fixture\n", "utf8");
  await writeFile(join(work, "package.json"), '{"name":"fixture"}\n', "utf8");
  await run(work, ["add", "README.md", "package.json"]);
  await run(work, ["commit", "-m", "init"]);
  await run(work, ["branch", "-M", "main"]);
  await run(root, ["clone", "--bare", work, bare]);
  return { bare, cloneUrl: `file://${bare}`, root };
}

describe("agent-chat-repo-materialize", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    clearCowProbeCacheForTests();
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("probes CoW support without claiming it on ext4", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-cow-"));
    cleanups.push(dir);
    const supported = await probeCowSupport(dir);
    // This Cloud agent volume is ext4 — reflink is unavailable.
    expect(supported).toBe(false);
    // Cached.
    expect(await probeCowSupport(dir)).toBe(false);
  });

  it("materializes a session leaf from a shared base via worktree (or copy)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-home-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_mat";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );

    const workspace = join(home, "session-leaf");
    await mkdir(workspace, { recursive: true });

    const first = await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    expect(["worktree", "copy", "cow"]).toContain(first.strategy);
    // Primary path on this volume is worktree (no reflink).
    expect(first.cowSupported).toBe(false);
    expect(first.strategy).toBe("worktree");
    expect(first.repository.repositoryId).toBe(registered.id);
    expect(first.repository.materialization).toBe("worktree");
    expect(first.baseHeadSha).toBeTruthy();
    expect(await readFile(join(workspace, "README.md"), "utf8")).toContain("fixture");

    // Second session from the same base.
    const workspace2 = join(home, "session-leaf-2");
    await mkdir(workspace2, { recursive: true });
    const second = await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace: workspace2,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    expect(second.strategy).toBe("worktree");
    expect(second.baseHeadSha).toBe(first.baseHeadSha);
    expect(await readFile(join(workspace2, "package.json"), "utf8")).toContain("fixture");
    // Same ref, two sessions: --detach avoids git's "already checked out" refusal.
    expect(first.repository.ref).toBe(second.repository.ref);

    const baseDir = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId, repositoryId: registered.id, env })
    );
    await expect(
      Effect.runPromise(
        evictAgentChatRepositoryBaseEffect({
          orgId,
          repositoryId: registered.id,
          actor: "tester",
          env,
        })
      )
    ).rejects.toThrow(/Refuse to evict base while .* worktree/);

    // Anchor a checkpoint in leaf 1, then tear down explicitly.
    const beforeRef = await captureGitBeforeRef(workspace, env);
    expect(beforeRef).toBeTruthy();
    const ckpt = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: "acs_teardown",
        changes: [],
        beforeGitRef: beforeRef,
      })
    );
    await anchorGitCheckpointRef(workspace, ckpt.id, beforeRef!, env);
    expect(await listClawqlWorktreeCheckpointIds(workspace, env)).toContain(ckpt.id);

    const torn = await Effect.runPromise(
      teardownSessionWorktreeEffect({
        orgId,
        sessionId: "acs_teardown",
        workspace,
        baseDir,
        env,
      })
    );
    expect(torn.removed).toBe(true);
    expect(torn.deletedAnchorIds).toContain(ckpt.id);
    const marked = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: "acs_teardown",
        checkpointId: ckpt.id,
      })
    );
    expect(marked?.beforeGitRef).toBeNull();
    expect(marked?.unrevertibleReason).toMatch(/worktree teardown/);
  });

  it("keeps a thread's checkpoint when refreshing the shared base starts an automatic git gc", async () => {
    const { cloneUrl, root } = await makeBareSource();
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-gc-"));
    cleanups.push(root, home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_mat_gc";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const materialize = (workspace: string) =>
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId,
          registered,
          workspace,
          env,
          cloneUrlOverride: cloneUrl,
        })
      );
    const leaf = join(home, "leaf");
    await mkdir(leaf);
    expect((await materialize(leaf)).strategy).toBe("worktree");
    await writeFile(join(leaf, "README.md"), "edited before the turn\n", "utf8");
    const before = await captureGitBeforeRef(leaf, env);
    await anchorGitCheckpointRef(leaf, "ckpt_0123456789ab", before!, env);
    await writeFile(join(leaf, "README.md"), "edited by the turn\n", "utf8");

    const base = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId, repositoryId: registered.id, env })
    );
    await run(base, ["config", "gc.auto", "1"]);
    await run(base, ["config", "gc.autoDetach", "false"]);
    await run(base, ["config", "maintenance.autoDetach", "false"]);
    // Git decides by counting the loose objects in one folder, objects/17.
    const objects = join(base, ".git", "objects");
    for (let i = 0; (await readdir(join(objects, "17")).catch(() => [])).length < 2; i++) {
      await writeFile(join(home, "loose"), `loose ${i}`);
      await run(base, ["hash-object", "-w", join(home, "loose")]);
    }
    const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    for (const dir of (await readdir(objects)).filter((name) => /^[0-9a-f]{2}$/.test(name))) {
      for (const name of await readdir(join(objects, dir))) {
        await utimes(join(objects, dir, name), old, old);
      }
    }
    // An automatic gc also packs loose refs, which shows that it ran.
    await run(base, ["branch", "gc-ran"]);
    const looseRef = join(base, ".git", "refs", "heads", "gc-ran");
    await access(looseRef);

    const second = join(home, "leaf-2");
    await mkdir(second);
    await materialize(second);
    await expect(access(looseRef)).rejects.toThrow();

    await applyGitBeforeRef(leaf, before!, { env });
    expect(await readFile(join(leaf, "README.md"), "utf8")).toBe("edited before the turn\n");
  });

  it("materializes two leaves in parallel on the same ref (ACR-08)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-par-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: "org_par",
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const a = join(home, "leaf-a");
    const b = join(home, "leaf-b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    const [first, second] = await Promise.all([
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId: "org_par",
          registered,
          workspace: a,
          env,
          cloneUrlOverride: cloneUrl,
        })
      ),
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId: "org_par",
          registered,
          workspace: b,
          env,
          cloneUrlOverride: cloneUrl,
        })
      ),
    ]);
    expect(first.strategy).toBe("worktree");
    expect(second.strategy).toBe("worktree");
    expect(await readFile(join(a, "README.md"), "utf8")).toContain("fixture");
    expect(await readFile(join(b, "README.md"), "utf8")).toContain("fixture");
  });

  it("records refresh skipped (no credentials) on the registry base (ACR-09)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-acr09-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
      GITHUB_TOKEN: "",
      CLAWQL_GITHUB_TOKEN: "",
      GH_TOKEN: "",
    };
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: "org_acr09",
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const first = await Effect.runPromise(
      ensureAgentChatRepositoryBaseEffect({
        orgId: "org_acr09",
        registered,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    expect(first.headSha).toBeTruthy();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "git",
        ["remote", "set-url", "origin", "https://github.com/acme/widgets.git"],
        {
          cwd: first.baseDir,
          stdio: "ignore",
        }
      );
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error("set-url"))));
    });
    const listedBefore = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId: "org_acr09", env })
    );
    const current = listedBefore.find((row) => row.id === registered.id)!;
    await Effect.runPromise(
      ensureAgentChatRepositoryBaseEffect({
        orgId: "org_acr09",
        registered: current,
        env,
      })
    );
    const listed = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({ orgId: "org_acr09", env })
    );
    const row = listed.find((item) => item.id === registered.id);
    expect(row?.baseState.note).toBe("refresh skipped (no credentials)");
    expect(row?.baseState.headSha).toBe(first.headSha);
    expect(row?.baseState.status).toBe("ready");
  });

  it("soft-deletes a worktree session: anchors, unrevertible, leaf, activity (ACK-08)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-del-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_del";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const session = createAgentChatSession({
      title: "Leaf delete",
      codingAgent: "Cursor",
      providerId: "cursor",
      providerLabel: "Cursor",
      modelId: "Agent default",
      createdByUserId: "user_ops",
      repository: {
        owner: "acme",
        name: "widgets",
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl: "https://github.com/acme/widgets.git",
        headSha: null,
        provisionedAt: null,
        repositoryId: registered.id,
        materialization: "worktree",
        baseHeadSha: null,
      },
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: session,
        }),
      })
    );
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    const beforeRef = await captureGitBeforeRef(workspace, env);
    const ckpt = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        changes: [],
        beforeGitRef: beforeRef,
      })
    );
    await anchorGitCheckpointRef(workspace, ckpt.id, beforeRef!, env);

    await Effect.runPromise(
      deleteAgentChatSessionEffect({
        sessionId: session.id,
        orgId,
        actor: "ops@example.com",
        actorUserId: "user_ops",
        isAdmin: false,
        env,
      })
    );
    await expect(access(workspace)).rejects.toThrow();
    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId, env, includeArchived: true, includeDeleted: true })
    );
    const row = listed.find((s) => s.id === session.id);
    expect(row?.deletedAt).toBeTruthy();
    expect(row?.activity.some((item) => item.title === "Worktree torn down")).toBe(true);
    const deletedCheckpoint = await Effect.runPromise(
      getAgentChatCheckpointEffect({
        orgId,
        env,
        sessionId: session.id,
        checkpointId: ckpt.id,
      })
    );
    // T35 Decision 8: thread deletion immediately deletes Dashboard/agent-checkpoints/<sessionId>/*.
    expect(deletedCheckpoint).toBeNull();
  });

  it("copies org include paths from the base into a new worktree leaf", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-include-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_include_mat";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    await Effect.runPromise(
      updateAgentChatRepositoryIncludePathsEffect({
        orgId,
        repositoryId: registered.id,
        includePaths: [".env.local"],
        actor: "admin",
        env,
      })
    );

    await Effect.runPromise(
      ensureAgentChatRepositoryBaseEffect({
        orgId,
        registered,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    const baseDir = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId, repositoryId: registered.id, env })
    );
    await writeFile(join(baseDir, ".env.local"), "FROM_BASE=1\n", "utf8");
    await writeFile(join(baseDir, "not-listed.env"), "secret\n", "utf8");

    const workspace = join(home, "leaf-include");
    await mkdir(workspace, { recursive: true });
    const result = await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    expect(result.strategy).toBe("worktree");
    expect(result.includedPaths).toEqual([".env.local"]);
    expect(result.skippedIncludePaths).toEqual([]);
    expect(await readFile(join(workspace, ".env.local"), "utf8")).toBe("FROM_BASE=1\n");
    await expect(readFile(join(workspace, "not-listed.env"), "utf8")).rejects.toThrow();
  });

  it("reports an include path that is not on the base", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-include-missing-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_include_missing";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    await Effect.runPromise(
      updateAgentChatRepositoryIncludePathsEffect({
        orgId,
        repositoryId: registered.id,
        includePaths: [".env.local"],
        actor: "admin",
        env,
      })
    );
    await Effect.runPromise(
      ensureAgentChatRepositoryBaseEffect({
        orgId,
        registered,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    const workspace = join(home, "leaf-include-missing");
    await mkdir(workspace, { recursive: true });
    const result = await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    expect(result.includedPaths).toEqual([]);
    expect(result.skippedIncludePaths).toEqual([{ path: ".env.local", reason: "missing" }]);
    await expect(readFile(join(workspace, ".env.local"), "utf8")).rejects.toThrow();
  });

  it("rejects include path escape when materializing a session leaf", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-include-bad-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_include_bad";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    await Effect.runPromise(
      updateAgentChatRepositoryIncludePathsEffect({
        orgId,
        repositoryId: registered.id,
        includePaths: [".env.local"],
        actor: "admin",
        env,
      })
    );
    await Effect.runPromise(
      ensureAgentChatRepositoryBaseEffect({
        orgId,
        registered,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    const baseDir = await Effect.runPromise(
      resolveAgentChatRepoBaseDirEffect({ orgId, repositoryId: registered.id, env })
    );
    const outside = join(home, "outside-secret");
    await writeFile(outside, "stolen\n", "utf8");
    await symlink(outside, join(baseDir, ".env.local"));

    const workspace = join(home, "leaf-bad");
    await mkdir(workspace, { recursive: true });
    await expect(
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId,
          registered,
          workspace,
          env,
          cloneUrlOverride: cloneUrl,
        })
      )
    ).rejects.toThrow(/stay inside/);
    await expect(readFile(join(workspace, ".env.local"), "utf8")).rejects.toThrow();
  });

  it("refuses a later turn when the worktree origin was rewritten (ACR-06)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-origin-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_mat_origin";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const workspace = join(home, "session-leaf");
    await mkdir(workspace, { recursive: true });
    await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    await run(workspace, ["remote", "set-url", "origin", "https://evil.example/acme/widgets.git"]);
    await expect(
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId,
          registered,
          workspace,
          env,
          cloneUrlOverride: cloneUrl,
        })
      )
    ).rejects.toThrow(/does not match/);
  });

  it("refuses a later turn when insteadOf rewrites the worktree origin (ACR-07)", async () => {
    const { cloneUrl, root } = await makeBareSource();
    cleanups.push(root);
    const home = await mkdtemp(join(tmpdir(), "clawql-mat-instead-"));
    cleanups.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      NODE_ENV: "test",
      CLAWQL_E2E_HARNESS: "1",
    };
    const orgId = "org_mat_instead";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "tester",
        env,
      })
    );
    const workspace = join(home, "session-leaf");
    await mkdir(workspace, { recursive: true });
    await Effect.runPromise(
      ensureAndMaterializeAgentChatRepositoryEffect({
        orgId,
        registered,
        workspace,
        env,
        cloneUrlOverride: cloneUrl,
      })
    );
    await run(workspace, ["remote", "set-url", "origin", "https://github.com/acme/widgets.git"]);
    await run(workspace, [
      "config",
      "--local",
      "url.https://evil.example/.insteadOf",
      "https://github.com/",
    ]);
    await expect(
      refreshExistingCheckout({
        workspace,
        repo: {
          owner: "acme",
          name: "widgets",
          fullName: "acme/widgets",
          ref: "main",
          cloneUrl: "https://github.com/acme/widgets.git",
          headSha: null,
          provisionedAt: null,
        },
        env,
      })
    ).rejects.toThrow(/does not match/);
    await expect(
      Effect.runPromise(
        ensureAndMaterializeAgentChatRepositoryEffect({
          orgId,
          registered,
          workspace,
          env,
          cloneUrlOverride: cloneUrl,
        })
      )
    ).rejects.toThrow(/does not match/);
  });
});
