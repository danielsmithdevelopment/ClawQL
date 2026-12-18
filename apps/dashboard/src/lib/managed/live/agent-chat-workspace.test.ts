import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  diffWorkspaceSnapshots,
  hideWhitespaceInDiff,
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
    const changes = diffWorkspaceSnapshots(new Map(), after, { authoredBy: "agent" });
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
    const changes = diffWorkspaceSnapshots(before, after, { authoredBy: "agent" });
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
