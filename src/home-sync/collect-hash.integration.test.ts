/**
 * Integration: rewrite content with same byte length, restore mtime via utimes,
 * assert collect re-hashes (ctime changed).
 */
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectLocalSyncFiles,
  loadLocalHashCache,
  localHashCachePath,
  saveLocalHashCache,
} from "./collect.js";

describe("local hash cache integration", () => {
  let home = "";

  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
    home = "";
  });

  it("re-hashes after same-size rewrite + utimes mtime restore (ctime changes)", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-hash-int-"));
    const mem = join(home, "Memory");
    await mkdir(mem, { recursive: true });

    const abs = join(mem, "note.md");
    const bodyA = "# Note\n\nAAAAAAAA\n";
    const bodyB = "# Note\n\nBBBBBBBB\n";
    expect(Buffer.byteLength(bodyA)).toBe(Buffer.byteLength(bodyB));

    await writeFile(abs, bodyA);
    const first = await collectLocalSyncFiles(home, ["Memory"]);
    const shaA = first.get("Memory/note.md")!.sha256;

    const second = await collectLocalSyncFiles(home, ["Memory"]);
    expect(second.get("Memory/note.md")!.sha256).toBe(shaA);

    const before = await stat(abs);
    await writeFile(abs, bodyB);
    // Restore mtime like `touch -r` — ctime still bumps on write and utimes.
    await utimes(abs, before.atime, before.mtime);

    const third = await collectLocalSyncFiles(home, ["Memory"]);
    const shaB = third.get("Memory/note.md")!.sha256;
    expect(shaB).not.toBe(shaA);
    expect(await readFile(abs, "utf8")).toBe(bodyB);

    const cache = await loadLocalHashCache(home);
    expect(cache.files["Memory/note.md"]?.sha256).toBe(shaB);
    expect(localHashCachePath(home)).toContain(".clawql/sync-local-hash-cache.v1.json");
    // Real bigint mtimeNs (not mtimeMs*1e6): decimal string of nanoseconds.
    const mtimeNs = cache.files["Memory/note.md"]!.mtimeNs;
    expect(/^\d+$/.test(mtimeNs)).toBe(true);
    const stBig = await stat(abs, { bigint: true });
    expect(mtimeNs).toBe(stBig.mtimeNs.toString());
  });

  it("does not collect .clawql/ even when include is broad", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-hash-excl-"));
    await mkdir(join(home, "Memory"), { recursive: true });
    await mkdir(join(home, ".clawql"), { recursive: true });
    await writeFile(join(home, "Memory", "ok.md"), "ok\n");
    await writeFile(join(home, ".clawql", "sync-local-hash-cache.v1.json"), "{}\n");
    await writeFile(join(home, ".clawql", "other.json"), "x\n");
    const files = await collectLocalSyncFiles(home, ["Memory", ".clawql"]);
    expect([...files.keys()]).toEqual(["Memory/ok.md"]);
  });

  it("ignores forged cache entries that do not match local inode/size/mtime/ctime", async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-hash-remote-"));
    await mkdir(join(home, "Memory"), { recursive: true });
    const abs = join(home, "Memory", "x.md");
    await writeFile(abs, "hello-world\n");
    await saveLocalHashCache(home, {
      version: 1,
      files: {
        "Memory/x.md": {
          inode: 1,
          size: 999,
          mtimeNs: "1",
          ctimeMs: 1,
          sha256: "a".repeat(64),
        },
      },
    });
    const files = await collectLocalSyncFiles(home, ["Memory"]);
    expect(files.get("Memory/x.md")!.sha256).not.toBe("a".repeat(64));
  });
});
