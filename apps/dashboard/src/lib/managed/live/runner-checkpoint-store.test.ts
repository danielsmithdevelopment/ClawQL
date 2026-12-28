/**
 * Rewind checkpoints on a customer's paired computer: git housekeeping in the
 * customer's own checkout cannot remove them, and nothing in that checkout shows
 * them. Runs the published runner client and real git.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { revokeRunnerEffect } from "@/lib/managed/live/runners";
import {
  git,
  readTree,
  startPairedConsole,
  waitFor,
  type ComputerHandle,
  type PairedConsole,
} from "../../../../test-utils/paired-computer-harness";

const ORG = "org_checkpoint_store";
const MISSING =
  /saved files for this checkpoint are missing on this computer\. nothing was changed/i;

type Thread = Awaited<ReturnType<PairedConsole["turn"]>>;

/** Each turn changes a tracked file and an untracked one, `.env.local`. */
const TURNS = {
  one: `fs.writeFileSync("app.txt", "app 1\\n"); fs.writeFileSync(".env.local", "UNTRACKED_SECRET_ONE\\n"); say("1");`,
  two: `fs.writeFileSync("app.txt", "app 2\\n"); fs.writeFileSync(".env.local", "UNTRACKED_SECRET_TWO\\n"); say("2");`,
  three: `fs.writeFileSync("app.txt", "app 3\\n"); fs.unlinkSync(".env.local"); fs.writeFileSync("extra.txt", "x\\n"); say("3");`,
};

const storeDir = (computer: ComputerHandle, sessionId: string): string =>
  join(computer.home, "runner", "checkpoint-stores", `${sessionId}.git`);

function backdateObjects(project: string): void {
  const objects = join(project, ".git", "objects");
  const old = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  for (const dir of readdirSync(objects).filter((name) => /^[0-9a-f]{2}$/.test(name))) {
    for (const name of readdirSync(join(objects, dir)))
      utimesSync(join(objects, dir, name), old, old);
  }
}

const HOUSEKEEPING: Record<string, (project: string) => void> = {
  "git gc --prune=now": (project) => {
    git(project, "gc", "--prune=now", "--quiet");
  },
  "automatic git gc with old objects": (project) => {
    // Git decides by counting the loose objects in one folder, objects/17.
    const counted = join(project, ".git", "objects", "17");
    for (let i = 0; !existsSync(counted) || readdirSync(counted).length < 2; i++) {
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: project, input: `loose ${i}` });
    }
    backdateObjects(project);
    git(project, "-c", "gc.auto=1", "-c", "gc.autoDetach=false", "gc", "--auto", "--quiet");
    expect(git(project, "count-objects")).toMatch(/^0 objects/);
  },
  "git worktree prune": (project) => {
    git(project, "worktree", "prune", "--expire=now");
    git(project, "prune", "--expire=now");
  },
  "git repack -ad": (project) => {
    git(project, "repack", "-a", "-d", "-q");
    git(project, "prune", "--expire=now");
  },
};

/** Every object in a repository, reachable or not, as one string. */
function allContent(repo: string): string {
  return execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
    cwd: repo,
    encoding: "latin1",
    maxBuffer: 256 * 1024 * 1024,
  });
}

