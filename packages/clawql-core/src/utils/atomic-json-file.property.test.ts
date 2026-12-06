/**
 * P13 — Atomic JSON writes / crash injection.
 *
 * Seeds: `211d5ae2e` / `a9bc3fddc` (atomic JSON + durable rename fsync),
 * `e8e6a1cc5` (onboarding MCP config atomic writes, audit 2.14).
 *
 * Crash phases drive the **real** `writeJsonObjectFileAtomic` by mocking
 * `node:fs` (`fsyncSync` / `renameSync`). After any crash the visible path is
 * old content, new content, or missing — never a torn partial of a successful
 * commit. Corrupt leftovers fail closed on read.
 */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type CrashPhase = "after_tmp_write" | "after_fsync_before_rename" | "after_rename";

const crashCtl: { phase: CrashPhase | null; fileFsyncSeen: boolean } = {
  phase: null,
  fileFsyncSeen: false,
};

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      // First fsync is the temp file; directory fsync is best-effort afterward.
      if (crashCtl.phase === "after_tmp_write" && !crashCtl.fileFsyncSeen) {
        crashCtl.fileFsyncSeen = true;
        throw new Error("injected crash: after_tmp_write");
      }
      crashCtl.fileFsyncSeen = true;
      return actual.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      if (crashCtl.phase === "after_fsync_before_rename") {
        throw new Error("injected crash: after_fsync_before_rename");
      }
      return actual.renameSync(from, to);
    },
  };
});

const { readJsonObjectFile, writeJsonObjectFileAtomic } = await import("./atomic-json-file.js");

const crashPhaseArb = fc.constantFrom<CrashPhase>(
  "after_tmp_write",
  "after_fsync_before_rename",
  "after_rename"
);

const jsonObjectArb = fc.dictionary(
  fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/),
  fc.oneof(fc.integer(), fc.string({ maxLength: 24 }), fc.boolean()),
  { maxKeys: 6 }
);

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "clawql-p13-atomic-"));
  return fn(dir);
}

function visibleState(
  path: string,
  oldRaw: string | null,
  expectedNew: unknown
): "old" | "new" | "missing" | "corrupt" {
  if (!existsSync(path)) return "missing";
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return "missing";
  }
  if (oldRaw !== null && raw === oldRaw) return "old";
  const expectedRaw = `${JSON.stringify(expectedNew, null, 2)}\n`;
  if (raw === expectedRaw) return "new";
  try {
    // Wrong payload or non-object still counts as corrupt for the crash property.
    JSON.parse(raw);
    return "corrupt";
  } catch {
    return "corrupt";
  }
}

beforeEach(() => {
  crashCtl.phase = null;
  crashCtl.fileFsyncSeen = false;
});

afterEach(() => {
  crashCtl.phase = null;
  crashCtl.fileFsyncSeen = false;
});

describe("P13 atomic JSON crash injection", () => {
  it("successful write always yields exact new object (never partial)", async () => {
    await fc.assert(
      fc.asyncProperty(jsonObjectArb, async (value) => {
        await withTempDir(async (dir) => {
          const path = join(dir, "store.json");
          await writeJsonObjectFileAtomic(path, value);
          expect(await readJsonObjectFile(path)).toEqual(value);
          const raw = await readFile(path, "utf8");
          expect(raw.endsWith("\n")).toBe(true);
          expect(() => JSON.parse(raw)).not.toThrow();
        });
      }),
      { numRuns: 40 }
    );
  });

  it("real writeJsonObjectFileAtomic crash phases leave old, new, or missing", async () => {
    await fc.assert(
      fc.asyncProperty(
        jsonObjectArb,
        jsonObjectArb,
        crashPhaseArb,
        async (oldVal, newVal, phase) => {
          fc.pre(JSON.stringify(oldVal) !== JSON.stringify(newVal));
          await withTempDir(async (dir) => {
            const path = join(dir, "cfg.json");
            const oldRaw = `${JSON.stringify(oldVal, null, 2)}\n`;
            writeFileSync(path, oldRaw, "utf8");

            crashCtl.phase = phase === "after_rename" ? null : phase;
            crashCtl.fileFsyncSeen = false;

            if (phase === "after_rename") {
              await writeJsonObjectFileAtomic(path, newVal);
              expect(visibleState(path, oldRaw, newVal)).toBe("new");
              expect(await readJsonObjectFile(path)).toEqual(newVal);
              return;
            }

            await expect(writeJsonObjectFileAtomic(path, newVal)).rejects.toThrow(/injected crash/);

            const state = visibleState(path, oldRaw, newVal);
            expect(["old", "new", "missing"]).toContain(state);
            expect(state).not.toBe("corrupt");
            // Crash before rename: durable path still old (tmp may be left or unlinked).
            expect(state).toBe("old");
            expect(await readJsonObjectFile(path)).toEqual(oldVal);

            // Best-effort cleanup of any leftover tmp files in the dir.
            // (after_tmp_write leaves a tmp; after_fsync_before_rename unlinks it.)
            try {
              const { readdirSync } = await import("node:fs");
              for (const name of readdirSync(dir)) {
                if (name.includes(".tmp-")) {
                  try {
                    unlinkSync(join(dir, name));
                  } catch {
                    /* ignore */
                  }
                }
              }
            } catch {
              /* ignore */
            }
          });
        }
      ),
      { numRuns: 50 }
    );
  });

  it("corrupt final path fails closed (not empty object)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('{"half":', "{", "[1,2", '"not-object"', "null"),
        async (junk) => {
          await withTempDir(async (dir) => {
            const path = join(dir, "bad.json");
            await writeFile(path, junk, "utf8");
            await expect(readJsonObjectFile(path)).rejects.toThrow(/corrupt JSON/);
          });
        }
      ),
      { numRuns: 20 }
    );
  });
});
