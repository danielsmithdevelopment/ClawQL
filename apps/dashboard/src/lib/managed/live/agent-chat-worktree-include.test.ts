import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  copyAgentChatIncludePaths,
  copyAgentChatIncludePathsEffect,
  includeSkipNote,
  normalizeIncludePath,
  parseIncludePathsInput,
} from "./agent-chat-worktree-include";

describe("agent-chat-worktree-include", () => {
  const cleanups: string[] = [];
  afterEach(async () => {
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("normalizes relative include paths and rejects escape", () => {
    expect(normalizeIncludePath(".env.local")).toBe(".env.local");
    expect(normalizeIncludePath("config/.env.local")).toBe("config/.env.local");
    expect(parseIncludePathsInput(".env.local\nconfig/local.json")).toEqual([
      ".env.local",
      "config/local.json",
    ]);
    expect(() => normalizeIncludePath("../secret")).toThrow(/stay inside/);
    expect(() => normalizeIncludePath("/etc/passwd")).toThrow(/stay inside/);
    expect(() => normalizeIncludePath("foo/../../etc/passwd")).toThrow(/stay inside/);
    expect(() => parseIncludePathsInput([".env.local", "../escape"])).toThrow(/stay inside/);
  });

  it("copies only named files that exist in the base", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-include-copy-"));
    cleanups.push(root);
    const baseDir = join(root, "base");
    const workspace = join(root, "leaf");
    await mkdir(baseDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(join(baseDir, ".env.local"), "TOKEN=from-base\n", "utf8");
    await writeFile(join(baseDir, "README.md"), "# tracked\n", "utf8");

    const copied = await copyAgentChatIncludePaths({
      baseDir,
      workspace,
      includePaths: [".env.local", "missing.env"],
    });
    expect(copied.copied).toEqual([".env.local"]);
    expect(copied.skipped).toEqual([{ path: "missing.env", reason: "missing" }]);
    expect(includeSkipNote(copied.skipped)).toBe("missing.env is not on the org base");
    expect(await readFile(join(workspace, ".env.local"), "utf8")).toBe("TOKEN=from-base\n");
    await expect(readFile(join(workspace, "README.md"), "utf8")).rejects.toThrow();
  });

  it("does not execute copied files", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-include-exec-"));
    cleanups.push(root);
    const baseDir = join(root, "base");
    const workspace = join(root, "leaf");
    await mkdir(baseDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const marker = join(root, "EXECUTED");
    await writeFile(join(baseDir, ".env.local"), `#!/bin/sh\necho ran > '${marker}'\n`, "utf8");
    await chmod(join(baseDir, ".env.local"), 0o755);

    await Effect.runPromise(
      copyAgentChatIncludePathsEffect({
        baseDir,
        workspace,
        includePaths: [".env.local"],
      })
    );
    expect(await readFile(join(workspace, ".env.local"), "utf8")).toContain("#!/bin/sh");
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("rejects path escape from the base or the session workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-include-escape-"));
    cleanups.push(root);
    const baseDir = join(root, "base");
    const workspace = join(root, "leaf");
    const outside = join(root, "outside-secret");
    await mkdir(baseDir, { recursive: true });
    await mkdir(workspace, { recursive: true });
    await writeFile(outside, "stolen\n", "utf8");
    await writeFile(join(baseDir, ".env.local"), "ok\n", "utf8");
    await symlink(outside, join(baseDir, "escaped-link"));

    await expect(
      copyAgentChatIncludePaths({
        baseDir,
        workspace,
        includePaths: ["../outside-secret"],
      })
    ).rejects.toThrow(/stay inside/);
    await expect(
      copyAgentChatIncludePaths({
        baseDir,
        workspace,
        includePaths: ["/etc/passwd"],
      })
    ).rejects.toThrow(/stay inside/);
    await expect(
      copyAgentChatIncludePaths({
        baseDir,
        workspace,
        includePaths: ["escaped-link"],
      })
    ).rejects.toThrow(/stay inside/);
    await expect(readFile(join(workspace, "outside-secret"), "utf8")).rejects.toThrow();
  });
});
