import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import initSqlJs from "sql.js";
import { resolveMemoryDatabasePath } from "clawql-memory/db/memory-db";
import { runMemoryRebuild } from "./memory-cli.js";

const require = createRequire(import.meta.url);

async function readDocTitle(dbPath: string, rel: string): Promise<string | undefined> {
  const raw = await readFile(dbPath);
  const sqlEntry = require.resolve("sql.js");
  const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  const db = new SQL.Database(raw);
  try {
    const stmt = db.prepare("SELECT title FROM vault_document WHERE path = ?");
    stmt.bind([rel]);
    if (!stmt.step()) return undefined;
    const row = stmt.getAsObject() as { title?: string };
    stmt.free();
    return row.title;
  } finally {
    db.close();
  }
}

describe("clawql memory rebuild", () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_MEMORY_DB",
    "CLAWQL_MEMORY_DB_PATH",
    "CLAWQL_VECTOR_BACKEND",
    "CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY",
    "CLAWQL_EMBEDDING_PROVIDER",
    "CLAWQL_MEMORY_INDEX_PAGE",
    "CLAWQL_MEMORY_OKF_INDEX",
    "CLAWQL_MEMORY_RECALL_SCAN_ROOT",
    "CLAWQL_MEMORY_RECALL_MAX_FILES",
    "CLAWQL_MEMORY_INDEX_PROVIDER",
  ] as const;

  let dir: string;

  function stashEnv(): void {
    for (const key of keys) saved[key] = process.env[key];
  }

  function restoreEnv(): void {
    for (const key of keys) {
      const prev = saved[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }

  afterEach(async () => {
    restoreEnv();
    vi.restoreAllMocks();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("refuses when no vault is configured", async () => {
    stashEnv();
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await runMemoryRebuild({});
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => String(c[0]).includes("CLAWQL_OBSIDIAN_VAULT_PATH"))).toBe(
      true
    );
  });

  it("re-reads outside title edits into the catalog and memory.db from --vault alone", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    const note = join(dir, "Memory", "note.md");
    await writeFile(note, "# Old Title\n\nbody\n", "utf8");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({ vault: dir })).toBe(0);
    await writeFile(note, "# New Title\n\nbody changed outside ClawQL\n", "utf8");
    expect(await runMemoryRebuild({ vault: dir, json: true })).toBe(0);

    expect(process.env.CLAWQL_OBSIDIAN_VAULT_PATH).toBeUndefined();

    const index = await readFile(join(dir, "Memory", "index.md"), "utf8");
    const legacy = await readFile(join(dir, "Memory", "_INDEX_ClawQL.md"), "utf8");
    expect(index).toContain("[[New Title]]");
    expect(index).not.toContain("[[Old Title]]");
    expect(legacy).toContain("[[New Title]]");

    const title = await readDocTitle(resolveMemoryDatabasePath(dir), "Memory/note.md");
    expect(title).toBe("New Title");

    const logged = vi.mocked(console.log).mock.calls.map((c) => String(c[0]));
    const jsonLine = logged.find((line) => line.includes('"memoryDb"'));
    expect(jsonLine).toBeDefined();
    const report = JSON.parse(jsonLine!) as { catalog: string; memoryDb: string; vault: string };
    expect(report.catalog).toBe("rebuilt");
    expect(report.memoryDb).toBe("rebuilt");
    expect(report.vault).toBe(dir);
  });

  it("rebuilds chunks even when body_sha256 already matches", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-fresh-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    const note = join(dir, "Memory", "stable.md");
    await writeFile(note, "# Stable\n\nunchanged body\n", "utf8");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({ vault: dir })).toBe(0);

    const dbPath = resolveMemoryDatabasePath(dir);
    const raw = await readFile(dbPath);
    const sqlEntry = require.resolve("sql.js");
    const wasmPath = join(dirname(sqlEntry), "sql-wasm.wasm");
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const db = new SQL.Database(raw);
    try {
      db.run("DELETE FROM vault_chunk");
      const data = db.export();
      await writeFile(dbPath, Buffer.from(data));
    } finally {
      db.close();
    }

    expect(await runMemoryRebuild({ vault: dir })).toBe(0);

    const rebuilt = await readFile(dbPath);
    const db2 = new SQL.Database(rebuilt);
    try {
      const row = db2.exec("SELECT COUNT(*) AS n FROM vault_chunk");
      const n = Number((row[0]?.values[0] as unknown[])?.[0] ?? 0);
      expect(n).toBeGreaterThan(0);
    } finally {
      db2.close();
    }
  });

  it("ignores CLAWQL_MEMORY_RECALL_MAX_FILES so rebuild does not drop notes", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-uncap-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
    process.env.CLAWQL_MEMORY_RECALL_MAX_FILES = "1";
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    await writeFile(join(dir, "Memory", "a.md"), "# A\n\na\n", "utf8");
    await writeFile(join(dir, "Memory", "b.md"), "# B\n\nb\n", "utf8");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({ vault: dir })).toBe(0);
    const titleA = await readDocTitle(resolveMemoryDatabasePath(dir), "Memory/a.md");
    const titleB = await readDocTitle(resolveMemoryDatabasePath(dir), "Memory/b.md");
    expect(titleA).toBe("A");
    expect(titleB).toBe("B");
  });

  it("fails when the scan root cannot be listed (does not overwrite memory.db with empty)", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-listfail-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    await writeFile(join(dir, "Memory", "keep.md"), "# Keep\n\nbody\n", "utf8");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({ vault: dir })).toBe(0);
    const dbPath = resolveMemoryDatabasePath(dir);
    const before = await readFile(dbPath);

    expect(await runMemoryRebuild({ vault: dir, scanRoot: "DoesNotExist/" })).toBe(1);
    expect(err.mock.calls.some((c) => String(c[0]).includes("failed to list scan root"))).toBe(
      true
    );
    const after = await readFile(dbPath);
    expect(Buffer.compare(before, after)).toBe(0);
  });

  it("reports skipped notes that cannot be read during rebuild", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-skip-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    delete process.env.CLAWQL_OBSIDIAN_VAULT_PATH;
    delete process.env.CLAWQL_MEMORY_DB;
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    delete process.env.CLAWQL_MEMORY_RECALL_SCAN_ROOT;
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    await writeFile(join(dir, "Memory", "ok.md"), "# Ok\n\nok\n", "utf8");
    await writeFile(join(dir, "Memory", "bad.md"), "# Bad\n\nbad\n", "utf8");
    await chmod(join(dir, "Memory", "bad.md"), 0);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({ vault: dir, json: true })).toBe(0);
    const jsonLine = log.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.includes('"skippedNotes"'));
    expect(jsonLine).toBeDefined();
    const report = JSON.parse(jsonLine!) as { skippedNotes?: number; memoryDb: string };
    expect(report.memoryDb).toBe("rebuilt");
    expect(report.skippedNotes).toBe(1);

    await chmod(join(dir, "Memory", "bad.md"), 0o644);
  });

  it("uses CLAWQL_OBSIDIAN_VAULT_PATH and reports a skipped database when sync is off", async () => {
    stashEnv();
    dir = await mkdtemp(join(tmpdir(), "clawql-memory-rebuild-env-"));
    await mkdir(join(dir, "Memory"), { recursive: true });
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = dir;
    process.env.CLAWQL_MEMORY_DB = "0";
    delete process.env.CLAWQL_MEMORY_DB_PATH;
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;
    process.env.CLAWQL_VECTOR_BACKEND = "off";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_EMBEDDING_PROVIDER = "off";

    await writeFile(join(dir, "Memory", "env-note.md"), "# From Env\n\n", "utf8");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runMemoryRebuild({})).toBe(0);
    expect(process.env.CLAWQL_OBSIDIAN_VAULT_PATH).toBe(dir);

    const index = await readFile(join(dir, "Memory", "index.md"), "utf8");
    expect(index).toContain("[[From Env]]");
    const text = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain("catalog=rebuilt");
    expect(text).toContain("memory.db=skipped");
    expect(text).toContain("CLAWQL_MEMORY_DB=0");
  });
});
