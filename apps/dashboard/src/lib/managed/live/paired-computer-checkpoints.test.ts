/**
 * T40 rows for a thread that runs on a customer's paired computer.
 *
 * Every step goes through the Agent Chat API route, the runner API routes and
 * the published runner client. The coding agent is a scripted ACP process.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { markAgentChatCheckpointsUnrevertibleEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import {
  git,
  readTree,
  startPairedConsole,
  waitFor,
  type ComputerHandle,
  type PairedConsole,
} from "../../../../test-utils/paired-computer-harness";
import { Effect } from "effect";

const ORG = "org_paired_computer";

type Thread = Awaited<ReturnType<PairedConsole["turn"]>>;

const sha256 = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");

/** Files, index, HEAD, branches and stash of the customer's own checkout. */
function customerCheckout(computer: ComputerHandle): Record<string, unknown> {
  const project = computer.project;
  return {
    files: [...readTree(project)],
    index: sha256(readFileSync(join(project, ".git", "index"))),
    head: git(project, "rev-parse", "HEAD"),
    branch: git(project, "symbolic-ref", "HEAD"),
    branches: git(project, "for-each-ref", "refs/heads", "refs/tags", "refs/stash")
      .split("\n")
      .filter((line) => !line.includes("refs/heads/ontologiql/")),
    config: readFileSync(join(project, ".git", "config"), "utf8"),
  };
}

const storeDir = (computer: ComputerHandle, sessionId: string): string =>
  join(computer.home, "runner", "checkpoint-stores", `${sessionId}.git`);

function checkpointRefs(computer: ComputerHandle, sessionId: string): string {
  return git(storeDir(computer, sessionId), "for-each-ref");
}

