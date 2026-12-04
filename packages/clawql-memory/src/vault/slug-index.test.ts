import { mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listVaultMarkdownRelPaths } from "./slug-index.js";

describe("listVaultMarkdownRelPaths (C7)", () => {
  it("returns sorted paths when uncapped (maxFiles <= 0)", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-slug-uncap-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    // Create out of lexical order so FS order may differ from sorted order.
    for (const name of ["z.md", "a.md", "m.md"]) {
      await writeFile(join(vault, "Memory", name), `# ${name}\n`);
    }
    const paths = await listVaultMarkdownRelPaths(vault, "Memory", 0);
    expect(paths).toEqual(["Memory/a.md", "Memory/m.md", "Memory/z.md"]);
  });

  it("caps after full walk + sort when maxFiles > 0 (lexicographic prefix)", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-slug-cap-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    // Create reverse order so an early-stop walk would have preferred z/c over a/b.
    for (const name of ["z.md", "c.md", "b.md", "a.md"]) {
      await writeFile(join(vault, "Memory", name), `# ${name}\n`);
    }
    const paths = await listVaultMarkdownRelPaths(vault, "Memory", 2);
    expect(paths).toEqual(["Memory/a.md", "Memory/b.md"]);
  });

  it("N>2000 listing is deterministic across two walks", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-slug-2k-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    const n = 2100;
    for (let i = 0; i < n; i++) {
      await writeFile(
        join(vault, "Memory", `note-${String(i).padStart(5, "0")}.md`),
        `# Note ${i}\n`
      );
    }
    const a = await listVaultMarkdownRelPaths(vault, "Memory", 0);
    const b = await listVaultMarkdownRelPaths(vault, "Memory", 0);
    expect(a.length).toBe(n);
    expect(a).toEqual(b);
    expect(a[0]).toBe("Memory/note-00000.md");
    expect(a[a.length - 1]).toBe("Memory/note-02099.md");
  }, 120_000);
});
