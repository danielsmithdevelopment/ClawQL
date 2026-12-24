import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import {
  listContainedWorkspaceFiles,
  readContainedUtf8File,
  resolveContainedExistingPath,
  resolveContainedWritePath,
  statContainedExistingPath,
  writeContainedUtf8File,
} from "./contained-path.js";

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

async function roots(): Promise<{
  readonly root: string;
  readonly outside: string;
}> {
  const base = await mkdtemp(join(tmpdir(), "clawql-contained-"));
  const root = join(base, "ws");
  const outside = join(base, "outside");
  await mkdir(root);
  await mkdir(outside);
  return { root, outside };
}

describe("contained workspace paths", () => {
  it("refuses a link to a file outside", async () => {
    const { root, outside } = await roots();
    const secret = join(outside, "secret.txt");
    await writeFile(secret, "OUTSIDE\n", "utf8");
    await symlink(secret, join(root, "file-link"));
    await expect(resolveContainedExistingPath(root, "file-link")).rejects.toThrow(/workspace/);
    await expect(readContainedUtf8File(root, "file-link")).rejects.toThrow(/workspace/);
  });

  it("refuses a link to a folder outside", async () => {
    const { root, outside } = await roots();
    await writeFile(join(outside, "nested.txt"), "OUTSIDE_DIR\n", "utf8");
    await symlink(outside, join(root, "dir-link"));
    await expect(resolveContainedExistingPath(root, "dir-link/nested.txt")).rejects.toThrow(
      /workspace/
    );
    await expect(readContainedUtf8File(root, "dir-link/nested.txt")).rejects.toThrow(/workspace/);
  });

  it("refuses a link to /proc/self/environ", async () => {
    const { root } = await roots();
    await symlink("/proc/self/environ", join(root, "environ-link"));
    let refused = false;
    try {
      await readContainedUtf8File(root, "environ-link");
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });

  it("refuses a ../ path", async () => {
    const { root, outside } = await roots();
    await writeFile(join(outside, "escaped.txt"), "ESCAPED\n", "utf8");
    await expect(resolveContainedExistingPath(root, "../outside/escaped.txt")).rejects.toThrow(
      /workspace/
    );
    await expect(resolveContainedWritePath(root, "../outside/escaped.txt")).rejects.toThrow(
      /workspace/
    );
  });

  it("refuses an absolute path", async () => {
    const { root, outside } = await roots();
    const secret = join(outside, "abs.txt");
    await writeFile(secret, "ABS\n", "utf8");
    await expect(resolveContainedExistingPath(root, secret)).rejects.toThrow(/absolute|workspace/i);
    await expect(resolveContainedWritePath(root, secret)).rejects.toThrow(/absolute|workspace/i);
  });

  it("refuses writing through a linked parent folder", async () => {
    const { root, outside } = await roots();
    await symlink(outside, join(root, "linked-parent"));
    await expect(resolveContainedWritePath(root, "linked-parent/pwned.txt")).rejects.toThrow(
      /workspace/
    );
    await expect(
      writeContainedUtf8File(root, "linked-parent/pwned.txt", "pwned\n")
    ).rejects.toThrow(/workspace/);
    await expect(readFile(join(outside, "pwned.txt"), "utf8")).rejects.toThrow();
  });

  it("refuses writing onto a link", async () => {
    const { root, outside } = await roots();
    const target = join(outside, "onto.txt");
    await writeFile(target, "ORIGINAL\n", "utf8");
    await symlink(target, join(root, "target-link"));
    await expect(resolveContainedWritePath(root, "target-link")).rejects.toThrow(/link|workspace/i);
    await expect(writeContainedUtf8File(root, "target-link", "nope\n")).rejects.toThrow(
      /link|workspace/i
    );
    expect(await readFile(target, "utf8")).toBe("ORIGINAL\n");
  });

  it("reads and writes a normal nested file", async () => {
    const { root } = await roots();
    await writeContainedUtf8File(root, "nested/dir/file.txt", "nested-ok\n");
    expect(await readContainedUtf8File(root, "nested/dir/file.txt")).toBe("nested-ok\n");
    expect(await resolveContainedExistingPath(root, "nested/dir/file.txt")).toContain(
      "nested/dir/file.txt"
    );
  });

  it("reads a link to another file inside the workspace", async () => {
    const { root } = await roots();
    await writeFile(join(root, "inside.txt"), "INSIDE\n", "utf8");
    await symlink(join(root, "inside.txt"), join(root, "inside-link"));
    expect(await readContainedUtf8File(root, "inside-link")).toBe("INSIDE\n");
  });

  it("works when the workspace root is reached through a link", async () => {
    const { root } = await roots();
    const linkedRoot = `${root}-link`;
    await symlink(root, linkedRoot);
    await writeContainedUtf8File(linkedRoot, "via-root.txt", "ROOT_LINK\n");
    expect(await readContainedUtf8File(linkedRoot, "via-root.txt")).toBe("ROOT_LINK\n");
  });

  it("lists a symlink as a link and never walks into it", async () => {
    const { root, outside } = await roots();
    await writeFile(join(outside, "hidden.txt"), "HIDDEN\n", "utf8");
    await writeFile(join(root, "visible.txt"), "VISIBLE\n", "utf8");
    await symlink(outside, join(root, "listed-dir-link"));
    await symlink(join(root, "visible.txt"), join(root, "listed-file-link"));
    const listed = await listContainedWorkspaceFiles(root);
    expect(listed).toContain("visible.txt");
    expect(listed).toContain("listed-dir-link");
    expect(listed).toContain("listed-file-link");
    expect(listed).not.toContain("hidden.txt");
    expect(listed.some((entry) => entry.includes("hidden.txt"))).toBe(false);
  });

  it("refuses to stat a named pipe without hanging", async () => {
    const { root } = await roots();
    await mkfifo(join(root, "pipe"));
    const outcome = await settleWithin(
      statContainedExistingPath(root, "pipe").then(
        (info) => ({ kind: "ok" as const, info }),
        (error: unknown) => ({ kind: "err" as const, error })
      ),
      2000
    );
    if (outcome.kind === "ok") {
      expect(outcome.info.isFile).toBe(false);
    } else {
      expect(String(outcome.error)).not.toMatch(/hung after/);
    }
  }, 4000);

  it("refuses to read a named pipe without hanging", async () => {
    const { root } = await roots();
    await mkfifo(join(root, "pipe"));
    await expect(settleWithin(readContainedUtf8File(root, "pipe"), 2000)).rejects.toThrow(
      /Not a file|workspace|pipe/i
    );
  }, 4000);

  it("refuses to write a named pipe without hanging", async () => {
    const { root } = await roots();
    await mkfifo(join(root, "pipe"));
    await expect(settleWithin(writeContainedUtf8File(root, "pipe", "nope\n"), 2000)).rejects.toThrow(
      /Not a file|workspace|pipe/i
    );
  }, 4000);

  it("keeps file writes available after four named-pipe writes", async () => {
    const { root } = await roots();
    await writeFile(join(root, "ok.txt"), "STILL_WRITABLE\n", "utf8");
    await Promise.all([0, 1, 2, 3].map((i) => mkfifo(join(root, `pipe-${i}`))));
    const blocked = [0, 1, 2, 3].map((i) =>
      writeContainedUtf8File(root, `pipe-${i}`, "nope\n").then(
        () => undefined,
        () => undefined
      )
    );
    await settleWithin(
      writeContainedUtf8File(root, "fresh.txt", "NEW_OK\n"),
      2000
    );
    expect(await readContainedUtf8File(root, "fresh.txt")).toBe("NEW_OK\n");
    expect(await readContainedUtf8File(root, "ok.txt")).toBe("STILL_WRITABLE\n");
    await Promise.all(blocked.map((pending) => settleWithin(pending, 2000).catch(() => undefined)));
  }, 6000);

  it("keeps file access available after four named-pipe stats", async () => {
    const { root } = await roots();
    await writeFile(join(root, "ok.txt"), "STILL_READABLE\n", "utf8");
    await Promise.all([0, 1, 2, 3].map((i) => mkfifo(join(root, `pipe-${i}`))));
    const blocked = [0, 1, 2, 3].map((i) =>
      statContainedExistingPath(root, `pipe-${i}`).then(
        () => undefined,
        () => undefined
      )
    );
    expect(await settleWithin(readContainedUtf8File(root, "ok.txt"), 2000)).toBe(
      "STILL_READABLE\n"
    );
    await Promise.all(blocked.map((pending) => settleWithin(pending, 2000).catch(() => undefined)));
  }, 6000);
});
