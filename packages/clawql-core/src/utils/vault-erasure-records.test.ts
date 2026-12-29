/** Deletion records in file mode: self-hosted installs and vaults outside `$CLAWQL_HOME`. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendErasureDenyRecordEffect,
  appendErasureTombstoneRecordEffect,
  clearErasureTombstoneRecordEffect,
  readAllOrgErasureDenyHashesEffect,
  readErasureDenyRecordsEffect,
  readErasureTombstoneRecordsEffect,
} from "./vault-erasure-records.js";

const worker = fileURLToPath(new URL("./vault-erasure-records-worker.ts", import.meta.url));

describe("vault deletion records in files", () => {
  let vault = "";
  /** No database: the self-hosted default. */
  let env: NodeJS.ProcessEnv = {};

  beforeEach(async () => {
    vault = await mkdtemp(join(tmpdir(), "clawql-erasure-records-"));
    env = { PATH: process.env.PATH, CLAWQL_HOME: vault, CLAWQL_STATE_DATABASE_URL: "" };
  });
  afterEach(() => rm(vault, { recursive: true, force: true }));

  const file = (name: string) => join(vault, ".clawql", name);

  it("saves, updates, and clears records in the same files as before", async () => {
    await Effect.runPromise(
      appendErasureTombstoneRecordEffect(vault, { path: "Memory\\a.md", contentHash: "h1" }, env)
    );
    // A retry that no longer knows the hash keeps it.
    await Effect.runPromise(
      appendErasureTombstoneRecordEffect(vault, { path: "Memory/a.md" }, env)
    );
    await Effect.runPromise(
      appendErasureDenyRecordEffect(vault, { contentHash: "h1", pathId: "p1" }, env)
    );

    const saved = JSON.parse(await readFile(file("erasure-tombstones.json"), "utf8"));
    expect(saved).toEqual({
      version: 1,
      entries: [{ path: "Memory/a.md", contentHash: "h1", erasedAt: expect.any(String) }],
    });
    const denied = await Effect.runPromise(readErasureDenyRecordsEffect(vault, env));
    expect(denied.entries.map((entry) => entry.contentHash)).toEqual(["h1"]);

    await Effect.runPromise(clearErasureTombstoneRecordEffect(vault, "Memory/a.md", env));
    const left = await Effect.runPromise(readErasureTombstoneRecordsEffect(vault, env));
    expect(left.entries).toEqual([]);
  });

  it("reads a missing file as no records, and refuses a damaged one without replacing it", async () => {
    expect((await Effect.runPromise(readErasureDenyRecordsEffect(vault, env))).entries).toEqual([]);
    await mkdir(join(vault, ".clawql"), { recursive: true });
    for (const damaged of ["{", "[]", '{"version":1}', '{"version":1,"entries":[{}]}']) {
      await writeFile(file("erasure-deny.json"), damaged, "utf8");
      await expect(Effect.runPromise(readErasureDenyRecordsEffect(vault, env))).rejects.toThrow(
        /could not read the deleted-content list/
      );
      await expect(
        Effect.runPromise(
          appendErasureDenyRecordEffect(vault, { contentHash: "h", pathId: "p" }, env)
        )
      ).rejects.toThrow(/could not record the deleted content/);
      expect(await readFile(file("erasure-deny.json"), "utf8")).toBe(damaged);
    }
  });

  it("collects the hashes of every company in one home", async () => {
    for (const org of ["org-a", "org-b"]) {
      await Effect.runPromise(
        appendErasureDenyRecordEffect(
          join(vault, "orgs", org),
          { contentHash: `hash-${org}`, pathId: "p" },
          env
        )
      );
    }
    const hashes = await Effect.runPromise(readAllOrgErasureDenyHashesEffect(env));
    expect([...hashes].sort()).toEqual(["hash-org-a", "hash-org-b"]);
  });

  it("loses no record when two processes delete at once", async () => {
    const run = (name: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", worker, vault, name, "25"], {
          env,
          stdio: ["ignore", "ignore", "inherit"],
        });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
      });
    await Promise.all([run("a"), run("b")]);
    const { entries } = await Effect.runPromise(readErasureTombstoneRecordsEffect(vault, env));
    expect(new Set(entries.map((entry) => entry.path)).size).toBe(50);
  }, 60_000);
});
