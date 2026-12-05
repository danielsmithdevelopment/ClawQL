/**
 * P13 — Atomic JSON writes / crash injection.
 *
 * Seeds: `211d5ae2e` / `a9bc3fddc` (atomic JSON + durable rename fsync),
 * `e8e6a1cc5` (onboarding MCP config atomic writes, audit 2.14).
 *
 * Crash-phase model of writeJsonObjectFileAtomic: after any crash point the
 * visible path is old content, new content, or missing — never a torn partial
 * of a successful commit. Corrupt leftovers fail closed on read.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { readJsonObjectFile, writeJsonObjectFileAtomic } from "./atomic-json-file.js";

type CrashPhase = "after_tmp_write" | "after_fsync_before_rename" | "after_rename";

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

/**
 * Mirror of writeJsonObjectFileAtomic with injectable crash points.
 * Returns the temp path if left behind.
 */
function writeWithCrash(
  path: string,
  value: unknown,
  crash: CrashPhase
): { readonly tmpLeft: string | null } {
  const dir = dirname(path);
  const body = `${JSON.stringify(value, null, 2)}\n`;
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, body, undefined, "utf8");
    if (crash === "after_tmp_write") {
      closeSync(fd);
      return { tmpLeft: tmp };
    }
    fsyncSync(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  if (crash === "after_fsync_before_rename") {
    return { tmpLeft: tmp };
  }
  renameSync(tmp, path);
  return { tmpLeft: null };
}

function visibleState(path: string, oldRaw: string | null): "old" | "new" | "missing" | "corrupt" {
  if (!existsSync(path)) return "missing";
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return "missing";
  }
  if (oldRaw !== null && raw === oldRaw) return "old";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return "new";
    return "corrupt";
  } catch {
    return "corrupt";
  }
}

const temps: string[] = [];

afterEach(() => {
  for (const t of temps) {
    try {
      unlinkSync(t);
    } catch {
      /* ignore */
    }
  }
  temps.length = 0;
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

  it("crash phases leave old, new, or missing — never torn final content", async () => {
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
            const { tmpLeft } = writeWithCrash(path, newVal, phase);
            if (tmpLeft) temps.push(tmpLeft);

            const state = visibleState(path, oldRaw);
            expect(["old", "new", "missing"]).toContain(state);
            expect(state).not.toBe("corrupt");

            if (phase === "after_rename") {
              expect(state).toBe("new");
              expect(await readJsonObjectFile(path)).toEqual(newVal);
            } else {
              // Crash before rename: durable path still old.
              expect(state).toBe("old");
              expect(await readJsonObjectFile(path)).toEqual(oldVal);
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
