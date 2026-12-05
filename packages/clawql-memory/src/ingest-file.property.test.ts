/**
 * P6 / 776c9220c — memory ingest toolOutputsFile path containment.
 */
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readToolOutputsFileForIngest } from "./ingest-file.js";

afterEach(() => {
  delete process.env.CLAWQL_MEMORY_INGEST_FILE_ROOTS;
  delete process.env.CLAWQL_MEMORY_INGEST_FILE;
  delete process.env.CLAWQL_HOME;
});

describe("P6 ingest-file path containment (776c9220c)", () => {
  it("refuses NUL, missing roots, outside roots, and symlink escape", async () => {
    const allowed = await mkdtemp(join(tmpdir(), "clawql-p6-ingest-ok-"));
    const outside = await mkdtemp(join(tmpdir(), "clawql-p6-ingest-out-"));
    const home = await mkdtemp(join(tmpdir(), "clawql-p6-ingest-home-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MEMORY_INGEST_FILE_ROOTS = allowed;
    await writeFile(join(allowed, "ok.txt"), "hello\n", "utf8");
    await writeFile(join(outside, "secret.txt"), "secret\n", "utf8");
    await symlink(join(outside, "secret.txt"), join(allowed, "leak.txt"));

    expect((await readToolOutputsFileForIngest("a\0b")).ok).toBe(false);
    expect((await readToolOutputsFileForIngest(join(outside, "secret.txt"))).ok).toBe(false);
    const leak = await readToolOutputsFileForIngest(join(allowed, "leak.txt"));
    expect(leak.ok).toBe(false);

    const ok = await readToolOutputsFileForIngest(join(allowed, "ok.txt"));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.text).toBe("hello\n");
  });

  it("refuses when roots unset", async () => {
    delete process.env.CLAWQL_MEMORY_INGEST_FILE_ROOTS;
    const dir = await mkdtemp(join(tmpdir(), "clawql-p6-ingest-noroot-"));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "x.txt"), "x\n", "utf8");
    const r = await readToolOutputsFileForIngest(join(dir, "x.txt"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/CLAWQL_MEMORY_INGEST_FILE_ROOTS/);
  });
});