describe("rewind checkpoints outlive git housekeeping in the customer's checkout", () => {
  let cloud: PairedConsole;
  const scratch: string[] = [];

  afterEach(async () => {
    await cloud?.close();
    for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const revert = (thread: Thread, checkpointRef = thread.checkpointRef) =>
    cloud.post({ action: "revert_turn", sessionId: thread.id, checkpointRef });

  async function threeTurns(): Promise<{
    computer: ComputerHandle;
    thread: Thread;
    checkpoints: string[];
  }> {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({ files: { "app.txt": "app 0\n" }, turns: TURNS });
    const checkpoints: string[] = [];
    let thread = await cloud.turn({ prompt: "run:one" });
    checkpoints.push(thread.checkpointRef ?? "");
    for (const name of ["two", "three"]) {
      thread = await cloud.turn({ prompt: `run:${name}`, sessionId: thread.id });
      checkpoints.push(thread.checkpointRef ?? "");
    }
    expect(new Set(checkpoints).size).toBe(3);
    return { computer, thread, checkpoints };
  }

  const files = (computer: ComputerHandle, thread: Thread): Record<string, string> =>
    Object.fromEntries(
      [...readTree(computer.worktree(thread.id))].map(([path, body]) => [
        path,
        Buffer.from(body, "base64").toString("utf8"),
      ])
    );

  async function expectEveryCheckpointReverts(
    computer: ComputerHandle,
    thread: Thread,
    checkpoints: readonly string[]
  ): Promise<void> {
    const expected = [
      { "app.txt": "app 2\n", ".env.local": "UNTRACKED_SECRET_TWO\n" },
      { "app.txt": "app 1\n", ".env.local": "UNTRACKED_SECRET_ONE\n" },
      { "app.txt": "app 0\n" },
    ];
    for (const [index, checkpoint] of [...checkpoints].reverse().entries()) {
      const reverted = await revert(thread, checkpoint);
      expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
      expect(files(computer, thread)).toEqual(expected[index]);
    }
  }

  for (const [name, run] of Object.entries(HOUSEKEEPING)) {
    it(`reverts every checkpoint after ${name} in the main checkout`, async () => {
      const { computer, thread, checkpoints } = await threeTurns();
      run(computer.project);
      await expectEveryCheckpointReverts(computer, thread, checkpoints);
    }, 60_000);
  }

  it("shows no checkpoint in the customer's repository, a push, a log or a clone", async () => {
    const { computer, thread, checkpoints } = await threeTurns();
    // A preview and a diff also have to picture the live untracked files.
    writeFileSync(join(computer.worktree(thread.id), "live.txt"), "UNTRACKED_SECRET_LIVE\n");
    const shown = await cloud.post({
      action: "preview_revert_turn",
      sessionId: thread.id,
      checkpointRef: thread.checkpointRef,
    });
    expect(shown.status, JSON.stringify(shown.body)).toBe(200);
    const diff = await cloud.get({
      sessionId: thread.id,
      diffScope: "turn",
      checkpointRef: thread.checkpointRef ?? "",
    });
    expect(JSON.stringify(diff.body)).toContain("UNTRACKED_SECRET_LIVE");

    const { project } = computer;
    const root = await mkdtemp(join(tmpdir(), "clawql-checkpoint-remotes-"));
    scratch.push(root);
    const remotes = ["mirror", "all"].map((name) => join(root, `${name}.git`));
    for (const remote of remotes) git(root, "init", "--bare", "-q", remote);
    git(project, "push", "-q", "--mirror", remotes[0]!);
    git(project, "push", "-q", "--all", remotes[1]!);
    const clones = [join(root, "clone.git"), join(root, "copy.git")];
    git(root, "clone", "-q", "--mirror", project, clones[0]!);
    git(root, "clone", "-q", "--mirror", "--no-local", project, clones[1]!);

    for (const repo of [project, ...remotes, ...clones]) {
      const refs = git(repo, "for-each-ref", "--format=%(refname)").trim().split("\n");
      expect(
        refs.every((ref) => ref.startsWith("refs/heads/")),
        refs.join(" ")
      ).toBe(true);
      expect(git(repo, "log", "--all", "--format=%s"), repo).toBe("init\n");
      expect(allContent(repo), repo).not.toContain("UNTRACKED_SECRET");
    }
    const worktreeRefs = git(computer.worktree(thread.id), "for-each-ref", "refs/worktree");
    expect(worktreeRefs).toBe("");
    // The search would find it: the private store has it.
    expect(allContent(storeDir(computer, thread.id))).toContain("UNTRACKED_SECRET_TWO");
    rmSync(join(computer.worktree(thread.id), "live.txt"));
    await expectEveryCheckpointReverts(computer, thread, checkpoints);
  }, 60_000);

  it("returns to a commit the agent replaced and git then deleted", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const amend = (message: string) => `
      const { execFileSync } = require("node:child_process");
      fs.writeFileSync("app.txt", "${message}\\n");
      execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-qa", ${
        message === "first" ? "" : '"--amend", '
      }"-m", "${message}"]);
      say("done");
    `;
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n" },
      turns: { first: amend("first"), second: amend("second") },
    });
    const opened = await cloud.turn({ prompt: "run:first" });
    const worktree = computer.worktree(opened.id);
    const head = git(worktree, "rev-parse", "HEAD");
    const thread = await cloud.turn({ prompt: "run:second", sessionId: opened.id });
    expect(git(worktree, "rev-parse", "HEAD")).not.toBe(head);

    git(computer.project, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
    git(computer.project, "gc", "--prune=now", "--quiet");
    expect(() => git(worktree, "cat-file", "-e", head.trim())).toThrow();

    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(git(worktree, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(worktree, "app.txt"), "utf8")).toBe("first\n");
    expect(git(worktree, "status", "--porcelain")).toBe("");
    git(worktree, "fsck", "--connectivity-only", "HEAD");
  }, 60_000);

  /** Rewrites this thread's checkpoints the way runners before the private store kept them. */
  function toLegacyLayout(computer: ComputerHandle, thread: Thread): void {
    const store = storeDir(computer, thread.id);
    const worktree = computer.worktree(thread.id);
    const registry = join(computer.home, "runner", "checkpoints", `${thread.id}.json`);
    const file = JSON.parse(readFileSync(registry, "utf8")) as {
      checkpoints: Record<string, { beforeGitRef: string; anchorRef: string }>;
    };
    for (const [id, row] of Object.entries(file.checkpoints)) {
      const pack = execFileSync("git", ["pack-objects", "--revs", "--stdout", "-q"], {
        cwd: store,
        input: `${row.beforeGitRef}\n`,
      });
      execFileSync("git", ["unpack-objects", "-q"], { cwd: worktree, input: pack });
      row.anchorRef = `refs/worktree/clawql/checkpoints/${id}`;
      git(worktree, "update-ref", row.anchorRef, row.beforeGitRef);
    }
    writeFileSync(registry, JSON.stringify(file));
    rmSync(store, { recursive: true, force: true });
  }

  it("moves checkpoints saved by an older runner when it starts, and they outlive git gc", async () => {
    const { computer, thread, checkpoints } = await threeTurns();
    await computer.disconnect();
    toLegacyLayout(computer, thread);
    computer.connect();
    await waitFor("the runner to move the checkpoints", () => {
      return git(computer.worktree(thread.id), "for-each-ref", "refs/worktree") === "";
    });
    git(computer.project, "gc", "--prune=now", "--quiet");
    expect(allContent(computer.project)).not.toContain("UNTRACKED_SECRET");
    await expectEveryCheckpointReverts(computer, thread, checkpoints);
  }, 60_000);

  it("says so, and changes nothing, when an older checkpoint was already lost", async () => {
    const { computer, thread } = await threeTurns();
    await computer.disconnect();
    toLegacyLayout(computer, thread);
    git(computer.project, "gc", "--prune=now", "--quiet");
    computer.connect();
    const before = files(computer, thread);
    for (const action of ["preview_revert_turn", "revert_turn"]) {
      const refused = await cloud.post({
        action,
        sessionId: thread.id,
        checkpointRef: thread.checkpointRef,
      });
      expect(refused.status, action).toBe(400);
      expect(refused.body.error, action).toMatch(MISSING);
    }
    expect(files(computer, thread)).toEqual(before);
    // Git will not fetch in a worktree with a ref to a missing object.
    expect(git(computer.worktree(thread.id), "for-each-ref", "refs/worktree")).toBe("");
    git(computer.worktree(thread.id), "fetch", "-q", computer.project);
  }, 60_000);

  it("never reverts part of a turn when one saved file is missing", async () => {
    const { computer, thread, checkpoints } = await threeTurns();
    const store = storeDir(computer, thread.id);
    const packs = join(store, "objects", "pack");
    const blob = execFileSync(
      "git",
      ["rev-parse", `refs/checkpoints/${checkpoints[2]}:.env.local`],
      {
        cwd: store,
        encoding: "utf8",
      }
    ).trim();
    for (const name of readdirSync(packs).filter((row) => row.endsWith(".pack"))) {
      const pack = readFileSync(join(packs, name));
      for (const ext of ["pack", "idx", "rev"]) {
        rmSync(join(packs, name.replace(/pack$/, ext)), { force: true });
      }
      execFileSync("git", ["unpack-objects", "-q"], { cwd: store, input: pack });
    }
    const loose = join(store, "objects", blob.slice(0, 2), blob.slice(2));
    chmodSync(loose, 0o600);
    rmSync(loose);

    const before = files(computer, thread);
    for (const action of ["preview_revert_turn", "revert_turn"]) {
      const refused = await cloud.post({
        action,
        sessionId: thread.id,
        checkpointRef: thread.checkpointRef,
      });
      expect(refused.status, action).toBe(400);
      expect(refused.body.error, action).toMatch(MISSING);
    }
    expect(files(computer, thread)).toEqual(before);
  }, 60_000);

  it("removes the saved files when a checkpoint is used up, a thread is deleted, and the computer is disconnected", async () => {
    const { computer, thread } = await threeTurns();
    const store = storeDir(computer, thread.id);
    expect(allContent(store)).toContain("UNTRACKED_SECRET_TWO");
    // Reverting turn three uses up the only checkpoint that held turn two's file.
    expect((await revert(thread)).status).toBe(200);
    expect(allContent(store)).not.toContain("UNTRACKED_SECRET_TWO");
    expect(allContent(store)).toContain("UNTRACKED_SECRET_ONE");

    const other = await cloud.turn({ prompt: "run:one", computer });
    const registry = (id: string) => join(computer.home, "runner", "checkpoints", `${id}.json`);
    expect(existsSync(storeDir(computer, other.id))).toBe(true);
    expect((await cloud.post({ action: "delete_session", sessionId: thread.id })).status).toBe(200);
    await waitFor(
      "the thread's store to go",
      () => !existsSync(store) && !existsSync(registry(thread.id))
    );
    expect(existsSync(storeDir(computer, other.id))).toBe(true);

    await Effect.runPromise(
      revokeRunnerEffect({
        orgId: ORG,
        runnerId: computer.runnerId,
        actorUserId: "user-owner",
        actorIsAdmin: false,
      })
    );
    await waitFor(
      "the last store to go",
      () => !existsSync(storeDir(computer, other.id)) && !existsSync(registry(other.id))
    );
    expect(readFileSync(join(computer.worktree(other.id), "app.txt"), "utf8")).toBe("app 1\n");
    expect(readFileSync(join(computer.project, "app.txt"), "utf8")).toBe("app 0\n");
  }, 60_000);
});
