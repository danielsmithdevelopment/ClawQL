import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "./atomic-json-file.js";

describe("atomic-json-file", () => {
  it("round-trips an object and returns null on ENOENT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-atomic-json-"));
    const path = join(dir, "store.json");
    expect(await readJsonObjectFile(path)).toBeNull();
    await writeJsonObjectFileAtomic(path, { a: 1, b: "x" });
    expect(await readJsonObjectFile(path)).toEqual({ a: 1, b: "x" });
    expect(await readFile(path, "utf8")).toMatch(/\{\s*"a": 1/);
  });

  it("fails closed on corrupt JSON (does not return {})", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-atomic-json-corrupt-"));
    const path = join(dir, "store.json");
    await writeFile(path, '{"half":', "utf8");
    await expect(readJsonObjectFile(path)).rejects.toThrow(/corrupt JSON object file/);
  });

  it("writes with owner-only mode by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-atomic-json-mode-"));
    const path = join(dir, "store.json");
    await writeJsonObjectFileAtomic(path, { ok: true });
    const { stat } = await import("node:fs/promises");
    const mode = (await stat(path)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
