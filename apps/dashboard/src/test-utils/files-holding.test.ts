import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { filesHolding } from "./files-holding";

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile), readdir: vi.fn(real.readdir) };
});

const denied = () => Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

describe("filesHolding", () => {
  let home: string;
  let real: typeof import("node:fs/promises");

  beforeEach(async () => {
    real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    home = await real.mkdtemp(join(tmpdir(), "clawql-files-holding-"));
    await real.mkdir(join(home, "Auth"));
    await real.writeFile(join(home, "kept.txt"), "canaryword");
    await real.writeFile(join(home, "Auth", "identities.json.lock"), "canaryword");
  });

  afterEach(async () => {
    vi.mocked(fs.readFile).mockReset().mockImplementation(real.readFile);
    vi.mocked(fs.readdir).mockReset().mockImplementation(real.readdir);
    await real.rm(home, { recursive: true, force: true });
  });

  /** Runs `before` when the search reaches `target`, then does the real call. */
  const onReach = (call: "readFile" | "readdir", target: string, before: () => Promise<void>) => {
    const original = real[call] as (...args: unknown[]) => Promise<unknown>;
    vi.mocked(fs[call] as (...args: unknown[]) => Promise<unknown>).mockImplementation(
      async (...args) => {
        if (args[0] === target) await before();
        return original(...args);
      }
    );
  };

  it("finds the text in file bytes, at any depth, and in names", async () => {
    await real.writeFile(join(home, "canaryword.txt"), "other");
    expect((await filesHolding(home, "canaryword")).sort()).toEqual(
      [
        join(home, "Auth", "identities.json.lock"),
        join(home, "canaryword.txt"),
        join(home, "kept.txt"),
      ].sort()
    );
    expect(await filesHolding(home, "absentword")).toEqual([]);
  });

  it("skips a file that goes between the listing and the read", async () => {
    const lock = join(home, "Auth", "identities.json.lock");
    onReach("readFile", lock, () => real.rm(lock));
    expect(await filesHolding(home, "canaryword")).toEqual([join(home, "kept.txt")]);
  });

  it("throws when a file cannot be read for another reason", async () => {
    onReach("readFile", join(home, "Auth", "identities.json.lock"), async () => {
      throw denied();
    });
    await expect(filesHolding(home, "canaryword")).rejects.toThrow("EACCES");
  });

  it("still searches the rest when a folder goes during the listing", async () => {
    const folder = join(home, "Auth");
    onReach("readdir", folder, () => real.rm(folder, { recursive: true }));
    expect(await filesHolding(home, "canaryword")).toEqual([join(home, "kept.txt")]);
  });

  it("throws when a folder cannot be listed for another reason", async () => {
    onReach("readdir", join(home, "Auth"), async () => {
      throw denied();
    });
    await expect(filesHolding(home, "canaryword")).rejects.toThrow("EACCES");
  });

  it("finds nothing in a folder that does not exist", async () => {
    expect(await filesHolding(join(home, "deleted-org"), "canaryword")).toEqual([]);
  });
});