describe("T40 checkpoints and revert on a customer's computer", () => {
  let cloud: PairedConsole;

  afterEach(async () => {
    await cloud?.close();
  });

  const revert = (thread: Thread) =>
    cloud.post({
      action: "revert_turn",
      sessionId: thread.id,
      checkpointRef: thread.checkpointRef,
    });
  const preview = async (thread: Thread) => {
    const res = await cloud.post({
      action: "preview_revert_turn",
      sessionId: thread.id,
      checkpointRef: thread.checkpointRef,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.preview as {
      files: { path: string; action: string }[];
      skippedPaths: string[];
      truncated: boolean;
      warning: string | null;
    };
  };

  it("ACK-01 keeps every untouched file when an early file is deleted in a 260-file project", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: Object.fromEntries(
        Array.from({ length: 260 }, (_, i) => [
          `src/f${String(i).padStart(3, "0")}.txt`,
          `file ${i}\n`,
        ])
      ),
      turns: {
        edit: `
          fs.unlinkSync("src/f000.txt");
          fs.writeFileSync("src/added.txt", "added\\n");
          fs.writeFileSync("src/f259.txt", "changed\\n");
          say("done");
        `,
      },
    });
    const thread = await cloud.turn({ prompt: "run:edit" });
    const worktree = computer.worktree(thread.id);
    expect(existsSync(join(worktree, "src/f000.txt"))).toBe(false);
    expect(existsSync(join(worktree, "src/added.txt"))).toBe(true);

    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    const after = readTree(worktree);
    expect(after.size).toBe(260);
    expect(after).toEqual(readTree(computer.project));
  }, 60_000);

  it("ACK-02 reverts after `git gc --prune=now` in the customer's project", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n" },
      turns: {
        one: `fs.writeFileSync("app.txt", "one\\n"); fs.writeFileSync("draft.txt", "draft one\\n"); say("1");`,
        two: `fs.writeFileSync("app.txt", "two\\n"); fs.writeFileSync("draft.txt", "draft two\\n"); say("2");`,
      },
    });
    const first = await cloud.turn({ prompt: "run:one" });
    // The second checkpoint is a commit nothing but the anchor ref points to.
    const second = await cloud.turn({ prompt: "run:two", sessionId: first.id });
    const worktree = computer.worktree(second.id);
    const before = checkpointRefs(computer, second.id);
    expect(before).toContain(`refs/checkpoints/${second.checkpointRef}`);

    git(computer.project, "reflog", "expire", "--expire=now", "--all");
    git(computer.project, "gc", "--prune=now", "--quiet");
    expect(checkpointRefs(computer, second.id)).toBe(before);

    const reverted = await revert(second);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(readFileSync(join(worktree, "app.txt"), "utf8")).toBe("one\n");
    expect(readFileSync(join(worktree, "draft.txt"), "utf8")).toBe("draft one\n");
  }, 60_000);

  it("ACK-03 restores a turn with more changes than one list can show, and leaves nothing behind", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "keep.txt": "keep\n", "edit.txt": "before\n" },
      turns: {
        many: `
          fs.writeFileSync("edit.txt", "after\\n");
          for (let i = 0; i < 520; i++) fs.writeFileSync("new" + String(i).padStart(3, "0") + ".txt", "x\\n");
          say("done");
        `,
      },
    });
    const thread = await cloud.turn({ prompt: "run:many" });
    const shown = await preview(thread);
    expect(shown.truncated).toBe(true);
    expect(shown.files).toHaveLength(500);

    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(readTree(computer.worktree(thread.id))).toEqual(readTree(computer.project));
    const outcome = (await cloud.audit("agent_chat.revert_turn")).at(-1)?.outcome;
    expect(outcome).toContain("restored 1, removed 520");
  }, 90_000);

  it("ACK-04 restores a large file and a binary, and names every file it cannot restore before the person commits", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const large = Buffer.alloc(200_000, "a");
    const binary = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 256));
    const computer = await cloud.pairComputer({
      files: { "large.txt": large, "logo.bin": binary },
      turns: {
        first: `say("ready");`,
        edit: `
          fs.writeFileSync("large.txt", "b".repeat(200000));
          fs.writeFileSync("logo.bin", Buffer.from([0, 1, 2, 0]));
          for (const name of fs.readdirSync(".")) {
            if (name.endsWith(".raw")) fs.writeFileSync(name, "replaced\\n");
          }
          say("done");
        `,
      },
    });
    const opened = await cloud.turn({ prompt: "run:first" });
    const worktree = computer.worktree(opened.id);
    // Over the 25 MB a checkpoint keeps for files git does not track.
    const tooBig = Array.from({ length: 7 }, (_, i) => `scan${i}.raw`);
    for (const name of tooBig) {
      await writeFile(join(worktree, name), "");
      await truncate(join(worktree, name), 26 * 1024 * 1024);
    }
    const thread = await cloud.turn({ prompt: "run:edit", sessionId: opened.id });

    const shown = await preview(thread);
    expect(shown.skippedPaths).toEqual(tooBig);
    expect(shown.warning).toContain("scan0.raw");
    expect(shown.warning).toContain("and 2 more");
    expect(shown.warning).toMatch(/will not restore/i);
    expect(shown.files).toEqual([
      { path: "large.txt", action: "restore" },
      { path: "logo.bin", action: "restore" },
    ]);

    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(readFileSync(join(worktree, "large.txt")).equals(large)).toBe(true);
    expect(readFileSync(join(worktree, "logo.bin")).equals(binary)).toBe(true);
  }, 90_000);

  it("ACK-05 refuses the revert when the audit log fails, and changes nothing on the computer", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n", "gone.txt": "gone\n" },
      turns: {
        edit: `
          fs.writeFileSync("app.txt", "edited\\n");
          fs.unlinkSync("gone.txt");
          fs.writeFileSync("new.txt", "new\\n");
          say("done");
        `,
      },
    });
    const thread = await cloud.turn({ prompt: "run:edit" });
    const before = readTree(computer.worktree(thread.id));
    const refs = checkpointRefs(computer, thread.id);

    await cloud.breakAudit();
    const refused = await revert(thread);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/could not seal audit record/i);
    // The computer keeps polling, so a queued rewind would have arrived by now.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(cloud.delivered().map((row) => row.kind)).not.toContain("checkpoint.rewind");
    expect(readTree(computer.worktree(thread.id))).toEqual(before);
    expect(checkpointRefs(computer, thread.id)).toBe(refs);

    await cloud.restoreAudit();
    expect((await revert(thread)).status).toBe(200);
    expect(readTree(computer.worktree(thread.id))).toEqual(readTree(computer.project));
  }, 60_000);

  it("ACK-06 records the intent before the files change, then the outcome with both counts", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" },
      turns: {
        edit: `
          fs.writeFileSync("a.txt", "A\\n");
          fs.unlinkSync("b.txt");
          fs.writeFileSync("n1.txt", "1\\n");
          fs.writeFileSync("n2.txt", "2\\n");
          fs.writeFileSync("n3.txt", "3\\n");
          say("done");
        `,
      },
    });
    const thread = await cloud.turn({ prompt: "run:edit" });
    const worktree = computer.worktree(thread.id);

    let atDelivery: { outcomes: string[]; file: string } | null = null;
    cloud.beforeDelivery("checkpoint.rewind", async () => {
      atDelivery = {
        outcomes: (await cloud.audit("agent_chat.revert_turn")).map((row) => row.outcome),
        file: readFileSync(join(worktree, "a.txt"), "utf8"),
      };
    });
    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
    expect(readFileSync(join(worktree, "a.txt"), "utf8")).toBe("a\n");

    expect(atDelivery).toEqual({
      outcomes: [`${thread.checkpointRef}: sealing before runner rewind`],
      file: "A\n",
    });
    const chain = await cloud.audit("agent_chat.revert_turn");
    expect(chain).toHaveLength(2);
    expect(chain[1]?.outcome).toContain("restored 2, removed 3");
    expect(chain[1]?.outcome).toContain(`intent=${chain[0]?.id}`);
    const activity = (reverted.body.session as Thread).activity;
    expect(activity.find((row) => row.title === "Rewound on your computer")?.wormEntryId).toBe(
      chain[1]?.id
    );
  }, 60_000);

  it("ACK-08 removes the worktree and its checkpoints when a thread is deleted, and leaves the checkout alone", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n" },
      turns: {
        edit: `fs.writeFileSync("app.txt", "agent\\n"); fs.writeFileSync("n.txt", "n\\n"); say("done");`,
      },
    });
    git(computer.project, "branch", "customer-feature");
    await writeFile(join(computer.project, "app.txt"), "customer edit\n");
    await writeFile(join(computer.project, "notes.txt"), "customer note\n");
    const checkout = customerCheckout(computer);

    const online = await cloud.turn({ prompt: "run:edit" });
    const offline = await cloud.turn({ prompt: "run:edit" });
    const traces = (id: string) => ({
      worktree: existsSync(computer.worktree(id)),
      registry: existsSync(join(computer.home, "runner", "checkpoints", `${id}.json`)),
      checkpoints: existsSync(storeDir(computer, id)),
      registered: git(computer.project, "worktree", "list", "--porcelain").includes(id),
    });
    const present = { worktree: true, registry: true, checkpoints: true, registered: true };
    const removed = { worktree: false, registry: false, checkpoints: false, registered: false };
    expect(traces(online.id)).toEqual(present);
    expect(traces(offline.id)).toEqual(present);

    expect((await cloud.post({ action: "delete_session", sessionId: online.id })).status).toBe(200);
    await waitFor("the first folder to go", () => !traces(online.id).worktree);
    expect(traces(online.id)).toEqual(removed);
    expect(traces(offline.id)).toEqual(present);

    await computer.disconnect();
    expect((await cloud.post({ action: "delete_session", sessionId: offline.id })).status).toBe(
      200
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(traces(offline.id)).toEqual(present);
    computer.connect();
    await waitFor("the second folder to go", () => !traces(offline.id).worktree);
    expect(traces(offline.id)).toEqual(removed);

    expect(customerCheckout(computer)).toEqual(checkout);
  }, 60_000);

  it("ACK-09 keeps the thread deleted and says so when the computer cannot remove the folder", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      turns: {
        lock: `fs.mkdirSync("locked"); fs.writeFileSync("locked/file.txt", "x\\n"); say("done");`,
      },
    });
    const thread = await cloud.turn({ prompt: "run:lock" });
    const locked = join(computer.worktree(thread.id), "locked");
    await chmod(locked, 0o500);
    try {
      expect((await cloud.post({ action: "delete_session", sessionId: thread.id })).status).toBe(
        200
      );
      const saved = await waitFor("the computer to report the failure", async () => {
        const row = await cloud.saved(thread.id);
        return row.activity.some((item) => item.title === "Folder could not be removed")
          ? row
          : null;
      });
      expect(existsSync(join(locked, "file.txt"))).toBe(true);
      expect(saved.deletedAt).toBeTruthy();
      expect(JSON.stringify(saved.activity)).not.toMatch(/folder (was )?removed/i);
      expect((await cloud.get({ sessionId: thread.id })).status).toBe(404);
      const listed = await cloud.get({ includeArchived: "1" });
      expect((listed.body.sessions as Thread[]).map((row) => row.id)).not.toContain(thread.id);
    } finally {
      await chmod(locked, 0o700);
    }
  }, 60_000);

  it("ACK-10 refuses to revert with the saved reason", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n" },
      turns: { edit: `fs.writeFileSync("app.txt", "edited\\n"); say("done");` },
    });
    const thread = await cloud.turn({ prompt: "run:edit" });
    const reason = "the worktree was replaced on March 3";
    await Effect.runPromise(
      markAgentChatCheckpointsUnrevertibleEffect({ orgId: ORG, sessionId: thread.id, reason })
    );

    for (const action of ["preview_revert_turn", "revert_turn"]) {
      const refused = await cloud.post({
        action,
        sessionId: thread.id,
        checkpointRef: thread.checkpointRef,
      });
      expect(refused.status, action).toBe(400);
      expect(refused.body.error, action).toContain(reason);
    }
    expect(readFileSync(join(computer.worktree(thread.id), "app.txt"), "utf8")).toBe("edited\n");
    expect(cloud.delivered().map((row) => row.kind)).not.toContain("checkpoint.rewind");
  }, 60_000);

  it("ACK-11 leaves the customer's uncommitted work byte for byte the same", async () => {
    cloud = await startPairedConsole({ orgId: ORG });
    const computer = await cloud.pairComputer({
      files: { "app.txt": "base\n", "staged.txt": "base\n", "src/deep.txt": "deep\n" },
      turns: {
        edit: `
          fs.writeFileSync("app.txt", "agent\\n");
          fs.unlinkSync("staged.txt");
          fs.writeFileSync("notes.txt", "agent notes\\n");
          say("done");
        `,
      },
    });
    const thread = await cloud.turn({ prompt: "run:edit" });
    const project = computer.project;
    await writeFile(join(project, "staged.txt"), "customer staged\n");
    git(project, "add", "staged.txt");
    await appendFile(join(project, "app.txt"), "customer unstaged\n");
    await mkdir(join(project, "scratch"));
    await writeFile(join(project, "scratch/notes.txt"), "customer untracked\n");
    await writeFile(join(project, "notes.txt"), "customer notes\n");
    const checkout = customerCheckout(computer);
    const status = git(project, "--no-optional-locks", "status", "--porcelain", "-uall");

    const reverted = await revert(thread);
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);

    expect(customerCheckout(computer)).toEqual(checkout);
    expect(git(project, "--no-optional-locks", "status", "--porcelain", "-uall")).toBe(status);
    const worktree = computer.worktree(thread.id);
    expect(readFileSync(join(worktree, "app.txt"), "utf8")).toBe("base\n");
    expect(readFileSync(join(worktree, "staged.txt"), "utf8")).toBe("base\n");
    expect(existsSync(join(worktree, "notes.txt"))).toBe(false);
  }, 60_000);
});
