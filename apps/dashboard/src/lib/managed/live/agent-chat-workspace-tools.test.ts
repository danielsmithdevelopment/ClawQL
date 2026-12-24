import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

async function mkfifo(path: string): Promise<void> {
  await execFileAsync("mkfifo", [path]);
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`hung after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";
import {
  listAgentChatWorkspaceFiles,
  normalizePreviewUrl,
  readAgentChatWorkspaceFile,
  resolveWorkspaceRelativePath,
  runAgentChatWorkspaceCommand,
  writeAgentChatWorkspaceFile,
} from "./agent-chat-workspace-tools";

async function withSessionWorkspace(options?: { readonly homeViaLink?: boolean }): Promise<{
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly workspace: string;
  readonly home: string;
}> {
  const realHome = await mkdtemp(join(tmpdir(), "clawql-ws-"));
  const home = options?.homeViaLink ? `${realHome}-link` : realHome;
  if (options?.homeViaLink) await symlink(realHome, home);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
  };
  const session = createAgentChatSession({
    title: "Workspace",
    codingAgent: null,
    providerId: null,
    providerLabel: null,
    modelId: null,
  });
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: "org_live",
      env,
      mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
    })
  );
  const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
  await mkdir(workspace, { recursive: true });
  return { env, sessionId: session.id, workspace, home };
}

async function readRefused(input: {
  readonly sessionId: string;
  readonly path: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  try {
    await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: input.sessionId,
      path: input.path,
      env: input.env,
    });
    return false;
  } catch {
    return true;
  }
}

describe("agent chat workspace tools", () => {
  it("rejects paths that leave the workspace and preview schemes that are not http", () => {
    expect(() => resolveWorkspaceRelativePath("/tmp/ws", "../secret")).toThrow(/workspace/);
    expect(() => normalizePreviewUrl("javascript:alert(1)")).toThrow(/http/);
    expect(normalizePreviewUrl("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  });

  it("edits a file and records the shell command exit status", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-ws-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
    };
    const session = createAgentChatSession({
      title: "Workspace",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "README.md"), "before\n", "utf8");

    await writeAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: session.id,
      path: "README.md",
      content: "after\n",
      env,
    });
    const read = await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: session.id,
      path: "README.md",
      env,
    });
    expect(read.content).toBe("after\n");
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: session.id,
        path: "README.md",
        content: "x".repeat(200_001),
        env,
      })
    ).rejects.toThrow(/200000 characters/);
    expect(
      await listAgentChatWorkspaceFiles({ orgId: "org_live", sessionId: session.id, env })
    ).toContain("README.md");

    await expect(
      runAgentChatWorkspaceCommand({
        orgId: "org_live",
        sessionId: session.id,
        command: "exit 3",
        kind: "shell",
        actor: "member@example.test",
        actorUserId: "user_member",
        isAdmin: false,
        env,
      })
    ).rejects.toThrow(/admin/i);
    const untouched = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId: "org_live", env })
    );
    expect(untouched?.lastCommandResult ?? null).toBeNull();

    const failed = await runAgentChatWorkspaceCommand({
      orgId: "org_live",
      sessionId: session.id,
      command: "exit 3",
      kind: "shell",
      actor: "dana@example.test",
      actorUserId: "user_admin",
      isAdmin: true,
      env,
    });
    expect(failed.lastCommandResult?.exitCode).toBe(3);
    expect(failed.lastCommandResult?.passed).toBe(false);
    expect(failed.activity.some((row) => row.detail === "exit 3" && row.wormEntryId)).toBe(true);
    const chain = await Effect.runPromise(
      loadManagedAuditChainRecordsEffect({ orgId: "org_live", env })
    );
    expect(
      chain.some((row) => row.action === "agent_chat.shell" && row.outcome.includes("exit 3"))
    ).toBe(true);
  });

  it("refuses to read a symlink to a file outside the workspace", async () => {
    const ctx = await withSessionWorkspace();
    const outside = join(ctx.home, "outside-secret.txt");
    await writeFile(outside, "OUTSIDE_FILE_SECRET\n", "utf8");
    await symlink(outside, join(ctx.workspace, "file-link"));
    expect(await readRefused({ sessionId: ctx.sessionId, path: "file-link", env: ctx.env })).toBe(
      true
    );
  });

  it("refuses to read through a symlink to a folder outside the workspace", async () => {
    const ctx = await withSessionWorkspace();
    const outsideDir = join(ctx.home, "outside-dir");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "nested.txt"), "OUTSIDE_DIR_SECRET\n", "utf8");
    await symlink(outsideDir, join(ctx.workspace, "dir-link"));
    expect(
      await readRefused({
        sessionId: ctx.sessionId,
        path: "dir-link/nested.txt",
        env: ctx.env,
      })
    ).toBe(true);
  });

  it("refuses to read a symlink to /proc/self/environ", async () => {
    const ctx = await withSessionWorkspace();
    await symlink("/proc/self/environ", join(ctx.workspace, "environ-link"));
    expect(
      await readRefused({ sessionId: ctx.sessionId, path: "environ-link", env: ctx.env })
    ).toBe(true);
  });

  it("rejects a ../ path", async () => {
    const ctx = await withSessionWorkspace();
    await writeFile(join(ctx.home, "escaped.txt"), "ESCAPED\n", "utf8");
    expect(
      await readRefused({ sessionId: ctx.sessionId, path: "../escaped.txt", env: ctx.env })
    ).toBe(true);
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: "../escaped.txt",
        content: "nope\n",
        env: ctx.env,
      })
    ).rejects.toThrow(/workspace|inside|contain/i);
  });

  it("rejects an absolute path", async () => {
    const ctx = await withSessionWorkspace();
    const outside = join(ctx.home, "abs-secret.txt");
    await writeFile(outside, "ABS_SECRET\n", "utf8");
    const stripped = outside.replace(/^\/+/, "");
    const decoy = join(ctx.workspace, stripped);
    await mkdir(dirname(decoy), { recursive: true });
    await writeFile(decoy, "STRIPPED_INSIDE\n", "utf8");
    expect(await readRefused({ sessionId: ctx.sessionId, path: outside, env: ctx.env })).toBe(true);
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: outside,
        content: "nope\n",
        env: ctx.env,
      })
    ).rejects.toThrow(/workspace|inside|contain|absolute/i);
    expect(await readFile(outside, "utf8")).toBe("ABS_SECRET\n");
  });

  it("refuses writing through a linked parent folder", async () => {
    const ctx = await withSessionWorkspace();
    const outsideDir = join(ctx.home, "write-outside-dir");
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(ctx.workspace, "linked-parent"));
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: "linked-parent/pwned.txt",
        content: "pwned\n",
        env: ctx.env,
      })
    ).rejects.toThrow(/workspace|inside|contain|symbolic|link/i);
    await expect(readFile(join(outsideDir, "pwned.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses writing onto a link", async () => {
    const ctx = await withSessionWorkspace();
    const outside = join(ctx.home, "write-onto-link.txt");
    await writeFile(outside, "ORIGINAL\n", "utf8");
    await symlink(outside, join(ctx.workspace, "target-link"));
    await expect(
      writeAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: "target-link",
        content: " overwritten\n",
        env: ctx.env,
      })
    ).rejects.toThrow(/workspace|inside|contain|symbolic|link/i);
    expect(await readFile(outside, "utf8")).toBe("ORIGINAL\n");
  });

  it("reads and writes a normal nested file", async () => {
    const ctx = await withSessionWorkspace();
    await writeAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      path: "nested/dir/file.txt",
      content: "nested-ok\n",
      env: ctx.env,
    });
    const read = await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      path: "nested/dir/file.txt",
      env: ctx.env,
    });
    expect(read.content).toBe("nested-ok\n");
    expect(
      await listAgentChatWorkspaceFiles({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        env: ctx.env,
      })
    ).toContain("nested/dir/file.txt");
  });

  it("reads a link to another file inside the workspace", async () => {
    const ctx = await withSessionWorkspace();
    await writeFile(join(ctx.workspace, "inside.txt"), "INSIDE_OK\n", "utf8");
    await symlink(join(ctx.workspace, "inside.txt"), join(ctx.workspace, "inside-link"));
    const read = await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      path: "inside-link",
      env: ctx.env,
    });
    expect(read.content).toBe("INSIDE_OK\n");
  });

  it("works when the workspace root is reached through a link", async () => {
    const ctx = await withSessionWorkspace({ homeViaLink: true });
    await writeAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      path: "via-root-link.txt",
      content: "ROOT_LINK_OK\n",
      env: ctx.env,
    });
    const read = await readAgentChatWorkspaceFile({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      path: "via-root-link.txt",
      env: ctx.env,
    });
    expect(read.content).toBe("ROOT_LINK_OK\n");
  });

  it("lists a symlink as a link and never walks into it", async () => {
    const ctx = await withSessionWorkspace();
    const outsideDir = join(ctx.home, "list-outside-dir");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "hidden-from-list.txt"), "SHOULD_NOT_LIST\n", "utf8");
    await writeFile(join(ctx.workspace, "visible.txt"), "VISIBLE\n", "utf8");
    await symlink(outsideDir, join(ctx.workspace, "listed-dir-link"));
    await symlink(join(ctx.workspace, "visible.txt"), join(ctx.workspace, "listed-file-link"));
    const listed = await listAgentChatWorkspaceFiles({
      orgId: "org_live",
      sessionId: ctx.sessionId,
      env: ctx.env,
    });
    expect(listed).toContain("visible.txt");
    expect(listed.some((entry) => entry.includes("listed-dir-link"))).toBe(true);
    expect(listed.some((entry) => entry.includes("listed-file-link"))).toBe(true);
    expect(listed.some((entry) => entry.includes("hidden-from-list.txt"))).toBe(false);
    expect((await lstat(join(ctx.workspace, "listed-dir-link"))).isSymbolicLink()).toBe(true);
  });

  it("refuses to read a named pipe without hanging", async () => {
    const ctx = await withSessionWorkspace();
    await mkfifo(join(ctx.workspace, "pipe"));
    await expect(
      settleWithin(
        readAgentChatWorkspaceFile({
          orgId: "org_live",
          sessionId: ctx.sessionId,
          path: "pipe",
          env: ctx.env,
        }),
        2000
      )
    ).rejects.toThrow(/Not a file|workspace|pipe/i);
  }, 4000);

  it("keeps workspace reads available after four named pipes", async () => {
    const ctx = await withSessionWorkspace();
    await writeFile(join(ctx.workspace, "ok.txt"), "STILL_READABLE\n", "utf8");
    await Promise.all([0, 1, 2, 3].map((i) => mkfifo(join(ctx.workspace, `pipe-${i}`))));
    const blocked = [0, 1, 2, 3].map((i) =>
      readAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: `pipe-${i}`,
        env: ctx.env,
      }).then(
        () => undefined,
        () => undefined
      )
    );
    const read = await settleWithin(
      readAgentChatWorkspaceFile({
        orgId: "org_live",
        sessionId: ctx.sessionId,
        path: "ok.txt",
        env: ctx.env,
      }),
      2000
    );
    expect(read.content).toBe("STILL_READABLE\n");
    await Promise.all(blocked.map((pending) => settleWithin(pending, 2000).catch(() => undefined)));
  }, 6000);
});
