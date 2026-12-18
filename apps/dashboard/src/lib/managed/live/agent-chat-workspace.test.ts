import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  applyWorkspaceSnapshot,
  captureWorkspaceSnapshot,
  deserializeWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  hideWhitespaceInDiff,
  isSafeWorkspaceRelativeKey,
  isSafeWorkspaceRelativePath,
  snapshotWorkspace,
} from "./agent-chat-workspace";

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-ws-"));
}

describe("agent chat workspace diffs (Track C2)", () => {
  it("emits binary placeholders instead of crashing", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "plain.txt"), "hello\n", "utf8");
    await writeFile(join(root, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const after = await snapshotWorkspace(root);
    const { changes } = diffWorkspaceSnapshots(new Map(), after, { authoredBy: "agent" });
    const text = changes.find((row) => row.path === "plain.txt");
    const binary = changes.find((row) => row.path === "blob.bin");
    expect(text?.kind).toBe("text");
    expect(binary?.kind).toBe("binary");
    expect(binary?.diff).toMatch(/Binary file/);
  });

  it("detects renames by matching content hashes", async () => {
    const root = await tempRoot();
    const beforeDir = join(root, "before");
    const afterDir = join(root, "after");
    await mkdir(beforeDir, { recursive: true });
    await mkdir(afterDir, { recursive: true });
    await writeFile(join(beforeDir, "old-name.ts"), " const x = 1;\n", "utf8");
    await writeFile(join(afterDir, "new-name.ts"), " const x = 1;\n", "utf8");
    const before = await snapshotWorkspace(beforeDir);
    const after = await snapshotWorkspace(afterDir);
    const { changes, truncated } = diffWorkspaceSnapshots(before, after, {
      authoredBy: "agent",
    });
    expect(truncated).toBe(false);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.status).toBe("renamed");
    expect(changes[0]?.renamedFrom).toBe("old-name.ts");
    expect(changes[0]?.path).toBe("new-name.ts");
  });

  it("hides whitespace-only churn", () => {
    const filtered = hideWhitespaceInDiff("--- before\n+++ after\n-foo\n+   \n+bar\n");
    expect(filtered).toContain("+bar");
    expect(filtered).toContain("-foo");
    expect(filtered.split("\n").some((line) => line === "+   ")).toBe(false);
  });
});

describe("agent chat workspace snapshot safety (C3 / D-prep)", () => {
  it("reports truncation when the walk hits maxFiles", async () => {
    const root = await tempRoot();
    for (let i = 0; i < 12; i += 1) {
      await writeFile(join(root, `f${String(i).padStart(3, "0")}.txt`), `${i}\n`, "utf8");
    }
    const capped = await captureWorkspaceSnapshot(root, { maxFiles: 10 });
    expect(capped.truncated).toBe(true);
    expect(capped.files.size).toBe(10);
    const full = await captureWorkspaceSnapshot(root, { maxFiles: 50 });
    expect(full.truncated).toBe(false);
    expect(full.files.size).toBe(12);
  });

  it("only deletes removeOnly paths — never live∖before (truncated shift)", async () => {
    const root = await tempRoot();
    // Create 12 files; snapshot with cap 10 so "late" files sit outside the window.
    for (let i = 0; i < 12; i += 1) {
      await writeFile(join(root, `f${String(i).padStart(3, "0")}.txt`), `orig-${i}\n`, "utf8");
    }
    const before = await captureWorkspaceSnapshot(root, { maxFiles: 10 });
    expect(before.truncated).toBe(true);

    // Delete an early file so the live walk window shifts.
    const { unlink } = await import("node:fs/promises");
    await unlink(join(root, "f000.txt"));
    // Agent "adds" one orphan.
    await writeFile(join(root, "orphan.txt"), "new\n", "utf8");

    const applied = await applyWorkspaceSnapshot(root, before.files, {
      removeOnly: new Set(["orphan.txt"]),
    });
    expect(applied.removed).toBe(1);
    await expect(readFile(join(root, "orphan.txt"), "utf8")).rejects.toThrow();

    // Untouched files that fell into the live window after the shift must survive.
    for (let i = 1; i < 12; i += 1) {
      const name = `f${String(i).padStart(3, "0")}.txt`;
      await expect(access(join(root, name))).resolves.toBeUndefined();
    }
  });

  it("flags change-list truncation past WORKSPACE_DIFF_MAX_CHANGES", async () => {
    const root = await tempRoot();
    const before = new Map();
    const after = new Map();
    for (let i = 0; i < 45; i += 1) {
      const path = `n${i}.txt`;
      after.set(path, {
        hash: `h${i}`,
        text: `${i}\n`,
        kind: "text" as const,
      });
    }
    const { changes, truncated } = diffWorkspaceSnapshots(before, after, {
      authoredBy: "agent",
    });
    expect(truncated).toBe(true);
    expect(changes).toHaveLength(40);
  });

  it("drops absolute and .. snapshot keys before write/unlink", async () => {
    const root = await tempRoot();
    const decoded = deserializeWorkspaceSnapshot(
      {
        "ok.txt": { hash: "abc", text: "hi\n", kind: "text" },
        "../escape.txt": { hash: "def", text: "nope\n", kind: "text" },
        "/abs.txt": { hash: "ghi", text: "nope\n", kind: "text" },
      },
      { root }
    );
    expect(decoded.dropped).toBe(2);
    expect([...decoded.files.keys()]).toEqual(["ok.txt"]);
    expect(isSafeWorkspaceRelativeKey("../escape.txt")).toBe(false);
    expect(isSafeWorkspaceRelativePath("/abs.txt", root)).toBe(false);
  });
});
