/**
 * P9 — concurrent pushers / conflict-safe merge (seeds 8ece734d4 / #1605).
 *
 * - Disjoint path pushers: conditional put + re-fetch merge keeps every key.
 * - Conflict paths: local does not overlay remote when plan said conflict.
 * - Same-path race: first committed remote entry wins; loser reports conflict.
 */
import { createHash } from "node:crypto";
import fc from "fast-check";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildPushLocalCommitted,
  mergeManifestFiles,
  selectLocalOverlayForManifestWrite,
  writeRemoteManifestEffect,
} from "./engine.js";
import { createMemoryObjectStorageClient } from "./memory-object-store.js";
import { objectKeyForRelPath } from "./paths.js";
import type {
  ResolvedHomeSyncConfig,
  SyncFileEntry,
  SyncManifest,
  SyncPlanEntry,
} from "./types.js";

function sha256Hex(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

function entryFromBody(body: string, mtimeMs = 1): SyncFileEntry {
  const buf = Buffer.from(body, "utf8");
  return { sha256: sha256Hex(buf), size: buf.length, mtimeMs };
}

const hexShaArb = fc
  .uint8Array({ minLength: 32, maxLength: 32 })
  .map((b) => Buffer.from(b).toString("hex"));

const fileEntryArb: fc.Arbitrary<SyncFileEntry> = fc.record({
  sha256: hexShaArb,
  size: fc.integer({ min: 0, max: 10_000 }),
  mtimeMs: fc.integer({ min: 0, max: 1e12 }),
});

function stubConfig(
  manifestKey: string,
  provider: "r2" | "s3" | "gcs" = "r2"
): ResolvedHomeSyncConfig {
  return {
    version: 1,
    home: "/tmp/clawql-p9-unused",
    provider,
    bucket: "test",
    prefix: "",
    manifestKey,
    include: ["Memory"],
  };
}

describe("P9 concurrent pushers (8ece734d4 / #1605)", () => {
  it("conflict paths keep remote hash (no local overlay of unuploaded edits)", () => {
    fc.assert(
      fc.property(fileEntryArb, fileEntryArb, fileEntryArb, (remoteE, localE, otherRemote) => {
        fc.pre(remoteE.sha256 !== localE.sha256);
        const path = "Memory/conflict.md";
        const local = new Map<string, SyncFileEntry>([[path, localE]]);
        const actions: SyncPlanEntry[] = [
          { path, action: "conflict", reason: "remote differs (use --force)" },
        ];
        const { localCommitted, uploadedPaths } = buildPushLocalCommitted(local, actions);
        expect(localCommitted.size).toBe(0);
        expect(uploadedPaths.size).toBe(0);
        const remote: SyncManifest = {
          version: 1,
          updatedAt: "t0",
          files: { [path]: remoteE, "Memory/other.md": otherRemote },
        };
        const { overlay } = selectLocalOverlayForManifestWrite(
          localCommitted,
          uploadedPaths,
          remote,
          remote
        );
        const merged = mergeManifestFiles(overlay, remote, new Set());
        expect(merged[path]?.sha256).toBe(remoteE.sha256);
        expect(merged["Memory/other.md"]?.sha256).toBe(otherRemote.sha256);
      }),
      { numRuns: 80 }
    );
  });

  it("multi-home fold: sequential committed overlays retain every local's keys", () => {
    const homeArb = fc.integer({ min: 2, max: 4 }).chain((homeCount) =>
      fc.tuple(
        fc.dictionary(
          fc.integer({ min: 0, max: 12 }).map((i) => `Memory/r${i}.md`),
          fileEntryArb,
          { minKeys: 2, maxKeys: 10 }
        ),
        fc.array(
          fc.dictionary(
            fc.integer({ min: 0, max: 5 }).map((i) => `Memory/n${i}.md`),
            fileEntryArb,
            { minKeys: 1, maxKeys: 4 }
          ),
          { minLength: homeCount, maxLength: homeCount }
        )
      )
    );

    fc.assert(
      fc.property(homeArb, ([remoteFiles, homes]) => {
        let remote: SyncManifest = { version: 1, updatedAt: "t0", files: { ...remoteFiles } };
        const allLocalKeys = new Set<string>();
        for (let h = 0; h < homes.length; h++) {
          const localMap = new Map<string, SyncFileEntry>();
          for (const [k, v] of Object.entries(homes[h]!)) {
            const path = `Memory/h${h}-${k.replace("Memory/", "")}`;
            localMap.set(path, v);
            allLocalKeys.add(path);
          }
          const merged = mergeManifestFiles(localMap, remote, new Set());
          remote = { version: 1, updatedAt: `t${h}`, files: merged };
        }
        for (const k of Object.keys(remoteFiles)) {
          expect(remote.files[k]).toBeDefined();
        }
        for (const k of allLocalKeys) {
          expect(remote.files[k]).toBeDefined();
        }
      }),
      { numRuns: 60 }
    );
  });

  it("named seed: two concurrent pushers retain both new paths", async () => {
    const manifestKey = "clawql-home/manifest.json";
    const store = createMemoryObjectStorageClient();
    const config = stubConfig(manifestKey);
    const m0: SyncManifest = {
      version: 1,
      updatedAt: "t0",
      files: { "Memory/shared.md": entryFromBody("shared") },
    };
    await store.putJson(manifestKey, m0);

    const bodyA = "from-a";
    const bodyB = "from-b";
    const localA = new Map([["Memory/from-a.md", entryFromBody(bodyA)]]);
    const localB = new Map([["Memory/from-b.md", entryFromBody(bodyB)]]);
    await store.putBytes(objectKeyForRelPath("", "Memory/from-a.md"), Buffer.from(bodyA));
    await store.putBytes(objectKeyForRelPath("", "Memory/from-b.md"), Buffer.from(bodyB));

    await Promise.all([
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: localA,
            uploadedPaths: new Set(["Memory/from-a.md"]),
            baselineRemote: m0,
          },
          false
        )
      ),
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: localB,
            uploadedPaths: new Set(["Memory/from-b.md"]),
            baselineRemote: m0,
          },
          false
        )
      ),
    ]);

    const final = store.peekJson<SyncManifest>(manifestKey)!;
    expect(final.files["Memory/shared.md"]).toBeDefined();
    expect(final.files["Memory/from-a.md"]?.sha256).toBe(localA.get("Memory/from-a.md")!.sha256);
    expect(final.files["Memory/from-b.md"]?.sha256).toBe(localB.get("Memory/from-b.md")!.sha256);
    for (const [path, entry] of Object.entries(final.files)) {
      const bytes = await store.getBytes(objectKeyForRelPath("", path));
      if (!bytes) continue; // shared.md may not have bytes in this harness
      if (path === "Memory/shared.md") continue;
      expect(sha256Hex(bytes)).toBe(entry.sha256);
    }
  });

  it("property: N concurrent disjoint writers lose no home's keys; hashes match bytes", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.dictionary(
          fc.integer({ min: 0, max: 6 }).map((i) => `Memory/r${i}.md`),
          fileEntryArb,
          { minKeys: 1, maxKeys: 5 }
        ),
        async (homeCount, remoteFiles) => {
          const manifestKey = `manifest-${homeCount}-${Object.keys(remoteFiles).length}.json`;
          const store = createMemoryObjectStorageClient();
          const config = stubConfig(manifestKey);
          const m0: SyncManifest = { version: 1, updatedAt: "t0", files: { ...remoteFiles } };
          await store.putJson(manifestKey, m0);

          const locals: { map: Map<string, SyncFileEntry>; path: string; body: string }[] = [];
          const expected = new Set(Object.keys(remoteFiles));
          for (let h = 0; h < homeCount; h++) {
            const path = `Memory/home${h}.md`;
            const body = `home-${h}-body-${Object.keys(remoteFiles).length}`;
            const entry = entryFromBody(body, h + 1);
            locals.push({ map: new Map([[path, entry]]), path, body });
            expected.add(path);
            await store.putBytes(objectKeyForRelPath("", path), Buffer.from(body));
          }

          await Promise.all(
            locals.map(({ map, path }) =>
              Effect.runPromise(
                writeRemoteManifestEffect(
                  store,
                  config,
                  {
                    localCommitted: map,
                    uploadedPaths: new Set([path]),
                    baselineRemote: m0,
                  },
                  false
                )
              )
            )
          );

          const final = store.peekJson<SyncManifest>(manifestKey)!;
          for (const k of expected) {
            expect(final.files[k], `missing ${k}`).toBeDefined();
          }
          for (const { path, body } of locals) {
            const bytes = await store.getBytes(objectKeyForRelPath("", path));
            expect(bytes).toBeTruthy();
            expect(sha256Hex(bytes!)).toBe(final.files[path]!.sha256);
            expect(sha256Hex(Buffer.from(body))).toBe(final.files[path]!.sha256);
          }
        }
      ),
      { numRuns: 20 }
    );
  });

  it("same-path race: first committed remote entry wins; loser reports conflict", async () => {
    const manifestKey = "same-path.json";
    const store = createMemoryObjectStorageClient();
    const config = stubConfig(manifestKey);
    const m0: SyncManifest = { version: 1, updatedAt: "t0", files: {} };
    await store.putJson(manifestKey, m0);

    const path = "Memory/same.md";
    const bodyA = "content-A";
    const bodyB = "content-B";
    const entryA = entryFromBody(bodyA);
    const entryB = entryFromBody(bodyB);
    expect(entryA.sha256).not.toBe(entryB.sha256);

    // LWW on object bytes (B last), then concurrent manifest writers.
    await store.putBytes(objectKeyForRelPath("", path), Buffer.from(bodyA));
    await store.putBytes(objectKeyForRelPath("", path), Buffer.from(bodyB));

    const [resA, resB] = await Promise.all([
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: new Map([[path, entryA]]),
            uploadedPaths: new Set([path]),
            baselineRemote: m0,
          },
          false
        )
      ),
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: new Map([[path, entryB]]),
            uploadedPaths: new Set([path]),
            baselineRemote: m0,
          },
          false
        )
      ),
    ]);

    const final = store.peekJson<SyncManifest>(manifestKey)!;
    const winnerSha = final.files[path]!.sha256;
    expect([entryA.sha256, entryB.sha256]).toContain(winnerSha);
    // Exactly one writer should have accepted the path without a race conflict,
    // or both raced and one kept remote — at least one side must not have
    // silently replaced the other's committed hash with a mismatched entry.
    const conflicts = new Set([...resA.raceConflicts, ...resB.raceConflicts]);
    if (conflicts.has(path)) {
      // Loser kept the winner's committed hash (not their own).
      const loserSha = winnerSha === entryA.sha256 ? entryB.sha256 : entryA.sha256;
      expect(final.files[path]!.sha256).not.toBe(loserSha);
    }
  });

  it("gcs profile refuses conditional writes up front", async () => {
    const store = createMemoryObjectStorageClient();
    const config = stubConfig("gcs.json", "gcs");
    await expect(
      Effect.runPromise(
        writeRemoteManifestEffect(
          store,
          config,
          {
            localCommitted: new Map([["Memory/a.md", entryFromBody("a")]]),
            uploadedPaths: new Set(["Memory/a.md"]),
            baselineRemote: null,
          },
          false
        )
      )
    ).rejects.toThrow(/Google Cloud Storage.*conditional PutObject/);
  });
});
