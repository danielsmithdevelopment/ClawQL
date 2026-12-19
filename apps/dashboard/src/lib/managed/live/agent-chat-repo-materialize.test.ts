import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  anchorGitCheckpointRef,
  captureGitBeforeRef,
  listClawqlWorktreeCheckpointIds,
} from "./agent-chat-git-checkpoint";
import {
  getAgentChatCheckpointEffect,
  persistAgentChatCheckpointEffect,
} from "./agent-chat-checkpoints";
import {
  clearCowProbeCacheForTests,
  ensureAndMaterializeAgentChatRepositoryEffect,
  evictAgentChatRepositoryBaseEffect,
  probeCowSupport,
  teardownSessionWorktreeEffect,
} from "./agent-chat-repo-materialize";
import {
  addAgentChatRegisteredRepositoryEffect,
  resolveAgentChatRepoBaseDirEffect,
} from "./agent-chat-repository-registry";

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
});
