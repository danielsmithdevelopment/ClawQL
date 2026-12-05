import { constants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "clawql-memory/ingest/ingest";
import { updateProviderIndexPage } from "clawql-memory/vault/provider-index";

describe("memory-provider-index", () => {
  const savedVault = process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
  const savedIndexPage = process.env.CLAWQL_MEMORY_INDEX_PAGE;
  const savedProvider = process.env.CLAWQL_MEMORY_INDEX_PROVIDER;
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "clawql-vault-"));
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    delete process.env.CLAWQL_MEMORY_INDEX_PROVIDER;
  });

  afterEach(async () => {
    if (savedVault === undefined) delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    else process.env.CLAWQL_OBSIDIAN_VAULT_PATH = savedVault;
    if (savedIndexPage === undefined) delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    else process.env.CLAWQL_MEMORY_INDEX_PAGE = savedIndexPage;
    if (savedProvider === undefined) delete process.env.CLAWQL_MEMORY_INDEX_PROVIDER;
    else process.env.CLAWQL_MEMORY_INDEX_PROVIDER = savedProvider;
    await rm(dir, { recursive: true, force: true });
  });

  it("writes _INDEX page listing notes after updateProviderIndexPage", async () => {
    await writeFile(
      join(dir, "Memory", "alpha.md"),
      ["# Alpha Note", "", "body", ""].join("\n"),
      "utf8"
    );
    await writeFile(join(dir, "Memory", "beta.md"), ["# Beta", "", "x", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    const idx = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    expect(idx).toContain('type: "index"');
    expect(idx).toContain("clawql_generated: provider_index");
    expect(idx).toContain("clawql_okf: true");
    expect(idx).toContain("## Summary");
    expect(idx).toContain("## By folder");
    expect(idx).toContain("## All notes (A–Z)");
    expect(idx).toContain("[[Alpha Note]]");
    expect(idx).toContain("[[Beta]]");
    expect(idx).toContain("`Memory/`");
    const okfIdx = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(okfIdx).toContain('type: "index"');
    expect(okfIdx).toContain("[[Alpha Note]]");
    expect(okfIdx).toContain("# Memory index");
  });

  it("skips second write when content unchanged", async () => {
    await writeFile(join(dir, "Memory", "only.md"), ["# Only", "", "x", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    const t1 = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    await updateProviderIndexPage(dir);
    const t2 = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    expect(t2).toBe(t1);
  });

  it("respects CLAWQL_MEMORY_INDEX_PAGE=0", async () => {
    process.env.CLAWQL_MEMORY_INDEX_PAGE = "0";
    await writeFile(join(dir, "Memory", "n.md"), ["# N", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    await expect(access(join(dir, "Memory", "_INDEX_ClawQL.md"), constants.R_OK)).rejects.toThrow();
  });

  it("runMemoryIngest creates index page by default", async () => {
    const r = await runMemoryIngest({ title: "Hello", insights: "x" });
    expect(r.ok).toBe(true);
    const idx = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    expect(idx).toContain("[[Hello]]");
  });

  it("groups notes by parent folder", async () => {
    await mkdir(join(dir, "Memory", "team-a"), { recursive: true });
    await writeFile(
      join(dir, "Memory", "team-a", "note.md"),
      ["# Team A Note", "", "x", ""].join("\n"),
      "utf8"
    );
    await writeFile(join(dir, "Memory", "root.md"), ["# Root", "", "y", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    const idx = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    expect(idx).toContain("`Memory/team-a/`");
    expect(idx).toContain("[[Team A Note]]");
    expect(idx).toContain("`Memory/`");
  });

  it("uses CLAWQL_MEMORY_INDEX_PROVIDER in filename", async () => {
    process.env.CLAWQL_MEMORY_INDEX_PROVIDER = "Acme";
    await writeFile(join(dir, "Memory", "z.md"), ["# Z", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    const idx = await readFile(join(dir, "Memory", "_INDEX_Acme.md"), "utf8");
    expect(idx).toContain("# Index — Acme");
  });

  it("S2(a): incremental upsert from lexicalUpserts without re-reading other notes", async () => {
    await writeFile(join(dir, "Memory", "keep.md"), ["# Keep Me", "", "x", ""].join("\n"), "utf8");
    await writeFile(
      join(dir, "Memory", "poison.md"),
      ["# Poison Title", "", "should not be read", ""].join("\n"),
      "utf8"
    );
    await updateProviderIndexPage(dir);

    // Corrupt poison.md so a full-scan rebuild would pick up the bad title.
    await writeFile(
      join(dir, "Memory", "poison.md"),
      ["# Corrupted After Index", "", "y", ""].join("\n"),
      "utf8"
    );

    const newBody = ["# Fresh Note", "", "body", ""].join("\n");
    await writeFile(join(dir, "Memory", "fresh.md"), newBody, "utf8");
    await updateProviderIndexPage(dir, {
      lexicalUpserts: [{ path: "Memory/fresh.md", text: newBody }],
    });

    const idx = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(idx).toContain("[[Keep Me]]");
    expect(idx).toContain("[[Poison Title]]"); // still the pre-corruption catalog title
    expect(idx).not.toContain("[[Corrupted After Index]]");
    expect(idx).toContain("[[Fresh Note]]");
    expect(idx).toContain("`(Memory/fresh.md)`");
  });

  it("S2(a): incremental delete drops path from catalog", async () => {
    await writeFile(join(dir, "Memory", "stay.md"), ["# Stay", "", "x", ""].join("\n"), "utf8");
    await writeFile(join(dir, "Memory", "gone.md"), ["# Gone", "", "y", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);
    await updateProviderIndexPage(dir, {
      forErase: true,
      lexicalDeletes: ["Memory/gone.md"],
    });
    const idx = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(idx).toContain("[[Stay]]");
    expect(idx).not.toContain("[[Gone]]");
    expect(idx).not.toContain("Memory/gone.md");
  });

  it("S2(a): round-trips titles with ] / --> and paths with ) via catalog JSON", async () => {
    await mkdir(join(dir, "Memory", "nested"), { recursive: true });
    const draftBody = ["# Q3 [draft] plan", "", "x", ""].join("\n");
    const arrowBody = ["# A --> B", "", "arrow", ""].join("\n");
    const parenRel = "Memory/nested/notes (v2).md";
    const parenBody = ["# Notes v2", "", "y", ""].join("\n");
    await writeFile(join(dir, "Memory", "q3-draft.md"), draftBody, "utf8");
    await writeFile(join(dir, "Memory", "arrow.md"), arrowBody, "utf8");
    await writeFile(join(dir, parenRel), parenBody, "utf8");
    await updateProviderIndexPage(dir);

    const newBody = ["# After Specials", "", "z", ""].join("\n");
    await writeFile(join(dir, "Memory", "after.md"), newBody, "utf8");
    await updateProviderIndexPage(dir, {
      lexicalUpserts: [{ path: "Memory/after.md", text: newBody }],
    });

    const idx = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(idx).toContain("clawql-catalog-json:");
    expect(idx).toContain("Q3 [draft] plan");
    expect(idx).toContain("notes (v2).md");
    expect(idx).toContain("[[After Specials]]");
    // Machine JSON keeps the real title; HTML comment must not contain raw `-->`.
    expect(idx).toMatch(/clawql-catalog-json:.*"Q3 \[draft\] plan"/);
    const catalogPayload = idx.match(/clawql-catalog-json:(\[[\s\S]*?\])\s*-->/)?.[1] ?? "";
    expect(catalogPayload).toContain("A --\\u003e B");
    expect(catalogPayload).not.toContain("-->");
    // Visible wikilink neutralizes `<`/`>` (‹›); machine JSON keeps the real title.
    expect(idx).toContain("[[A --› B]]");
    expect(idx).toMatch(/clawql-catalog-json:.*"A --\\u003e B"/);
  });

  it("S2(a): path list picks up notes added outside ClawQL", async () => {
    await writeFile(join(dir, "Memory", "known.md"), ["# Known", "", "x", ""].join("\n"), "utf8");
    await updateProviderIndexPage(dir);

    await writeFile(
      join(dir, "Memory", "outside.md"),
      ["# Outside Note", "", "from Obsidian", ""].join("\n"),
      "utf8"
    );
    const knownBody = ["# Known", "", "x", ""].join("\n");
    await updateProviderIndexPage(dir, {
      lexicalUpserts: [{ path: "Memory/known.md", text: knownBody }],
    });

    const idx = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(idx).toContain("[[Known]]");
    expect(idx).toContain("[[Outside Note]]");
  });
});
